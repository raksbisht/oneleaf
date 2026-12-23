'use strict';
// Keeps replies within a size in bytes. Documents are left out whole, never cut.

const MIN_BYTES = 2000; // room for the reply around the documents, and for saying what was left out
const AROUND = 1000;

const jsonSize = (v) => Buffer.byteLength(JSON.stringify(v));

// What a reply may still hold. measure: the bytes a value takes in the reply as it is sent.
function budget(max, measure = jsonSize) {
  if (max === undefined) return { room: Infinity, size: () => 0, take: () => true, reserve() {}, share: () => budget() };
  return part(max, max - AROUND, (v) => measure(v) + 1, () => {}); // 1: the comma
}

function part(max, room, size, spend) {
  let left = room;
  const self = {
    max, room, size,
    reserve(n) { left -= n; spend(n); },
    take(v, n = size(v)) {
      if (n > left) return false;
      self.reserve(n);
      return true;
    },
    // An equal part for one of n things that are still to come.
    share: (n) => part(max, Math.max(0, Math.floor(left / n)), size, (used) => self.reserve(used)),
  };
  return self;
}

// A document that is too large on its own: what it is, where it is and what it would take to get it.
function describe(id, value, needed, position) {
  return {
    ...(id !== undefined && jsonSize(id) <= 200 ? { _id: id } : {}),
    ...(position === undefined ? {} : { skip: position }),
    bytes: jsonSize(value), needsMaxBytes: needed + AROUND,
  };
}

// Reads items until there are enough or no more fit. more: there is at least one after them; cut: it didn't fit.
// Items that wouldn't fit in an empty reply either are passed over and listed in tooLarge.
async function collect(items, { limit = Infinity, room = budget(), convert = (v) => v, idOf = (v) => v._id, skip } = {}) {
  const out = { items: [], tooLarge: [], more: false, cut: false };
  for await (const item of items) {
    const n = out.items.length + out.tooLarge.length;
    if (n >= limit) { out.more = true; break; }
    const value = convert(item);
    const size = room.size(value);
    const large = size > room.room && describe(idOf(value), value, size, skip === undefined ? undefined : skip + n);
    if (!(large ? room.take(large) : room.take(value, size))) { out.more = out.cut = true; break; }
    (large ? out.tooLarge : out.items).push(large || value);
  }
  return out;
}

// The fields that tell a reply is incomplete because of its size. Empty when it isn't.
function cutFields({ cut, tooLarge = [] }, room, next = '') {
  if (!cut && !tooLarge.length) return {};
  const reasons = [];
  if (cut) reasons.push(`Stopped at the size limit of ${room.max} bytes.${next && ` ${next}`}`);
  if (tooLarge.length) reasons.push(`Documents larger than the limit were left out, see tooLarge. To read parts of one, use find with a filter on its _id and a projection.`);
  return { truncated: true, reason: reasons.join(' '), ...(tooLarge.length ? { tooLarge } : {}) };
}

// For a reply that is one document.
function checkFits(doc, room) {
  const size = room.size(doc);
  if (size <= room.room) return doc;
  const { _id, bytes, needsMaxBytes } = describe(doc._id, doc, size);
  throw new Error(`The document${_id === undefined ? '' : ` with _id ${JSON.stringify(_id)}`} is ${bytes} bytes, over the size limit of ${room.max} bytes. To read parts of it, use find with a filter on its _id and a projection. For all of it, set the limit to ${needsMaxBytes} bytes or more.`);
}

module.exports = { MIN_BYTES, budget, collect, cutFields, checkFits, jsonSize };
