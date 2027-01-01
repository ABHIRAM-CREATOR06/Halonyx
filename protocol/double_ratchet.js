/** Signal Double Ratchet with bounded, expiring skipped message keys. */

// Crypto error codes — stable identifiers logged instead of error messages,
// so no sensitive details leak into logs.
class DR_Error extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "DR_Error";
  }
}

class DoubleRatchet {
  static MAX_SKIP = 1000;
  static MAX_CACHED_SKIPPED_KEYS = 2000;
  // Seven days; expired or evicted keys make sufficiently delayed messages fail.
  static SKIPPED_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  constructor(cryptoUtils) {
    this.crypto = cryptoUtils || new CryptoUtils();
    this.rootKey = null; this.sendingChainKey = null; this.receivingChainKey = null;
    this.dhPublicKeyBytes = null; this.dhPrivateKey = null;
    this._lastPeerRatchetKey = null; this._pendingRemoteKey = null;
    this.Ns = 0; this.Nr = 0; this.PN = 0;
    this.skippedKeys = new Map();
    this._decryptQueue = Promise.resolve();
    // Per-session queue serializes encrypt() calls so concurrent encrypt() on
    // the same session cannot interleave at the async _kdfChainKey() point and
    // derive keys from the same chain-key state (which would corrupt the ratchet).
    // Encrypt calls on different sessions are not serialized against each other.
    this._encryptQueue = Promise.resolve();
    this._ratchetInfo = new TextEncoder().encode('HalonyxRatchet');
    // Identity-binding additional data: session version || IK_A || SIG_A || IK_B || SIG_B
    // Set during initialize(); empty until keys are provided.
    this.additionalData = new Uint8Array(0);
  }

