(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HalonyxHistoryStore = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function createDebouncedWriter(write, delay = 250, timers = globalThis) {
    let timer = null;
    let latest;
    let chain = Promise.resolve();
    const flush = () => {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      if (latest === undefined) return chain;
      const value = latest;
      latest = undefined;
      chain = chain.catch(() => {}).then(() => write(value));
      return chain;
    };
    return {
      schedule(value) {
        latest = value;
        if (timer !== null) timers.clearTimeout(timer);
        timer = timers.setTimeout(() => { timer = null; void flush().catch(() => {}); }, delay);
      },
      flush,
    };
  }
  async function persistEncrypted(storage, key, plaintext, cryptoApi, getKey) {
    const cryptoKey = await getKey();
    if (!cryptoKey) throw new Error('History encryption key unavailable');
    const iv = cryptoApi.getRandomValues(new Uint8Array(12));
    const ciphertext = await cryptoApi.subtle.encrypt(
      { name: 'AES-GCM', iv }, cryptoKey, new TextEncoder().encode(plaintext)
    );
    const base64 = (bytes) => {
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    };
    storage.setItem(key, JSON.stringify({ v: 2, enc: base64(new Uint8Array(ciphertext)), iv: base64(iv) }));
  }
  function serializeHistory(history, reactions) {
    return JSON.stringify({ __halonyxHistory: 2, history, reactionStates: reactions });
  }
  function parseHistory(value) {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed?.__halonyxHistory === 2 && parsed.history && typeof parsed.history === 'object') {
      return { history: parsed.history, reactionStates: parsed.reactionStates || {} };
    }
    return { history: parsed && typeof parsed === 'object' ? parsed : {}, reactionStates: {} };
  }
  return { createDebouncedWriter, persistEncrypted, serializeHistory, parseHistory };
}));
