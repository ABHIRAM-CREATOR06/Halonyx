/**
 * SignalProtocol — Main E2EE Coordinator for Halonyx
 *
 * Orchestrates:
 *   - Identity generation & IndexedDB persistence (Plan B)
 *   - X3DH session initiation (initiator & responder paths)
 *   - Double Ratchet encrypt / decrypt per session
 *   - Public key bundle upload to / fetch from server
 *
 * Usage:
 *   const sp = new SignalProtocol();
 *   await sp.init(myUsid, authToken);        // generates or restores identity
 *   await sp.openSession(peerUsid);          // X3DH as initiator
 *   const enc = await sp.encrypt(peerUsid, 'hello');   // → { header, ciphertext }
 *   const txt = await sp.decrypt(peerUsid, enc);        // → 'hello'
 */

const CryptoUtils = require("./crypto_utils");
const X3DH = require("./x3dh");
const IDBKeyStore = require("./idb_key_store");

// Crypto error codes — stable identifiers logged instead of error messages,
// so no sensitive details leak into logs.
class X3DH_Error extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "X3DH_Error";
  }
}

class SignalProtocol {
  constructor() {
    this.crypto   = new CryptoUtils();
    this.x3dh     = new X3DH(this.crypto);
    this.idb      = new IDBKeyStore();

    this.identity     = null;
    this.sessions     = new Map(); // peerId → DoubleRatchet instance
    this._sessionMeta = new Map(); // peerId → { peerIdentityPublicBytes, peerSigningPublicBytes } (pinned; survives reset)
    this._sessionStatus = new Map(); // peerId → "pending" | "confirmed", persisted with the session
    // Accepted ephemeral public keys per peer, retained so a replayed x3dh_init
    // (same ephemeral key) is ignored, also after a manual reset.
    this._acceptedEphemerals = new Map(); // peerId → Set of base64 ephemeral public keys
    this.userId   = null;
    this.token    = null;
    this._ready   = false;
  }

  static get SIGNED_PRE_KEY_ROTATION_INTERVAL() {
    return 7 * 24 * 60 * 60 * 1000; // 7 days
  }