  async initialize(sharedSecret, remotePublicKeyBytes, isInitiator, initialDhKeyPair = null,
      myIdentityPublicBytes, mySigningPublicBytes, theirIdentityPublicBytes, theirSigningPublicBytes) {
    this.rootKey = sharedSecret;
    const kp = initialDhKeyPair || await this.crypto.generateDhKeyPair();
    this.dhPrivateKey = kp.privateKey; this.dhPublicKeyBytes = kp.publicKeyBytes;
    if (isInitiator) {
      const [root, send] = await this._kdfRootKey(this.rootKey, await this.crypto.deriveBits(this.dhPrivateKey, remotePublicKeyBytes));
      this.rootKey = root; this.sendingChainKey = send;
    } else this._pendingRemoteKey = remotePublicKeyBytes;

    // Build identity-binding additional data when all four keys are provided.
    // AD = session version(1) || IK_A(32) || SIG_A(32) || IK_B(32) || SIG_B(32) = 129 bytes.
    // Initiator's keys first, then responder's keys.
    if (myIdentityPublicBytes || mySigningPublicBytes || theirIdentityPublicBytes || theirSigningPublicBytes) {
      if (!myIdentityPublicBytes || !mySigningPublicBytes || !theirIdentityPublicBytes || !theirSigningPublicBytes) {
        throw new DR_Error('DR_AUTH_FAILED', 'All four identity/signing keys must be provided together');
      }
      for (const [name, bytes] of [
        ['myIdentityPublicBytes', myIdentityPublicBytes],
        ['mySigningPublicBytes', mySigningPublicBytes],
        ['theirIdentityPublicBytes', theirIdentityPublicBytes],
        ['theirSigningPublicBytes', theirSigningPublicBytes],
      ]) {
        if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
          throw new DR_Error('DR_AUTH_FAILED', 'Invalid key length');
        }
      }
      const ad = new Uint8Array(129);
      ad[0] = 3; // session version
      if (isInitiator) {
        // AD = version || IK_A || SIG_A || IK_B || SIG_B  (my keys first)
        ad.set(myIdentityPublicBytes, 1);
        ad.set(mySigningPublicBytes, 33);
        ad.set(theirIdentityPublicBytes, 65);
        ad.set(theirSigningPublicBytes, 97);
      } else {
        // AD = version || IK_A || SIG_A || IK_B || SIG_B  (their keys first = initiator's keys first)
        ad.set(theirIdentityPublicBytes, 1);
        ad.set(theirSigningPublicBytes, 33);
        ad.set(myIdentityPublicBytes, 65);
        ad.set(mySigningPublicBytes, 97);
      }
      this.additionalData = ad;
    }
  }

  async _kdfRootKey(rootKey, dhOutput) {
    const derived = await this.crypto.hkdf(this.crypto.concatArrays(rootKey, dhOutput), rootKey, this._ratchetInfo, 64);
    return [derived.slice(0, 32), derived.slice(32)];
  }
  async _kdfChainKey(chainKey) {
    return [(await this.crypto.sign(new Uint8Array([1]), chainKey)).slice(0, 32), await this.crypto.sign(new Uint8Array([2]), chainKey)];
  }
  _keyId(dh, n) { return `${this.crypto.toHexString(dh)}:${n}`; }
  _pruneExpired(now = Date.now()) {
    for (const [id, entry] of this.skippedKeys) if (now - entry.insertedAt >= DoubleRatchet.SKIPPED_KEY_TTL_MS) this.skippedKeys.delete(id);
  }
  _cache(dh, n, key, now = Date.now()) {
    this.skippedKeys.set(this._keyId(dh, n), { key, dhPublicKeyBytes: dh.slice(), n, insertedAt: now });
    while (this.skippedKeys.size > DoubleRatchet.MAX_CACHED_SKIPPED_KEYS) this.skippedKeys.delete(this.skippedKeys.keys().next().value);
  }
  async _skipUntil(until, dh) {
    if (!Number.isInteger(until) || until < 0 || until > 0xffffffff) throw new DR_Error('DR_COUNTER', 'Invalid message counter');
    const gap = until - this.Nr;
    if (gap < 0) throw new DR_Error('DR_COUNTER', 'Message counter was already consumed');
    if (gap > DoubleRatchet.MAX_SKIP) throw new DR_Error('DR_COUNTER', 'Message gap exceeds limit');
    if (gap && !this.receivingChainKey) throw new DR_Error('DR_AUTH_FAILED', 'No receiving chain key');
    for (; this.Nr < until; this.Nr++) {
      const [key, next] = await this._kdfChainKey(this.receivingChainKey);
      this.receivingChainKey = next; this._cache(dh, this.Nr, key);
    }
  }
  async _dhRatchetReceive(remote) {
    this.PN = this.Ns; this.Ns = 0; this.Nr = 0;
    const [root1, recv] = await this._kdfRootKey(this.rootKey, await this.crypto.deriveBits(this.dhPrivateKey, remote));
    this.rootKey = root1; this.receivingChainKey = recv;
    const kp = await this.crypto.generateDhKeyPair(); this.dhPrivateKey = kp.privateKey; this.dhPublicKeyBytes = kp.publicKeyBytes;
    const [root2, send] = await this._kdfRootKey(this.rootKey, await this.crypto.deriveBits(this.dhPrivateKey, remote));
    this.rootKey = root2; this.sendingChainKey = send;
  }
  _aad(header) {
    const dh = header.dhPublicKeyBytes, iv = header.iv;
    if (!(dh instanceof Uint8Array) || dh.length !== 32 || !(iv instanceof Uint8Array) || iv.length !== 12 ||
      !Number.isInteger(header.pn) || header.pn < 0 || header.pn > 0xffffffff ||
      !Number.isInteger(header.n) || header.n < 0 || header.n > 0xffffffff || header.v !== 3) throw new DR_Error('DR_BAD_HEADER', 'Invalid header');
    const headerBytes = new Uint8Array(53), view = new DataView(headerBytes.buffer);
    headerBytes[0] = 3; headerBytes.set(dh, 1); view.setUint32(33, header.pn); view.setUint32(37, header.n); headerBytes.set(iv, 41);
    // additionalData || header: binds identity keys into every AEAD operation
    const out = new Uint8Array(this.additionalData.length + headerBytes.length);
    out.set(this.additionalData, 0);
    out.set(headerBytes, this.additionalData.length);
    return out;
  }

  async encrypt(plaintext) {
    // Encrypt calls on the same session are serialized through _encryptQueue so
    // concurrent calls cannot interleave at the async _kdfChainKey() point and
    // derive keys from the same chain-key state (which would corrupt the ratchet).
    // Encrypt calls on different sessions are not serialized against each other.
    const run = () => this._encryptSerialized(plaintext);
    const result = this._encryptQueue.then(run, run); this._encryptQueue = result.catch(() => {}); return result;
  }

  async _encryptSerialized(plaintext) {
    if (!this.sendingChainKey && this._pendingRemoteKey) {
      const remote = this._pendingRemoteKey;
      const [r, recv] = await this._kdfRootKey(this.rootKey, await this.crypto.deriveBits(this.dhPrivateKey, remote));
      this.rootKey = r; this.receivingChainKey = recv;
      const kp = await this.crypto.generateDhKeyPair(); this.dhPrivateKey = kp.privateKey; this.dhPublicKeyBytes = kp.publicKeyBytes;
      const [r2, send] = await this._kdfRootKey(this.rootKey, await this.crypto.deriveBits(this.dhPrivateKey, remote));
      this.rootKey = r2; this.sendingChainKey = send; this._pendingRemoteKey = null;
    }
    if (!this.sendingChainKey) throw new DR_Error('DR_AUTH_FAILED', 'Not initialized for sending');
    if (this.Ns > 0xffffffff || this.PN > 0xffffffff) throw new DR_Error('DR_COUNTER', 'Message counter exhausted');
    const n = this.Ns++, pn = this.PN;
    const [key, next] = await this._kdfChainKey(this.sendingChainKey); this.sendingChainKey = next;
    const iv = this.crypto.generateNonce(12), header = { v: 3, dhPublicKeyBytes: this.dhPublicKeyBytes, pn, n, iv };
    const data = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : plaintext;
    return { header, ciphertext: await this.crypto.encrypt(data, key, iv, this._aad(header)) };
  }

  async decrypt(message) {
    const run = () => this._decryptTransactional(message);
    const result = this._decryptQueue.then(run, run); this._decryptQueue = result.catch(() => {}); return result;
  }
  async _decryptTransactional(message) {
    const snapshot = this.getState();
    this.restoreState({ ...snapshot, skippedKeys: snapshot.skippedKeys.map(e => ({ ...e })) });
    try {
      const { header, ciphertext } = message; const aad = this._aad(header);
      this._pruneExpired();
      const id = this._keyId(header.dhPublicKeyBytes, header.n);
      let key, cached = this.skippedKeys.has(id);
      if (cached) key = this.skippedKeys.get(id).key;
      else {
        const different = !this._lastPeerRatchetKey || !this.crypto.constantTimeEquals(header.dhPublicKeyBytes, this._lastPeerRatchetKey);
        if (different) {
          if (this._lastPeerRatchetKey && this.receivingChainKey) await this._skipUntil(header.pn, this._lastPeerRatchetKey);
          await this._dhRatchetReceive(header.dhPublicKeyBytes); this._lastPeerRatchetKey = header.dhPublicKeyBytes.slice();
        }
        await this._skipUntil(header.n, this._lastPeerRatchetKey);
        if (!this.receivingChainKey) throw new Error('[DR] No receiving chain key');
        [key, this.receivingChainKey] = await this._kdfChainKey(this.receivingChainKey); this.Nr = header.n + 1;
      }
      const plaintext = await this.crypto.decrypt(ciphertext, key, header.iv, aad);
      if (cached) this.skippedKeys.delete(id);
      return new TextDecoder().decode(plaintext);
    } catch (error) {
      this.restoreState(snapshot);
      // Annotate AES-GCM authentication failures with DR_AUTH_FAILED
      if (!error.code) {
        throw new DR_Error('DR_AUTH_FAILED', error.message);
      }
      throw error;
    }
  }

  getState() {
    this._pruneExpired();
    return { version: 5, rootKey: this.rootKey, sendingChainKey: this.sendingChainKey, receivingChainKey: this.receivingChainKey,
      dhPublicKeyBytes: this.dhPublicKeyBytes, dhPrivateKey: this.dhPrivateKey, _lastPeerRatchetKey: this._lastPeerRatchetKey,
      _pendingRemoteKey: this._pendingRemoteKey, Ns: this.Ns, Nr: this.Nr, PN: this.PN,
      additionalData: this.additionalData,
      skippedKeys: Array.from(this.skippedKeys.values(), e => ({ ...e })) };
  }
  restoreState(state) {
    if (!state || state.version !== 5) throw new DR_Error('DR_AUTH_FAILED', 'Unsupported ratchet state version; session setup required');
    if (![state.Ns, state.Nr, state.PN].every(n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff) || !Array.isArray(state.skippedKeys)) throw new Error('[DR] Malformed ratchet state');
    this.rootKey = state.rootKey; this.sendingChainKey = state.sendingChainKey; this.receivingChainKey = state.receivingChainKey;
    this.dhPublicKeyBytes = state.dhPublicKeyBytes; this.dhPrivateKey = state.dhPrivateKey; this._lastPeerRatchetKey = state._lastPeerRatchetKey;
    this._pendingRemoteKey = state._pendingRemoteKey; this.Ns = state.Ns; this.Nr = state.Nr; this.PN = state.PN;
    this.additionalData = state.additionalData || new Uint8Array(0);
    this.skippedKeys = new Map(state.skippedKeys.map(e => [this._keyId(e.dhPublicKeyBytes, e.n), { ...e }]));
    this._pruneExpired();
  }
}
if (typeof module !== 'undefined' && module.exports) module.exports = DoubleRatchet;
else if (typeof window !== 'undefined') window.DoubleRatchet = DoubleRatchet;


