const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../frontend/js/reactions.js');

const id = 'a'.repeat(32);
const other = 'b'.repeat(32);

test('reaction reducer adds, replaces, removes and ignores duplicate delivery', () => {
  let state = R.addMessage({}, id, 100);
  state = R.applyReaction(state, { type: 'reaction', target: id, emoji: '❤️', ts: 1 }, 'alice', 101);
  assert.equal(state.reactions[id].alice.emoji, '❤️');
  state = R.applyReaction(state, { type: 'reaction', target: id, emoji: '👍', ts: 2 }, 'alice', 102);
  assert.equal(state.reactions[id].alice.emoji, '👍');
  const duplicate = R.applyReaction(state, { type: 'reaction', target: id, emoji: '👍', ts: 2 }, 'alice', 103);
  assert.deepEqual(duplicate.reactions, state.reactions);
  state = R.applyReaction(state, { type: 'reaction', target: id, emoji: null, ts: 3 }, 'alice', 104);
  assert.equal(state.reactions[id].alice.emoji, null);
  assert.equal(R.applyReaction(state, { type: 'reaction', target: id, emoji: '❤️', ts: 2 }, 'alice', 105).reactions[id].alice.emoji, null);
});

test('reaction arriving before its target is buffered then applied', () => {
  let state = R.applyReaction({}, { type: 'reaction', target: id, emoji: '❤️', ts: 1 }, 'alice', 100);
  assert.equal(state.pending.length, 1);
  state = R.addMessage(state, id, new Set(['alice']), 101);
  assert.equal(state.reactions[id].alice.emoji, '❤️');
  assert.equal(state.pending.length, 0);
});

test('unknown targets stay pending, but a target in another chat cannot consume them', () => {
  const state = R.applyReaction({}, { type: 'reaction', target: id, emoji: '❤️' }, 'alice', 100);
  assert.equal(R.addMessage(state, other, new Set(['alice']), 101).pending.length, 1);
  assert.equal(R.addMessage(state, id, new Set(['bob']), 101).pending.length, 0);
});

test('malformed, oversized, non-allowlisted and spoofed reactions are ignored', () => {
  const event = { type: 'reaction', target: id, emoji: '❤️' };
  assert.equal(R.applyReaction({}, { ...event, emoji: '💣' }, 'alice').pending.length, 0);
  assert.equal(R.applyReaction({}, { ...event, target: 'x'.repeat(400) }, 'alice').pending.length, 0);
  assert.equal(R.applyReaction({}, { ...event, senderId: 'attacker' }, 'alice').pending.length, 0);
  assert.equal(R.applyReaction({}, { ...event, extra: 'x'.repeat(300) }, 'alice').pending.length, 0);
  assert.equal(R.applyReaction({}, { ...event, groupId: '../other' }, 'alice').pending.length, 0);
  assert.equal(R.validEvent({ ...event, ts: 300101 }, 'alice', 100), false);
});

test('reaction routes only to authenticated direct chat or a group containing the sender', () => {
  const group = { id: 'grp_0123456789abcdef', members: ['0xALICE', 'bob'] };
  assert.equal(R.resolveChat({ type: 'reaction' }, 'peer', () => null), 'peer');
  assert.equal(R.resolveChat({ type: 'reaction', groupId: group.id }, 'alice', () => group), group.id);
  assert.equal(R.resolveChat({ type: 'reaction', groupId: group.id }, 'mallory', () => group), null);
  assert.equal(R.targetMatchesChat({ group: { id: group.id } }, group.id, group.id), true);
  assert.equal(R.targetMatchesChat({ group: { id: 'grp_abcdef0123456789' } }, group.id, group.id), false);
  assert.equal(R.targetMatchesChat({ group: { id: group.id } }, 'alice', null), false);
});

test('pending queue has seven-day TTL and per-sender/total caps', () => {
  let state = R.applyReaction({}, { type: 'reaction', target: id, emoji: '❤️' }, 'old', 0);
  state = R.applyReaction(state, { type: 'reaction', target: other, emoji: '❤️' }, 'new', 8 * 24 * 60 * 60 * 1000);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].senderId, 'new');
});

test('pending reactions are capped oldest-first per sender and in total', () => {
  let state = {};
  for (let i = 0; i < 205; i++) {
    state = R.applyReaction(state, { type: 'reaction', target: i.toString(16).padStart(32, '0'), emoji: '❤️', ts: i + 1 }, 'alice', i + 1);
  }
  assert.equal(state.pending.length, R.MAX_PENDING_PER_SENDER);
  assert.equal(state.pending[0].event.ts, 6);
  for (let sender = 0; sender < 5; sender++) {
    for (let i = 0; i < 200; i++) {
      const target = (10000 + sender * 200 + i).toString(16).padStart(32, '0');
      state = R.applyReaction(state, { type: 'reaction', target, emoji: '👍', ts: i + 1 }, `sender${sender}`, 1000 + sender * 200 + i);
    }
  }
  assert.equal(state.pending.length, R.MAX_PENDING_TOTAL);
  assert.ok(state.pending.every((item, index, all) => index === 0 || item.receivedAt >= all[index - 1].receivedAt));
});