  async rotateSignedPreKeyIfNecessary() {
    const now = Date.now();
    const lastRotation = this.identity?.signedPreKeyRotationAt || 0;
    if (now - lastRotation < SignalProtocol.SIGNED_PRE_KEY_ROTATION_INTERVAL) {
      return false;
    }

    const newSPK = await this.crypto.generateDhKeyPair();
    const newSPKSignature = await this.crypto.signEd25519(
      newSPK.publicKeyBytes,
      this.identity.signingPrivateKey
    );

    const newIdentity = {
      ...this.identity,
      signedPreKeyPublicBytes: newSPK.publicKeyBytes,
      signedPreKeyPrivate: newSPK.privateKey,
      signedPreKeySignature: newSPKSignature,
      signedPreKeyRotationAt: now,
    };

    try {
      const res = await fetch('/keys/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          identityKey: this.crypto.bufferToBase64(newSPK.publicKeyBytes),
        }),
      });
      if (!res.ok) {
        console.warn('[Signal] Failed to upload rotated signed pre-key');
        return false;
      }
    } catch (e) {
      console.warn('[Signal] Failed to upload rotated signed pre-key', e);
      return false;
    }

    this.identity = newIdentity;
    await this.idb.saveIdentity(newIdentity);
    console.log('[Signal] Signed pre-key rotated successfully');
    return true;
  }

  async clearSession(peerUsid) {
    this.sessions.delete(peerUsid);
    this._sessionMeta.delete(peerUsid);
    await this.idb.deleteSession(peerUsid);
  }

  _validateCryptoKey(key, algorithm, usage) {
    return !!key && key.type === 'private' && key.algorithm?.name === algorithm &&
      Array.from(key.usages || []).includes(usage);
  }

  _validateIdentity(identity, allowUnowned = false) {
    const bytes = (value, length) => value instanceof Uint8Array && value.length === length;
    if (!identity || (identity.ownerUserId !== this.userId && !(allowUnowned && identity.ownerUserId === undefined)) ||
        !bytes(identity.identityPublicBytes, 32) ||
        !bytes(identity.signingPublicBytes, 32) || !bytes(identity.signedPreKeyPublicBytes, 32) ||
        !bytes(identity.signedPreKeySignature, 64) ||
        !this._validateCryptoKey(identity.identityPrivateKey, 'X25519', 'deriveBits') ||
        !this._validateCryptoKey(identity.signedPreKeyPrivate, 'X25519', 'deriveBits') ||
        !this._validateCryptoKey(identity.signingPrivateKey, 'Ed25519', 'sign')) {
      throw new Error('Saved encryption identity is malformed or incompatible; local data was preserved');
    }
  }

  _validateOpkState(state) {
    if (state == null) return;
    if (state.ownerUserId !== undefined && state.ownerUserId !== this.userId ||
        !Number.isInteger(state.count) || !Array.isArray(state.keys) || state.count !== state.keys.length ||
        !Number.isInteger(state.lastKeyId) || state.lastKeyId < 0 ||
        new Set(state.keys.map((entry) => entry?.id)).size !== state.keys.length ||
        state.keys.some((entry) => !Number.isInteger(entry.id) || entry.id < 1 || entry.id > state.lastKeyId ||
          !this._validateCryptoKey(entry.privateKey, 'X25519', 'deriveBits'))) {
      throw new Error('Saved pre-key state is malformed; local data was preserved');
    }
  }

  _validateRatchetState(state) {
    const bytes = (value, optional = false) => optional && value == null || value instanceof Uint8Array && value.length === 32;
    if (!state || state.version !== 5 || !bytes(state.rootKey) || !bytes(state.dhPublicKeyBytes) ||
        !bytes(state.sendingChainKey, true) || !bytes(state.receivingChainKey, true) ||
        !bytes(state._lastPeerRatchetKey, true) || !bytes(state._pendingRemoteKey, true) ||
        ![state.Ns, state.Nr, state.PN].every(n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff) ||
        !Array.isArray(state.skippedKeys) || state.skippedKeys.some(e => !bytes(e.dhPublicKeyBytes) || !bytes(e.key) ||
          !Number.isInteger(e.n) || e.n < 0 || e.n > 0xffffffff || !Number.isFinite(e.insertedAt)) ||
        !this._validateCryptoKey(state.dhPrivateKey, 'X25519', 'deriveBits')) {
      throw new Error('A saved peer session is malformed or unsupported; local session data was preserved');
    }
  }

  // ── Initialization ────────────────────────────────────────────────────────

  /**
   * Initialize the protocol stack.
   * Restores identity from IndexedDB if available (Plan B),
   * otherwise generates a fresh identity and uploads the public bundle.
   *
   * @param {string} userId   raw USID stored in localStorage
   * @param {string} token    JWT auth token
   */
  async init(userId, token) {
    this.userId = userId;
    this.token  = token;

    this.idb.setUserId(userId);
    await this.idb.open();

    let stored = await this.idb.loadIdentity();
    if (stored) {
      this._validateIdentity(stored);
      console.log('[Signal] Restored identity from IndexedDB');
      this.identity = stored;
    } else {
      const legacy = await this.idb.loadLegacyData();
      const unownedSessions = legacy.sessions;
      const hasUnownedData = !!legacy.opkState && !legacy.opkState.ownerUserId || unownedSessions.length > 0;

      if (legacy.identity?.ownerUserId === userId) {
        throw new Error('The previously adopted local identity is missing; no replacement identity was generated');
      }
      if (legacy.identity && !legacy.identity.ownerUserId) {
        if (legacy.opkState?.ownerUserId && legacy.opkState.ownerUserId !== userId) {
          throw new Error('Legacy key records have conflicting account ownership; local data was preserved');
        }
        this._validateIdentity(legacy.identity, true);
        this._validateOpkState(legacy.opkState);
        const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function' &&
          window.confirm(`A legacy encryption identity without account metadata was found on this device. Use it for the account ${userId}? This will associate that saved identity with this account. Other accounts on this browser will receive separate identities. The original local records will be preserved.`);
        if (!confirmed) throw new Error('Saved local identity was not adopted; existing key data was preserved');
        await this.idb.adoptLegacyData((identity, opkState, sessions) => {
          this._validateIdentity(identity, true);
          this._validateOpkState(opkState);
        });
        stored = await this.idb.loadIdentity();
        this._validateIdentity(stored);
        this.identity = stored;
      } else if (hasUnownedData || legacy.identity?.ownerUserId) {
        if (legacy.identity?.ownerUserId && legacy.identity.ownerUserId !== userId && !hasUnownedData) {
          // A different account already owns the preserved legacy records.
        } else {
          throw new Error('Incomplete or already-associated legacy key data was found; local data was preserved and no new identity was generated');
        }
        console.log('[Signal] Generating identity in this account’s isolated local store');
        const bundle = await this.x3dh.generateKeyBundle();
        this._validateIdentity(bundle, true);
        await this.idb.saveIdentity(bundle);
        this.identity = bundle;
      } else {
        const opkState = await this.idb.loadOpkState();
        const sessions = await this.idb.loadAllSessions();
        if (opkState || sessions.length) {
          throw new Error('Saved account key material exists without its identity; local data was preserved and no replacement was generated');
        }
        console.log('[Signal] Generating new identity…');
        const bundle = await this.x3dh.generateKeyBundle();
        this._validateIdentity(bundle, true);
        await this.idb.saveIdentity(bundle);
        this.identity = bundle;
      }
    }
    this._validateOpkState(await this.idb.loadOpkState());
    // Always sync public bundle to server so keys.db is kept populated
    try {
      await this._uploadPublicBundle();
    } catch (uploadErr) {
      console.warn('[Signal] Key bundle upload error during init:', uploadErr);
    }

    // Restore any persisted sessions. A restored session defaults to "pending"
    // (we sent an init and have not yet confirmed) unless it was persisted as
    // confirmed, so a confirmed session survives reload and is never replaced
    // by a stale or duplicate x3dh_init.
    const savedSessions = await this.idb.loadAllSessions();
    for (const { peerId, ratchetState, status } of savedSessions) {
      try {
        this._validateRatchetState(ratchetState);
        const dr = new DoubleRatchet(this.crypto);
        dr.restoreState(ratchetState);
        this.sessions.set(peerId, dr);
        this._sessionStatus.set(peerId, status || "pending");
        console.log(`[Signal] Restored session with ${peerId.substring(0, 12)}… (${this._sessionStatus.get(peerId)})`);
      } catch (error) {
        // Old state has no counters or skipped-key cache and cannot safely resume.
        await this.idb.deleteSession(peerId);
        console.warn('[Signal] Discarded incompatible saved session; session setup is required');
      }
    }

    this._ready = true;
    console.log('[Signal] Protocol ready');
    this.replenishPreKeysIfNecessary().catch(() => {
      console.warn('[Signal] Pre-key replenishment failed; existing local keys were preserved');
    });
  }

  // ── Key bundle upload / fetch ─────────────────────────────────────────────

  async _uploadPublicBundle() {
    const encoded = this.x3dh.encodePublicBundle(this.identity);
    const res = await fetch('/keys/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.token}`,
      },
      body: JSON.stringify({ bundle: encoded }),
    });
    if (res.status === 401) {
      if (typeof window !== 'undefined' && typeof window.handleAuthError === 'function') {
        window.handleAuthError("Session expired during key upload");
      }
    }
    if (!res.ok) console.error('[Signal] Key bundle upload failed', await res.text());
    else console.log('[Signal] Public key bundle uploaded');
  }

  async replenishPreKeysIfNecessary() {
    if (this._preKeyReplenishment) return this._preKeyReplenishment;
    const replenishment = this._replenishPreKeysIfNecessary();
    this._preKeyReplenishment = replenishment;
    try {
      return await replenishment;
    } finally {
      if (this._preKeyReplenishment === replenishment) this._preKeyReplenishment = null;
    }
  }

  async _replenishPreKeysIfNecessary() {
    let opkState = await this.idb.loadOpkState() || { count: 0, keys: [], lastKeyId: 0 };
    this._validateOpkState(opkState);
    if (opkState.count < 20) {
      console.log(`[Signal] OPK count low (${opkState.count}), generating fresh batch…`);
      const newPreKeys = [];
      const newPrivateKeys = [];
      
      let currentId = opkState.lastKeyId;
      for (let i = 0; i < 100; i++) {
        const ek = await this.crypto.generateDhKeyPair();
        currentId++;
        const id = currentId;
        newPreKeys.push({ id, publicKey: this.crypto.bufferToBase64(ek.publicKeyBytes) });
        newPrivateKeys.push({ id, privateKey: ek.privateKey });
      }
      
      const res = await fetch('/keys/replenish', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.token}`,
        },
        body: JSON.stringify({ preKeys: newPreKeys }),
      });
      
      if (res.status === 401) {
        if (typeof window !== 'undefined' && typeof window.handleAuthError === 'function') {
          window.handleAuthError("Session expired during key replenishment");
        }
      }

      if (res.ok) {
        opkState.keys = opkState.keys.concat(newPrivateKeys);
        opkState.count = opkState.keys.length;
        opkState.lastKeyId = currentId;
        await this.idb.saveOpkState(opkState);
        console.log(`[Signal] Pre-keys replenished successfully. New count: ${opkState.count}`);
      } else {
        console.error('[Signal] Failed to replenish pre-keys');
      }
    }
  }

  async _fetchPeerBundle(peerUsid) {
    const res = await fetch(`/keys/${encodeURIComponent(peerUsid)}`);
    if (!res.ok) throw new X3DH_Error('X3DH_BAD_OPK', 'No key bundle for peer');
    const { bundle, opk } = await res.json();
    const decoded = this.x3dh.decodePublicBundle(bundle);
    decoded.opk = opk || null;
    return decoded;
  }

  // ── Session management ────────────────────────────────────────────────────

  /**
   * Open a session with a peer as initiator (X3DH → Double Ratchet).
   * If a session already exists in memory or IDB, returns immediately.
   *
   * @param {string} peerUsid   hashed USID of the peer
   * @returns {{ ephemeralPublicBytes: Uint8Array }}  initial message payload to send over WS
   */
  async openSession(peerUsid) {
    if (this.sessions.has(peerUsid)) {
      console.log(`[Signal] Session with ${peerUsid.substring(0,12)} already open`);
      return null;
    }

    const peerBundle = await this._fetchPeerBundle(peerUsid);

    // Key pinning: reject if peer's identity or signing key changed since last session
    const prevMeta = this._sessionMeta.get(peerUsid);
    if (prevMeta) {
      if (!this.crypto.constantTimeEquals(prevMeta.peerIdentityPublicBytes, peerBundle.identityPublicBytes)) {
        throw new Error('[Signal] Peer identity key changed since last session; rejecting');
      }
      if (prevMeta.peerSigningPublicBytes && !this.crypto.constantTimeEquals(prevMeta.peerSigningPublicBytes, peerBundle.signingPublicBytes)) {
        throw new Error('[Signal] Peer signing key changed since last session; rejecting');
      }
    }

    let theirOpkBytes = null;
    let opkId = null;
    if (peerBundle.opk && peerBundle.opk.publicKey) {
      try {
        theirOpkBytes = this.crypto.base64ToBuffer(peerBundle.opk.publicKey);
        opkId = peerBundle.opk.id;
      } catch (opkErr) {
        console.warn('[Signal] Could not parse peer OPK, falling back to 3-DH:', opkErr);
      }
    }

    // X3DH — initiator path (4-DH if OPK present, else 3-DH fallback)
    const { ephemeralPublicBytes, sharedSecret, usedOpk } = await this.x3dh.createInitialMessage(
      this.identity.identityPrivateKey,
      this.identity.identityPublicBytes,
      peerBundle.identityPublicBytes,
      peerBundle.signedPreKeyPublicBytes,
      peerBundle.signedPreKeySignature,
      peerBundle.signingPublicBytes,
      theirOpkBytes,
    );

    // Initialize Double Ratchet (initiator)
    const dr = new DoubleRatchet(this.crypto);
    await dr.initialize(sharedSecret, peerBundle.signedPreKeyPublicBytes, true,
      null,
      this.identity.identityPublicBytes,
      this.identity.signingPublicBytes,
      peerBundle.identityPublicBytes,
      peerBundle.signingPublicBytes,
    );
    this.sessions.set(peerUsid, dr);
    this._sessionMeta.set(peerUsid, { peerIdentityPublicBytes: peerBundle.identityPublicBytes, peerSigningPublicBytes: peerBundle.signingPublicBytes });
    // A locally initiated session is pending until the peer's init is accepted or
    // a message from them is successfully decrypted.
    this._sessionStatus.set(peerUsid, "pending");
    await this.idb.saveSession(peerUsid, dr.getState(), "pending");

    console.log(`[Signal] Session opened with ${peerUsid.substring(0,12)}… (${usedOpk ? '4-DH' : '3-DH fallback'}, pending)`);

    // Return the X3DH initial message payload (sent over WS so peer can respond)
    return {
      type:                   'x3dh_init',
      senderIdentityPublic:   this.crypto.bufferToBase64(this.identity.identityPublicBytes),
      senderSigningPublic:    this.crypto.bufferToBase64(this.identity.signingPublicBytes),
      senderSpkPublic:        this.crypto.bufferToBase64(this.identity.signedPreKeyPublicBytes),
      senderSpkSignature:     this.crypto.bufferToBase64(this.identity.signedPreKeySignature),
      ephemeralPublic:        this.crypto.bufferToBase64(ephemeralPublicBytes),
      ratchetPublic:          this.crypto.bufferToBase64(dr.dhPublicKeyBytes),
      opkId:                  usedOpk ? opkId : null,
    };
  }

  /**
   * Validate and derive a responder session from an x3dh_init without installing
   * it. Throws X3DH_Error on any validation or derivation failure, so the caller
   * can derive+persist a replacement before discarding an existing session.
   *
   * @returns {Object} { dr, meta, opkIdx, myOpkPrivate, opkState, theirEphemeralPublicBytes }
   */
  async _prepareResponderSession(peerUsid, msg) {
    // Key pinning: reject if peer's identity or signing key changed since last session
    const prevMeta = this._sessionMeta.get(peerUsid);
    const theirIdentityPublicBytes = this.crypto.base64ToBuffer(msg.senderIdentityPublic);
    const theirSigningPublic = this.crypto.base64ToBuffer(msg.senderSigningPublic);
    if (prevMeta) {
      if (!this.crypto.constantTimeEquals(prevMeta.peerIdentityPublicBytes, theirIdentityPublicBytes)) {
        throw new X3DH_Error('X3DH_BAD_IDENTITY', 'Peer identity key changed since last session; rejecting');
      }
      if (prevMeta.peerSigningPublicBytes && !this.crypto.constantTimeEquals(prevMeta.peerSigningPublicBytes, theirSigningPublic)) {
        throw new X3DH_Error('X3DH_BAD_SIGNATURE', 'Peer signing key changed since last session; rejecting');
      }
    }

    const theirEphemeralPublicBytes = this.crypto.base64ToBuffer(msg.ephemeralPublic);

    // Verify their signed pre-key before using it
    const theirSpkPublicBytes = this.crypto.base64ToBuffer(msg.senderSpkPublic);
    const theirSpkSignature = this.crypto.base64ToBuffer(msg.senderSpkSignature);
    const valid = await this.crypto.verifyEd25519(theirSpkPublicBytes, theirSpkSignature, theirSigningPublic);
    if (!valid) throw new X3DH_Error('X3DH_BAD_SIGNATURE', 'Peer SPK signature invalid — rejecting session');

    // Look up one-time prekey if initiator used DH4 (consume only after session succeeds)
    let myOpkPrivate = null;
    let opkIdx = -1;
    const opkState = (await this.idb.loadOpkState()) || { count: 0, keys: [], lastKeyId: 0 };
    this._validateOpkState(opkState);
    if (msg.opkId !== undefined && msg.opkId !== null && Array.isArray(opkState.keys)) {
      opkIdx = opkState.keys.findIndex((k) => k.id === msg.opkId);
      if (opkIdx !== -1) {
        myOpkPrivate = opkState.keys[opkIdx].privateKey;
      }
    }
    if (msg.opkId !== undefined && msg.opkId !== null && !myOpkPrivate) {
      throw new X3DH_Error('X3DH_BAD_OPK', 'One-time pre-key unavailable; rejecting mismatched X3DH session');
    }

    // X3DH — responder path (4-DH if OPK was matched, else 3-DH fallback)
    const { sharedSecret } = await this.x3dh.processInitialMessage(
      theirIdentityPublicBytes,
      theirEphemeralPublicBytes,
      this.identity.identityPrivateKey,
      this.identity.signedPreKeyPrivate,
      myOpkPrivate,
    );

    // Use initiator's ratchet public key if provided, else fall back to identity public
    const theirRatchetPublicBytes = msg.ratchetPublic
      ? this.crypto.base64ToBuffer(msg.ratchetPublic)
      : theirIdentityPublicBytes;

    // Initialize Double Ratchet (responder)
    const dr = new DoubleRatchet(this.crypto);
    await dr.initialize(
      sharedSecret,
      theirRatchetPublicBytes,
      false,
      {
        privateKey: this.identity.signedPreKeyPrivate,
        publicKeyBytes: this.identity.signedPreKeyPublicBytes,
      },
      this.identity.identityPublicBytes,
      this.identity.signingPublicBytes,
      theirIdentityPublicBytes,
      theirSigningPublic,
    );

    return {
      dr,
      meta: { peerIdentityPublicBytes: theirIdentityPublicBytes, peerSigningPublicBytes: theirSigningPublic },
      opkIdx,
      myOpkPrivate,
      opkState,
      theirEphemeralPublicBytes,
    };
  }

  /**
   * Process an incoming X3DH init message (responder path).
   * Creates a session and saves it to IDB.
   *
   * An existing session (pending or confirmed) is never replaced: the status is
   * reported as "existing" and the caller decides. A repeat of an already
   * accepted ephemeral key is also ignored (also after a manual reset).
   *
   * @param {string} peerUsid
   * @param {Object} msg   the x3dh_init payload received over WS
   */
  async acceptSession(peerUsid, msg) {
    // If a session already exists, keep it and report status instead of
    // silently returning. The caller decides whether to replace.
    if (this.sessions.has(peerUsid)) {
      return { status: "existing", peerUsid };
    }

    // Ignore repeats of an ephemeral key we already accepted. Accepted
    // ephemeral keys are retained across a manual reset, so a replayed init
    // cannot resurrect a session the user reset.
    const theirEphemeralPublic = msg?.ephemeralPublic;
    if (theirEphemeralPublic && this._isAcceptedEphemeral(peerUsid, theirEphemeralPublic)) {
      return { status: "existing", peerUsid };
    }

    const pkg = await this._prepareResponderSession(peerUsid, msg);

    this.sessions.set(peerUsid, pkg.dr);
    this._sessionMeta.set(peerUsid, pkg.meta);
    this._sessionStatus.set(peerUsid, "confirmed");
    await this.idb.saveSession(peerUsid, pkg.dr.getState(), "confirmed");
    this._recordAcceptedEphemeral(peerUsid, msg.ephemeralPublic);

    if (pkg.opkIdx !== -1) {
      pkg.opkState.keys.splice(pkg.opkIdx, 1);
      pkg.opkState.count = pkg.opkState.keys.length;
      await this.idb.saveOpkState(pkg.opkState);
      this.replenishPreKeysIfNecessary();
    }

    console.log(`[Signal] Accepted session from ${peerUsid.substring(0,12)}… (${pkg.myOpkPrivate ? '4-DH' : '3-DH fallback'})`);

    return { status: "accepted", peerUsid };
  }

  /**
   * Replace a pending session with the peer's x3dh_init (tie-break loser).
   *
   * The replacement is derived and persisted before the old session is
   * discarded, so any failure leaves the old session unchanged. A confirmed
   * session is never replaced; only a manual reset (closeSession) can clear it.
   *
   * @param {string} peerUsid
   * @param {Object} msg   the x3dh_init payload received over WS
   */
  async replaceSession(peerUsid, msg) {
    const status = this._sessionStatus.get(peerUsid);
    if (status === "confirmed") {
      throw new X3DH_Error('X3DH_SESSION_CONFIRMED', 'Confirmed session cannot be replaced by an incoming init');
    }
    if (!this.sessions.has(peerUsid)) {
      throw new X3DH_Error('X3DH_NO_SESSION', 'No pending session to replace');
    }

    // A replay of an already-accepted ephemeral key is ignored even mid-reset.
    const theirEphemeralPublic = msg?.ephemeralPublic;
    if (theirEphemeralPublic && this._isAcceptedEphemeral(peerUsid, theirEphemeralPublic)) {
      return { status: "existing", peerUsid };
    }

    // Derive the replacement fully before touching the old session. Any throw
    // here leaves the old session completely unchanged.
    const pkg = await this._prepareResponderSession(peerUsid, msg);

    // Persist the replacement before discarding the old session.
    await this.idb.saveSession(peerUsid, pkg.dr.getState(), "confirmed");

    // Only now discard the old session and install the replacement.
    this.sessions.set(peerUsid, pkg.dr);
    this._sessionMeta.set(peerUsid, pkg.meta);
    this._sessionStatus.set(peerUsid, "confirmed");
    this._recordAcceptedEphemeral(peerUsid, msg.ephemeralPublic);

    if (pkg.opkIdx !== -1) {
      pkg.opkState.keys.splice(pkg.opkIdx, 1);
      pkg.opkState.count = pkg.opkState.keys.length;
      await this.idb.saveOpkState(pkg.opkState);
      this.replenishPreKeysIfNecessary();
    }

    console.log(`[Signal] Replaced pending session with peer's X3DH init for ${peerUsid.substring(0,12)}… (${pkg.myOpkPrivate ? '4-DH' : '3-DH fallback'})`);

    return { status: "accepted", peerUsid };
  }

  _isAcceptedEphemeral(peerUsid, ephemeralPublicBase64) {
    const set = this._acceptedEphemerals.get(peerUsid);
    return !!set && set.has(ephemeralPublicBase64);
  }

  _recordAcceptedEphemeral(peerUsid, ephemeralPublicBase64) {
    if (!ephemeralPublicBase64) return;
    let set = this._acceptedEphemerals.get(peerUsid);
    if (!set) {
      set = new Set();
      this._acceptedEphemerals.set(peerUsid, set);
    }
    set.add(ephemeralPublicBase64);
  }

  // ── Encrypt / Decrypt ─────────────────────────────────────────────────────

  /**
   * Encrypt a plaintext string for a peer.
   * @returns {{ header: { dhPublicKeyBytes, iv }, ciphertext: Uint8Array }}
   */
  async encrypt(peerUsid, plaintext) {
    const dr = this.sessions.get(peerUsid);
    if (!dr) { const e = new Error('[Signal] No session with peer'); e.code = 'SIGNAL_NO_SESSION'; throw e; }

    const result = await dr.encrypt(plaintext);

    // Persist updated ratchet state after every encrypt (only if account is bound)
    if (this.idb.userId) {
      await this.idb.saveSession(peerUsid, dr.getState(), this._sessionStatus.get(peerUsid) || "pending");
    }

    // Encode for wire transmission
    return {
      header: {
        v: result.header.v,
        dhPublicKeyBytes: this.crypto.bufferToBase64(result.header.dhPublicKeyBytes),
        pn: result.header.pn,
        n: result.header.n,
        iv:               this.crypto.bufferToBase64(result.header.iv),
      },
      ciphertext: this.crypto.bufferToBase64(result.ciphertext),
    };
  }

  /**
   * Decrypt an incoming encrypted message from a peer.
   * @param {string} peerUsid
   * @param {{ header, ciphertext }} wireMsg  encoded payload from WS
   * @returns {string} plaintext
   */
  async decrypt(peerUsid, wireMsg) {
    const dr = this.sessions.get(peerUsid);
    if (!dr) { const e = new Error('[Signal] No session with peer'); e.code = 'SIGNAL_NO_SESSION'; throw e; }

    const h = wireMsg?.header;
    const validCounter = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
    if (!h || h.v !== 3 || !validCounter(h.pn) || !validCounter(h.n) || typeof h.dhPublicKeyBytes !== 'string' || typeof h.iv !== 'string' || typeof wireMsg.ciphertext !== 'string') {
      throw new Error('[Signal] Malformed encrypted message header');
    }
    const msg = {
      header: {
        v: h.v,
        dhPublicKeyBytes: this.crypto.base64ToBuffer(wireMsg.header.dhPublicKeyBytes),
        pn: h.pn,
        n: h.n,
        iv:               this.crypto.base64ToBuffer(wireMsg.header.iv),
      },
      ciphertext: this.crypto.base64ToBuffer(wireMsg.ciphertext),
    };

    const plaintext = await dr.decrypt(msg);

    // Successfully decrypting a message from the peer confirms the session.
    this._sessionStatus.set(peerUsid, "confirmed");

    // Persist updated ratchet state after every decrypt (only if account is bound)
    if (this.idb.userId) {
      await this.idb.saveSession(peerUsid, dr.getState(), "confirmed");
    }

    return plaintext;
  }

  hasSession(peerUsid) {
    return this.sessions.has(peerUsid);
  }

  getSessionStatus(peerUsid) {
    return this._sessionStatus.get(peerUsid);
  }

  isSessionConfirmed(peerUsid) {
    return this._sessionStatus.get(peerUsid) === "confirmed";
  }

  isSessionPending(peerUsid) {
    return this._sessionStatus.get(peerUsid) === "pending";
  }

  isAwaitingFirstMessage(peerUsid) {
    const dr = this.sessions.get(peerUsid);
    return !!dr && !dr.receivingChainKey && dr._pendingRemoteKey instanceof Uint8Array;
  }

  /**
   * Compute a Safety Number for the session with a peer.
   *
   * Algorithm (deterministic on both sides):
   *   1. Sort both identity public key byte arrays lexicographically
   *      so Alice and Bob use the same ordering regardless of who calls.
   *   2. HKDF-SHA-256(IKM = concat(keyA, keyB), salt = zeros, info = label)
   *      → 30 bytes of output.
   *   3. Split into 12 chunks of 2.5 bytes → each chunk → mod 100 000
   *      → zero-padded to 5 digits.
   *
   * If Alice and Bob see the same number, no key was substituted.
   *
   * @param {string} peerUsid
   * @returns {string}  e.g. "05 123 45 678 901 23 456 78 901 234 567 89"
   *                    formatted as four rows of three 5-digit groups
   */
  async computeSafetyNumber(peerUsid) {
    if (!this.identity) throw new Error('[Signal] Not initialized');

    const session = this._sessionMeta.get(peerUsid);
    if (!session || !session.peerIdentityPublicBytes)
      throw new Error('[Signal] No session or missing peer identity key');

    const myIK   = this.identity.identityPublicBytes;
    const mySIG  = this.identity.signingPublicBytes;
    const peerIK = session.peerIdentityPublicBytes;
    const peerSIG = session.peerSigningPublicBytes;

    // Include both signing keys when available; fall back to identity-only
    // for sessions established before this change.
    const keys = peerSIG ? [myIK, mySIG, peerIK, peerSIG] : [myIK, peerIK];
    keys.sort((a, b) => {
      const len = Math.min(a.length, b.length);
      for (let i = 0; i < len; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
      return a.length - b.length;
    });

    const ikm  = this.crypto.concatArrays(...keys);
    const salt = new Uint8Array(32);
    const info = new TextEncoder().encode('HalonyxSafetyNumber');
    const out  = await this.crypto.hkdf(ikm, salt, info, 30);

    return this._formatSafetyNumber(out);
  }

  /** Lexicographic byte comparison. Returns negative, 0, or positive. */
  _compareBytes(a, b) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return a.length - b.length;
  }

  /**
   * Convert 30 raw bytes to 12 groups of 5 digits.
   * Each group is derived from a rolling 4-byte window → mod 100 000.
   */
  _formatSafetyNumber(bytes) {
    const groups = [];
    for (let i = 0; i < 12; i++) {
      let val = 0;
      for (let j = 0; j < 4; j++) {
        val = val * 256 + bytes[(i * 2 + j) % bytes.length];
      }
      groups.push(String(Math.abs(val % 100000)).padStart(5, '0'));
    }
    // Return as 4 rows of 3 groups for display
    return [
      groups.slice(0, 3).join(' '),
      groups.slice(3, 6).join(' '),
      groups.slice(6, 9).join(' '),
      groups.slice(9, 12).join(' '),
    ].join('\n');
  }


  async closeSession(peerUsid) {
    this.sessions.delete(peerUsid);
    this._sessionStatus.delete(peerUsid);
    // A reset keeps the pinned identity and signing keys; accepting changed
    // keys is a separate, explicit user action.
    await this.idb.deleteSession(peerUsid);
  }

  /** Explicit local-data deletion for the currently initialized account. */
  async clear() {
    this.sessions.clear();
    this._sessionMeta.clear();
    this._sessionStatus.clear();
    this._acceptedEphemerals.clear();
    this.identity = null;
    this._ready   = false;
    await this.idb.clearAll();
  }

  get isReady() { return this._ready; }
}

if (typeof module !== 'undefined' && module.exports) module.exports = SignalProtocol;
else if (typeof window !== 'undefined') window.SignalProtocol = SignalProtocol;
