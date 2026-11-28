const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { createDebouncedWriter, persistEncrypted, serializeHistory, parseHistory } = require('../frontend/js/history_store.js');

test('50 rapid history saves coalesce into one write', async () => {
  const writes = [];
  const writer = createDebouncedWriter((snapshot) => writes.push(snapshot), 20);
  for (let i = 0; i < 50; i++) writer.schedule(i);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepEqual(writes, [49]);
});

test('encrypted history persistence never falls back to plaintext', async () => {
  let writes = 0;
  const storage = { setItem() { writes++; } };
  const cryptoApi = {
    getRandomValues(bytes) { bytes.fill(7); return bytes; },
    subtle: { encrypt: async () => { throw new Error('mock encryption failure'); } },
  };
  await assert.rejects(
    persistEncrypted(storage, 'history', '{"secret":"plaintext"}', cryptoApi, async () => ({})),
    /mock encryption failure/
  );
  assert.equal(writes, 0);
});

test('history encryption key failure does not write plaintext', async () => {
  let writes = 0;
  await assert.rejects(persistEncrypted({ setItem() { writes++; } }, 'history', 'secret', {}, async () => null), /key unavailable/);
  assert.equal(writes, 0);
});

test('encrypted history uses compact base64 records that decrypt correctly', async () => {
  const rawKey = new Uint8Array(32).fill(3);
  const cryptoKey = await webcrypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
  let record;
  await persistEncrypted({ setItem(_key, value) { record = JSON.parse(value); } }, 'history', 'synthetic history', webcrypto, async () => cryptoKey);
  assert.equal(record.v, 2);
  const iv = Uint8Array.from(atob(record.iv), (char) => char.charCodeAt(0));
  const ciphertext = Uint8Array.from(atob(record.enc), (char) => char.charCodeAt(0));
  const plaintext = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, ciphertext);
  assert.equal(new TextDecoder().decode(plaintext), 'synthetic history');
});

test('pending reactions and removal tombstones survive history serialization', () => {
  const pending = { pending: [{ event: { type: 'reaction', target: 'a'.repeat(32), emoji: '❤️' }, senderId: 'alice', receivedAt: 123 }] };
  const history = { chat: [{ id: 'a'.repeat(32), reactions: { alice: { emoji: null, ts: 2, updatedAt: 123 } } }] };
  const restored = parseHistory(serializeHistory(history, { chat: pending }));
  assert.deepEqual(restored.history, history);
  assert.deepEqual(restored.reactionStates.chat.pending, pending.pending);
});
