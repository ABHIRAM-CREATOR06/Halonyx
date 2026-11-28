(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HalonyxReactions = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const ALLOWED_EMOJIS = Object.freeze(['❤️', '👍', '😂', '😮', '😢', '🙏']);
  const TARGET_RE = /^[a-f0-9]{32}$/;
  const MAX_EVENT_BYTES = 256;
  const MAX_PENDING_PER_SENDER = 200;
  const MAX_PENDING_TOTAL = 1000;
  const TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

  function prune(state, now) {
    const pending = (Array.isArray(state.pending) ? state.pending : [])
      .filter((item) => item && Number.isFinite(item.receivedAt) && now - item.receivedAt < TTL_MS)
      .sort((a, b) => a.receivedAt - b.receivedAt);
    const bySender = new Map();
    const bounded = [];
    for (const item of pending) {
      const count = bySender.get(item.senderId) || 0;
      if (count >= MAX_PENDING_PER_SENDER) continue;
      bySender.set(item.senderId, count + 1);
      bounded.push(item);
    }
    const reactions = { ...(state.reactions || {}) };
    for (const [target, senders] of Object.entries(reactions)) {
      const kept = { ...senders };
      for (const [sender, record] of Object.entries(kept)) {
        if (record?.emoji === null && (!Number.isFinite(record.updatedAt) || now - record.updatedAt >= TTL_MS)) delete kept[sender];
      }
      reactions[target] = kept;
    }
    return { pending: bounded.slice(-MAX_PENDING_TOTAL), reactions };
  }

  function validEvent(event, senderId, now = Date.now()) {
    if (!event || typeof event !== 'object' || Array.isArray(event) || event.type !== 'reaction' ||
        !TARGET_RE.test(event.target || '') ||
        !(event.emoji === null || (typeof event.emoji === 'string' && ALLOWED_EMOJIS.includes(event.emoji))) ||
        typeof senderId !== 'string' || !senderId || senderId.length > 128 ||
        (event.senderId !== undefined && event.senderId !== senderId) ||
        (event.from !== undefined && event.from !== senderId) ||
        (event.groupId !== undefined && (typeof event.groupId !== 'string' || !/^grp_[a-z0-9]{8,64}$/i.test(event.groupId))) ||
        (event.ts !== undefined && (!Number.isSafeInteger(event.ts) || event.ts < 0 || event.ts > now + MAX_FUTURE_SKEW_MS))) return false;
    try { return JSON.stringify(event).length <= MAX_EVENT_BYTES; } catch (_) { return false; }
  }

  function resolveChat(event, senderId, groupLookup) {
    if (typeof senderId !== 'string' || !senderId) return null;
    if (event?.groupId === undefined) return senderId;
    const group = groupLookup?.(event.groupId);
    const normalize = (id) => String(id || '').trim().toLowerCase().replace(/^0x/, '');
    return group && Array.isArray(group.members) && group.members.some((member) => normalize(member) === normalize(senderId))
      ? event.groupId : null;
  }

  function targetMatchesChat(targetMessage, chatId, groupId) {
    if (!targetMessage) return true;
    return groupId ? targetMessage.group?.id === groupId : !targetMessage.group && typeof chatId === 'string';
  }

  function applyReaction(state, event, senderId, now = Date.now()) {
    state = state && typeof state === 'object' ? state : {};
    const { pending, reactions } = prune(state, now);
    if (!validEvent(event, senderId)) return { ...state, reactions, pending };
    const messages = new Set(Array.isArray(state.messageIds) ? state.messageIds : []);
    if (!messages.has(event.target)) {
      if (!pending.some((item) => item.senderId === senderId && item.event.target === event.target && item.event.ts === event.ts && item.event.emoji === event.emoji)) {
        pending.push({ event: { ...event }, senderId, receivedAt: now });
      }
      const sameSender = pending.filter((item) => item.senderId === senderId);
      while (sameSender.length > MAX_PENDING_PER_SENDER) {
        const oldest = sameSender.shift();
        pending.splice(pending.indexOf(oldest), 1);
      }
      return { ...state, reactions, pending: pending.slice(-MAX_PENDING_TOTAL) };
    }
    const bySender = { ...(reactions[event.target] || {}) };
    const previous = bySender[senderId];
    const stamp = event.ts === undefined ? now : event.ts;
    if (!previous || stamp > previous.ts) {
      bySender[senderId] = { emoji: event.emoji, ts: stamp, updatedAt: now };
    }
    reactions[event.target] = bySender;
    return { ...state, reactions, pending };
  }

  function addMessage(state, id, allowedSenders, now = Date.now()) {
    if (typeof allowedSenders === 'number') { now = allowedSenders; allowedSenders = null; }
    const next = { ...(state || {}), messageIds: [...new Set([...(state?.messageIds || []), id])] };
    const { pending } = prune(next, now);
    let result = { ...next, pending };
    const matching = pending.filter((item) => item.event.target === id);
    for (const item of matching) {
      if (!allowedSenders || allowedSenders.has(item.senderId)) result = applyReaction(result, item.event, item.senderId, now);
    }
    result.pending = result.pending.filter((item) => item.event.target !== id);
    return result;
  }

  return { ALLOWED_EMOJIS, TTL_MS, MAX_PENDING_PER_SENDER, MAX_PENDING_TOTAL, applyReaction, addMessage, validEvent, resolveChat, targetMatchesChat };
}));
