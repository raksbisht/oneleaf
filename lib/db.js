'use strict';
// Core MongoDB operations shared by the web UI, the CLI and the MCP server.
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { MongoClient, BSON } = require('mongodb');
const { budget, collect, cutFields } = require('./limit');
const { EJSON, Long, Double, Int32, Code, DBRef } = BSON;

const clients = new Map(); // uri -> client
const connecting = new Map(); // uri -> promise of the client that is being connected

async function connect(uri) {
  if (!uri || typeof uri !== 'string') throw userError('A MongoDB connection string is required.');
  if (!/^mongodb(\+srv)?:\/\//.test(uri)) throw userError('Connection strings start with mongodb:// or mongodb+srv://');
  if (clients.has(uri)) return clients.get(uri);
  if (!connecting.has(uri)) {
    const opening = open(uri).then((client) => {
      if (connecting.get(uri) !== opening) { // disconnect() or closeAll() was called in the meantime
        client.close().catch(() => {});
        throw userError('The connection was closed before it was ready.');
      }
      clients.set(uri, client);
      return client;
    }).finally(() => { if (connecting.get(uri) === opening) connecting.delete(uri); });
    connecting.set(uri, opening);
  }
  return connecting.get(uri);
}

async function open(uri) {
  // bsonRegExp: stored patterns can use syntax and options JavaScript doesn't have, like (?i) or s.
  // fieldsAsRaw: the driver's default, {}, inherits names like "constructor", and it would leave lists in such fields undecoded.
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, appName: 'oneleaf', bsonRegExp: true, fieldsAsRaw: Object.create(null) });
  await client.connect();
  return client;
}

// Closes the client of one URI. Connecting again makes a new one.
// One that is still connecting is closed when it's done, without waiting for it.
async function disconnect(uri) {
  connecting.delete(uri);
  const client = clients.get(uri);
  clients.delete(uri);
  if (client) await client.close().catch(() => {});
}

async function closeAll() {
  connecting.clear();
  await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})));
  clients.clear();
}

function userError(message) {
  const e = new Error(message);
  e.userError = true;
  return e;
}

// JSON.parse, except that whole numbers a JS number can't hold exactly (beyond 2^53)
// become {"$numberLong": "...", "$bare": true} instead of being rounded.
function parseJson(text) {
  text = String(text);
  if (!/\d{16}/.test(text)) return JSON.parse(text);
  let out = '', last = 0, i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      i++;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const from = i++;
      while (i < text.length && /[\d.eE+-]/.test(text[i])) i++;
      const n = text.slice(from, i);
      if (/^-?[1-9]\d{15,18}$/.test(n) && !Number.isSafeInteger(Number(n)) && BigInt.asIntN(64, BigInt(n)) === BigInt(n)) {
        out += `${text.slice(last, from)}{"$numberLong":"${n}","$bare":true}`;
        last = i;
      }
    } else i++;
  }
  return JSON.parse(out + text.slice(last));
}

// Longs that were written as plain digits, so keepNumberTypes may still change their type.
const bareLongs = new WeakSet();

const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\\': '\\', '/': '/', "'": "'", '"': '"' };

// Decode JavaScript string escapes. Anything else, like the \d of an unescaped pattern, keeps its backslash.
function unescapeString(s) {
  return s.replace(/\\(?:u([\da-fA-F]{4})|x([\da-fA-F]{2})|(.))/g, (all, u, x, ch) => (
    ch === undefined ? String.fromCharCode(parseInt(u || x, 16)) : ESCAPES[ch] ?? all));
}

// Parse a query typed by a person: strict JSON or Extended JSON, plus a few
// shell-style conveniences: unquoted keys, single quotes, ObjectId(), ISODate().
function parseQuery(input, what = 'query') {
  if (input == null || input === '') return {};
  if (typeof input === 'object') return fromPlain(input);
  let s = String(input).trim();
  if (!s) return {};
  try {
    return fromPlain(parseJson(s));
  } catch (e) {
    if (e.userError) throw e;
    /* otherwise try the lenient form */
  }
  try {
    // Set string literals aside as \u0001<n>\u0001 so the rewrites below only
    // touch the syntax around them, never the text inside them.
    const strings = [];
    s = s
      .replace(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g, (_, double, single) => {
        strings.push(JSON.stringify(unescapeString(double ?? single)));
        return `\u0001${strings.length - 1}\u0001`;
      })
      .replace(/ObjectId\(\s*(\u0001\d+\u0001)\s*\)/g, '{"$oid":$1}')
      .replace(/ISODate\(\s*(\u0001\d+\u0001)\s*\)/g, '{"$date":$1}')
      .replace(/new Date\(\s*\u0001(\d+)\u0001\s*\)/g, (_, n) => `{"$date":{"$numberLong":"${checkDate(jsDateMs(JSON.parse(strings[n])))}"}}`)
      .replace(/([{,]\s*)([A-Za-z_$][\w$.]*)\s*:/g, '$1"$2":')
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/\u0001(\d+)\u0001/g, (_, n) => strings[n]);
    return fromPlain(parseJson(s));
  } catch (e) {
    if (e.userError) throw e;
    throw userError(`That ${what} isn't valid JSON. Try something like {"status": "active"}.`);
  }
}

// Filters, sorts and projections must be objects: JSON like 5, null or [] is not.
function parseObject(input, what) {
  const v = parseQuery(input, what);
  if (!isPlainObject(v)) throw userError(`A ${what} must be a JSON object, like {"status": "active"}.`);
  return v;
}

// The time of a date like 2025-01-31 or 2025-01-31T10:00:00+01:00, or NaN. Date.parse alone turns
// 30 February into 2 March and "item 5" into a date. Without a zone it's UTC, as in the shell's ISODate.
function dateMs(s) {
  const m = /^([+-]\d{6}|\d{4})-(\d\d-\d\d)(?:[T ](\d\d:\d\d)(?::(\d\d(?:\.\d+)?))?(?:Z|([+-])(\d\d):?(\d\d)?)?)?$/.exec(s);
  if (!m) return NaN;
  const [, year, day, time = '00:00', seconds = '00', sign, hours = 0, minutes = 0] = m;
  const ms = Date.parse(`${year}-${day}T${time}:${seconds}Z`);
  if (Number.isNaN(ms) || !new Date(ms).toISOString().includes(`-${day}T${time}:`) || hours > 23 || minutes > 59) return NaN;
  return ms - `${sign || '+'}1` * (hours * 60 + +minutes) * 60000;
}

// The same for new Date("..."), which reads a time without a zone as local time. It also takes
// dates that can only mean one day, like Jan 5, 2025 or 2025/01/05, but not 01/05/2025.
function jsDateMs(s) {
  const ms = dateMs(s);
  if (!Number.isNaN(ms)) return /:\d\d(\.\d+)?$/.test(s) && !/[+-]\d\d:\d\d$/.test(s) ? Date.parse(s) : ms;
  const m = /^(?:[a-z]{3,9},? )?(?:(\d{4})\/(\d\d?)\/(\d\d?)|([a-z]{3,9}) (\d\d?),? (\d{4})|(\d\d?) ([a-z]{3,9}),? (\d{4}))(?=$|,? \d\d?:\d\d)/i.exec(s);
  if (!m) return NaN;
  const name = (m[4] || m[8] || '').slice(0, 3).toLowerCase();
  const month = m[2] || 'jan feb mar apr may jun jul aug sep oct nov dec'.indexOf(name) / 4 + 1;
  const day = `${m[1] || m[6] || m[9]}-${String(month).padStart(2, '0')}-${(m[3] || m[5] || m[7]).padStart(2, '0')}`;
  return Number.isNaN(dateMs(day)) ? NaN : Date.parse(s);
}

function checkDate(ms) {
  // MongoDB would store an unreadable date as 1970-01-01.
  if (Number.isNaN(ms)) throw userError('That has a date MongoDB can\'t read, or a day that doesn\'t exist. Use a form like 2025-01-31 or 2025-01-31T10:00:00Z.');
  return ms;
}

// Relaxed Extended JSON turns every 64-bit integer into a JS number, which
// silently rounds those beyond 2^53. Keep them exact as {"$numberLong": "..."}.
function toPlain(value) {
  return EJSON.serialize(keepBigLongs(value), { relaxed: true });
}

const isPlainObject = (v) => {
  if (!v || typeof v !== 'object') return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

function keepBigLongs(v) {
  if (Array.isArray(v)) return v.map(keepBigLongs);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keepBigLongs(x)]));
  switch (v && v._bsontype) {
    case 'Long': return Number.isSafeInteger(v.toNumber()) ? v : { $numberLong: v.toString() };
    case 'DBRef': return new DBRef(v.collection, keepBigLongs(v.oid), v.db, keepBigLongs(v.fields));
    case 'Code': return new Code(v.code, keepBigLongs(v.scope));
    default: return v;
  }
}

// For JSON exports: also keep the type of numbers that plain digits would bring back as
// another one, so every Long and whole Double. Needs values read with promoteValues: false.
function toTyped(value) {
  return EJSON.serialize(keepTypes(value), { relaxed: true });
}

function keepTypes(v) {
  if (Array.isArray(v)) return v.map(keepTypes);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keepTypes(x)]));
  switch (v && v._bsontype) {
    case 'Long': return { $numberLong: v.toString() };
    case 'Double': return Number.isInteger(v.value) ? v.toExtendedJSON() : v;
    case 'BSONSymbol': return v.value; // a plain string, as when values are promoted
    case 'Code': return new Code(v.code, keepTypes(v.scope));
    default: return v;
  }
}

// A document as the server sent it (raw: true) to values. The driver would make each {$ref, $id} a DBRef,
// which splits a collection like "fs.files" in two, loses the $db next to it and changes the field order.
// So $ref gets another name while the driver reads it, and such a reference stays a plain object.
const REF = '$ref', HIDDEN_REF = '\x01ref';

function decode(raw, options) {
  const refs = Buffer.from(raw.buffer, raw.byteOffset, raw.length).includes(`\x02${REF}\0`);
  if (refs) hideRefs(raw = Buffer.from(raw), 0);
  const doc = BSON.deserialize(raw, { bsonRegExp: true, ...options });
  return refs ? showRefs(doc) : doc;
}

// The size of a BSON value by its type: fixed, or this much more than the length it starts with.
const FIXED_SIZE = { 1: 8, 6: 0, 7: 12, 8: 1, 9: 8, 10: 0, 16: 4, 17: 8, 18: 8, 19: 16, 127: 0, 255: 0 };
const EXTRA_SIZE = { 2: 4, 3: 0, 4: 0, 5: 5, 12: 16, 13: 4, 14: 4, 15: 0 };

// Only real field names: the same bytes can also be part of a text or of binary data.
function hideRefs(b, start) {
  for (let at = start + 4; b[at];) {
    const type = b[at], name = at + 1;
    at = b.indexOf(0, name) + 1;
    if (type === 2 && b.toString('latin1', name, at - 1) === REF) b.write(HIDDEN_REF, name, 'latin1');
    if (type === 3 || type === 4) hideRefs(b, at); // a document or a list
    else if (type === 15) hideRefs(b, at + 8 + b.readInt32LE(at + 4)); // the scope of code
    if (type === 11) at = b.indexOf(0, b.indexOf(0, at) + 1) + 1; // a regular expression: two texts
    else at += FIXED_SIZE[type] ?? b.readInt32LE(at) + EXTRA_SIZE[type];
  }
}

function showRefs(v) {
  if (Array.isArray(v)) return v.map(showRefs);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k === HIDDEN_REF ? REF : k, showRefs(x)]));
  return v && v._bsontype === 'Code' ? new Code(v.code, showRefs(v.scope)) : v;
}

// The reverse of toPlain: Extended JSON to BSON values. Explicit $numberLong,
// $numberDouble and $numberInt keep their type.
function fromPlain(value) {
  value = prepare(value);
  return showRefs(restoreNumbers(value, EJSON.deserialize({ v: value }, { relaxed: true }).v));
}

// Typed integers and their size in bits. EJSON would wrap one that doesn't fit, or store "abc" as 0.
const INT_BITS = { $numberInt: 32, $numberLong: 64 };

function checkInt(type, v) {
  const s = String(v && v.$bare ? v.$numberLong : v);
  if (!/^[+-]?\d+$/.test(s) || BigInt.asIntN(INT_BITS[type], BigInt(s)) !== BigInt(s)) {
    throw userError(`${type} needs a whole number that fits in ${INT_BITS[type]} bits, not ${JSON.stringify(s)}.`);
  }
  return String(BigInt(s));
}

// EJSON would store "abc" as NaN and "1,5" as 1.
function checkDouble(v) {
  const s = String(v && v.$bare ? v.$numberLong : v);
  const decimal = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) && Number.isFinite(Number(s));
  if (typeof v === 'boolean' || Array.isArray(v) || !(decimal || /^(NaN|-?Infinity)$/.test(s))) {
    throw userError(`$numberDouble needs a number like "1.5" or "1e10", "NaN", "Infinity" or "-Infinity", not ${JSON.stringify(v)}.`);
  }
  return s;
}

// Extended JSON types, and the fields that can be next to them. EJSON would drop any other.
const TYPES = {
  $oid: [], $binary: ['$type'], $uuid: [], $symbol: [], $numberInt: [], $numberDecimal: [], $numberDouble: [], $numberLong: ['$bare'], $minKey: [], $maxKey: [],
  $regularExpression: [], $timestamp: [], $date: [], $code: ['$scope'], $undefined: [], $dbPointer: [],
};

function checkTypeAlone(o) {
  const type = Object.keys(o).find((k) => Object.hasOwn(TYPES, k) && o[k] != null);
  const other = type && Object.keys(o).find((k) => k !== type && !TYPES[type].includes(k));
  if (other !== undefined) throw userError(`"${type}" makes a value of its own, so "${other}" can't be next to it and would be lost.`);
}

// Check and rewrite Extended JSON that EJSON.deserialize would silently change.
// EJSON turns any object with a $regex string into a bare pattern and drops the
// operators next to it, like $ne. With the pattern already typed it keeps them.
// $elemMatch needs an operator, so a $regex on its own stays one there too.
// References are hidden from it as in decode, except in the old $dbPointer type.
function prepare(v, parent) {
  if (Array.isArray(v)) return v.map((x) => prepare(x));
  if (!isPlainObject(v)) return v;
  checkTypeAlone(v);
  const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k === REF && parent !== '$dbPointer' ? HIDDEN_REF : k, prepare(x, k)]));
  if (o.$date != null) {
    if (typeof o.$date === 'string') o.$date = { $numberLong: String(checkDate(dateMs(o.$date))) };
    else if (typeof o.$date !== 'number' && !['$numberLong', '$numberInt', '$numberDouble'].some((k) => k in Object(o.$date))) checkDate(NaN);
  }
  for (const type of Object.keys(INT_BITS)) if (o[type] != null) o[type] = checkInt(type, o[type]);
  if (o.$numberDouble != null) o.$numberDouble = checkDouble(o.$numberDouble);
  if (typeof o.$regex === 'string' && (parent === '$elemMatch' || Object.keys(o).some((k) => k !== '$regex' && k !== '$options'))) {
    o.$regex = { $regularExpression: { pattern: o.$regex, options: o.$options } };
    delete o.$options;
  }
  return o;
}

function restoreNumbers(raw, out) {
  if (out instanceof Date) checkDate(out.getTime());
  if (Array.isArray(raw) && Array.isArray(out)) return out.map((x, i) => restoreNumbers(raw[i], x));
  if (!isPlainObject(raw)) return out;
  if (typeof out === 'number') {
    if (typeof raw.$numberLong === 'string') {
      const long = Long.fromString(raw.$numberLong);
      if (raw.$bare) bareLongs.add(long);
      return long;
    }
    if (raw.$numberDouble !== undefined) return new Double(out);
    if (raw.$numberInt !== undefined) return new Int32(out);
  }
  if (out && out._bsontype === 'Code') restoreNumbers(raw.$scope, out.scope);
  if (isPlainObject(out)) {
    for (const k of Object.keys(out)) {
      const v = restoreNumbers(raw[k], out[k]);
      if (v !== out[k]) out[k] = v;
    }
  }
  return out;
}

async function listDatabases(client) {
  try {
    const res = await client.db('admin').admin().listDatabases({ nameOnly: false });
    return res.databases
      .map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk, empty: d.empty }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    // Users without listDatabases rights can still use the database in their URI.
    const name = client.options.dbName;
    if (name && name !== 'test') return [{ name }];
    throw e;
  }
}

async function listCollections(client, db) {
  const cols = await client.db(db).listCollections({}, { nameOnly: true }).toArray();
  return cols
    .filter((c) => !c.name.startsWith('system.'))
    .map((c) => ({ name: c.name, type: c.type }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function clampLimit(n, def = 20, max = 500) {
  n = parseInt(n, 10);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(n, max);
}

// opts.budget (here and below): how large the reply may get, see limit.js.
async function find(client, db, coll, opts = {}) {
  const filter = parseObject(opts.filter, 'filter');
  const sort = parseObject(opts.sort, 'sort');
  const projection = parseObject(opts.projection, 'projection');
  const limit = clampLimit(opts.limit);
  const skip = Math.max(0, parseInt(opts.skip, 10) || 0);
  const c = client.db(db).collection(coll);
  const room = opts.budget || budget();
  // One more than asked for, to know whether there are more.
  const cursor = c.find(filter, { projection, sort, skip, limit: limit + 1, maxTimeMS: 15000, raw: true });
  const [found, total] = await Promise.all([
    collect(cursor, { limit, room, skip, convert: (d) => toPlain(decode(d)) }),
    Object.keys(filter).length
      ? countMatching(client, db, coll, filter)
      : c.estimatedDocumentCount(),
  ]);
  const nextSkip = skip + found.items.length + found.tooLarge.length;
  return {
    total, skip, limit, documents: found.items, hasMore: found.more, ...(found.more ? { nextSkip } : {}),
    ...cutFields(found, room, `Continue with skip ${nextSkip}, or get fewer fields with a projection.`),
  };
}

async function countMatching(client, db, coll, filter) {
  try {
    return await client.db(db).collection(coll).countDocuments(filter, { maxTimeMS: 15000 });
  } catch (e) {
    // countDocuments runs an aggregation, which refuses $near and $where. The count command takes them.
    if (!/not allowed in this context/.test(e.message)) throw e;
    return (await client.db(db).command({ count: coll, query: filter, maxTimeMS: 15000 })).n;
  }
}

async function count(client, db, coll, filter) {
  const f = parseObject(filter, 'filter');
  const c = client.db(db).collection(coll);
  return Object.keys(f).length ? countMatching(client, db, coll, f) : c.estimatedDocumentCount();
}

// A collection's indexes, or null for a view: views have none of their own.
async function indexesOf(c) {
  try {
    return await c.indexes();
  } catch (e) {
    if (e.code === 166) return null; // CommandNotSupportedOnView
    throw e;
  }
}

// Adds up a number over all shards; undefined when none of them reports it.
function total(list, key) {
  const values = list.map((x) => x[key]).filter((v) => v !== undefined);
  return values.length ? values.reduce((a, b) => Number(a) + Number(b)) : undefined;
}

async function stats(client, db, coll) {
  const c = client.db(db).collection(coll);
  const out = { collection: coll, database: db };
  try {
    // One document per shard; a single one without sharding.
    const shards = (await c.aggregate([{ $collStats: { storageStats: {} } }]).toArray()).map((s) => s.storageStats || {});
    if (!shards.length) throw new Error('No statistics.');
    // Time-series collections don't report a count.
    const count = total(shards, 'count') ?? await c.estimatedDocumentCount(), size = total(shards, 'size');
    Object.assign(out, {
      count,
      size,
      // Rounded down and left out when empty, as MongoDB does.
      avgObjSize: shards.length === 1 && shards[0].avgObjSize !== undefined ? shards[0].avgObjSize : count ? Math.floor(size / count) : undefined,
      storageSize: total(shards, 'storageSize'),
      totalIndexSize: total(shards, 'totalIndexSize'),
    });
  } catch (_) {
    out.count = await c.estimatedDocumentCount();
  }
  const idx = await indexesOf(c);
  if (!idx) out.view = true;
  out.indexes = (idx || []).map((i) => ({ name: i.name, key: i.key, unique: !!i.unique }));
  return toPlain(out);
}

function idFilter(id) {
  // id arrives as Extended JSON (e.g. {"$oid": "..."}), a plain value, or a string.
  let value;
  try { value = typeof id === 'string' ? safeParseId(id) : fromPlain(id); } catch (e) {
    // The driver's own errors, for {"$oid": "abc"} and the like, are about the input too.
    throw e.userError ? e : userError(`This _id is not valid: ${e.message}`);
  }
  // $eq, so an id like {"$gt": ""} is compared as a value and can't match some other document.
  return { _id: { $eq: value } };
}

function safeParseId(s) {
  try { return fromPlain(parseJson(s)); } catch (_) { return s; }
}

async function getDocument(client, db, coll, id) {
  const doc = await client.db(db).collection(coll).findOne(idFilter(id), { raw: true });
  return doc ? toPlain(decode(doc)) : null;
}

function parseDocument(input) {
  // Blank text is a mistake (an empty file or pipe), not {}: replacing with it would wipe the document.
  if (input == null || (typeof input === 'string' && !input.trim())) throw userError('The document is empty. For one without fields, use {}.');
  const doc = parseQuery(input, 'document');
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw userError('A document must be a JSON object.');
  return doc;
}

// opts.like: the _id of the document this one was copied from, to take its number types.
async function insertDocument(client, db, coll, input, opts = {}) {
  const doc = parseDocument(input);
  const c = client.db(db).collection(coll);
  if (opts.like !== undefined) keepNumberTypes(doc, await findStored(c, idFilter(opts.like)));
  const res = await c.insertOne(doc);
  return toPlain({ insertedId: res.insertedId });
}

// The document with its number types, for keepNumberTypes.
async function findStored(c, filter) {
  const raw = await c.findOne(filter, { raw: true });
  return raw && decode(raw, { promoteValues: false });
}

// JSON can't tell 1.0 from 1, or a 64-bit 5 from a 32-bit one. When a document is
// saved, plain numbers take the type the same field has in the stored document.
function keepNumberTypes(next, stored) {
  if (bareLongs.has(next)) return stored && stored._bsontype === 'Double' ? new Double(next.toNumber()) : next;
  if (typeof next === 'number' && stored) {
    if (stored._bsontype === 'Double') return new Double(next);
    if (stored._bsontype === 'Long' && Number.isSafeInteger(next)) return Long.fromNumber(next);
    return next;
  }
  if (Array.isArray(next)) return Array.isArray(stored) ? next.map((v, i) => keepNumberTypes(v, stored[i])) : next;
  if (isPlainObject(next) && isPlainObject(stored)) {
    for (const k of Object.keys(next)) {
      if (!Object.hasOwn(stored, k)) continue;
      const v = keepNumberTypes(next[k], stored[k]);
      if (v !== next[k]) next[k] = v;
    }
  }
  if (next && stored && next._bsontype === 'Code' && stored._bsontype === 'Code') keepNumberTypes(next.scope, stored.scope);
  return next;
}

// The one document an _id filter matches, or undefined. A sharded collection can hold the
// same _id on several shards, and MongoDB would then delete all of them, or replace any one.
async function findOnly(c, filter, options) {
  const found = await c.find(filter, options).limit(2).toArray();
  if (found.length > 1) throw userError('More than one document has this _id, which a sharded collection allows. To change just one, use a bulk update or delete with a filter that also names another field.');
  return found[0];
}

// opts.expected: the document as it was opened, as JSON text of what find or get returned.
// If it was changed since, nothing is replaced.
async function replaceDocument(client, db, coll, id, input, opts = {}) {
  const { c, filter, doc } = await prepareReplace(client, db, coll, id, input, opts);
  const res = await c.replaceOne(filter, doc);
  if (!res.matchedCount) throw userError('That document no longer exists.');
  return { matched: res.matchedCount, modified: res.modifiedCount };
}

// Everything up to the write, also for a dry run. raw is the document that is there now.
async function prepareReplace(client, db, coll, id, input, opts = {}) {
  const doc = parseDocument(input);
  const filter = idFilter(id);
  let given = doc._id;
  delete doc._id;
  const c = client.db(db).collection(coll);
  const raw = await findOnly(c, filter, { raw: true });
  if (!raw) throw userError('That document no longer exists.');
  const stored = decode(raw, { promoteValues: false });
  // Read the way find and get do, so an unchanged document gives the same text. A change in the moment
  // between this check and the write is missed: a filter on the whole document can fail to match itself.
  if (opts.expected !== undefined && opts.expected !== JSON.stringify(toPlain(decode(raw)))) {
    throw Object.assign(userError('This document changed since you opened it, so nothing was saved. Copy your text, then open the document again to see the newer version.'), { changed: true });
  }
  if (given !== undefined) given = keepNumberTypes(given, stored._id);
  if (given !== undefined && JSON.stringify(toPlain(given)) !== JSON.stringify(toPlain(stored._id))) {
    throw userError("A document's _id can't be changed. Insert a copy with the new _id instead.");
  }
  return { c, filter, raw, stored, doc: keepNumberTypes(doc, stored) };
}

async function deleteDocument(client, db, coll, id) {
  const c = client.db(db).collection(coll), filter = idFilter(id);
  await findOnly(c, filter, { projection: { _id: 1 } });
  const res = await c.deleteOne(filter);
  return { deleted: res.deletedCount };
}

// ---------- Many documents at once ----------

// Options that lift a safety check have to be given as exactly true, not inherited.
const isOn = (opts, name) => Object.hasOwn(opts, name) && opts[name] === true;

// The filter of a bulk change. One that matches everything has to be meant: opts.all.
function bulkFilter(input, all) {
  const filter = parseObject(input, 'filter');
  if (matchesAll(filter) && all !== true) {
    throw userError(!Object.keys(filter).length ? 'The filter is empty, so this would change every document in the collection. Confirm that you mean all of them.'
      : 'This filter has no condition, so it would change every document in the collection. If you mean all of them, use an empty filter and confirm it.');
  }
  return filter;
}

// Filters without any condition, like {} or {$and: [{}]}. One can still match everything in other ways.
function matchesAll(filter) {
  return isPlainObject(filter) && Object.entries(filter).every(([k, v]) => k === '$comment' || (k === '$expr' && v === true)
    || (Array.isArray(v) && ((k === '$and' && v.every(matchesAll)) || (k === '$or' && v.some(matchesAll)))));
}

function parseUpdate(input) {
  const update = parseQuery(input, 'update');
  const ok = Array.isArray(update) ? update.length && update.every(isPlainObject)
    : isPlainObject(update) && Object.keys(update).length && Object.keys(update).every((k) => k.startsWith('$'));
  if (!ok) throw userError('An update needs an operator, like { "$set": { "status": "paid" } } or { "$unset": { "old": "" } }.');
  return update;
}

async function updateMany(client, db, coll, filterInput, updateInput, opts = {}) {
  const filter = bulkFilter(filterInput, isOn(opts, 'all'));
  const update = parseUpdate(updateInput);
  try {
    const res = await client.db(db).collection(coll).updateMany(filter, update);
    return { matched: res.matchedCount, modified: res.modifiedCount };
  } catch (e) {
    // MongoDB stops at the first document it can't update and keeps the changes made until then.
    // 9 (FailedToParse) and 13 (Unauthorized) come before any document is touched.
    if (e.name === 'MongoServerError' && e.code !== 9 && e.code !== 13) e.message += ' (Documents updated before this one stay changed.)';
    throw e;
  }
}

async function deleteMany(client, db, coll, filterInput, opts = {}) {
  const res = await client.db(db).collection(coll).deleteMany(bulkFilter(filterInput, isOn(opts, 'all')));
  return { deleted: res.deletedCount };
}

async function serverInfo(client) {
  try {
    const info = await client.db('admin').command({ buildInfo: 1 });
    return { version: info.version };
  } catch (_) {
    return {};
  }
}


// ---------- Aggregation ----------

// It waits for changes forever, and maxTimeMS doesn't stop it. Everything else ends.
function refuseEndless(stage) {
  if ('$changeStream' in stage) throw userError('$changeStream waits for new changes and never ends, so OneLeaf can\'t run it.');
}

function parsePipeline(input) {
  const p = parseQuery(input, 'pipeline');
  const stages = Array.isArray(p) ? p : [p];
  if (!stages.length || stages.some((st) => !st || typeof st !== 'object' || Array.isArray(st) || Object.keys(st).length !== 1)) {
    throw userError('A pipeline is a list of stages, like [{ "$match": { ... } }, { "$group": { ... } }].');
  }
  stages.forEach(refuseEndless);
  return stages;
}

function pipelineWrites(stages) {
  return stages.some((st) => '$out' in st || '$merge' in st);
}

async function aggregate(client, db, coll, pipelineInput, opts = {}) {
  const stages = parsePipeline(pipelineInput);
  if (pipelineWrites(stages) && !isOn(opts, 'allowWrites')) throw userError('This pipeline writes data ($out or $merge). Allow writes to run it.');
  const limit = clampLimit(opts.limit, 50, 1000);
  const started = Date.now();
  const cursor = client.db(db).collection(coll).aggregate(stages, { maxTimeMS: 60000, allowDiskUse: true, raw: true });
  const room = opts.budget || budget();
  const found = await collect(cursor, { limit, room, skip: 0, convert: (d) => toPlain(decode(d)) });
  await cursor.close();
  return {
    documents: found.items, count: found.items.length, truncated: found.more, limit, ms: Date.now() - started,
    ...(found.more ? { reason: `There are more than ${limit} documents.` } : {}),
    ...cutFields(found, room, 'For the rest, add a $sort on a unique field and a $skip to the pipeline, or a $project for fewer fields.'),
  };
}

const PREVIEW_COUNT = 10000; // documents counted after each stage, at most

// Runs the pipeline up to each stage in turn and shows what comes out of it.
// Never writes: it stops before $out and $merge. It also stops at a stage that fails.
async function previewPipeline(client, db, coll, pipelineInput, opts = {}) {
  return previewParsed(client, db, coll, parsePipeline(pipelineInput), opts);
}

// The same for stages that come one by one as text, like {"$match": {...}}. One that
// can't be read gets an error, and the stages before it are still previewed.
async function previewStages(client, db, coll, texts, opts = {}) {
  if (!Array.isArray(texts) || !texts.length || texts.some((t) => typeof t !== 'string')) throw userError('Add a stage first.');
  const pipeline = [];
  let error = null;
  for (const text of texts) {
    try {
      const stage = parseObject(text, 'stage');
      if (Object.keys(stage).length !== 1) throw userError('A stage has one operator, like { "$match": { ... } }.');
      refuseEndless(stage);
      pipeline.push(stage);
    } catch (e) {
      if (!e.userError) throw e;
      error = e.message;
      break;
    }
  }
  const { stages } = await previewParsed(client, db, coll, pipeline, opts);
  const last = stages[stages.length - 1];
  if (error && !(last && (last.error || last.writes))) stages.push({ error });
  return { stages, ...(stages.length < texts.length ? { notRun: texts.length - stages.length } : {}) };
}

async function previewParsed(client, db, coll, pipeline, opts) {
  const limit = clampLimit(opts.limit, 5, 20);
  const run = async (stages) => (await client.db(db).collection(coll).aggregate(stages, { maxTimeMS: 15000, allowDiskUse: true, raw: true }).toArray()).map((d) => decode(d));
  const room = opts.budget || budget();
  room.reserve(pipeline.length * room.size({ stage: '$replaceRoot', count: PREVIEW_COUNT, countMore: true, documents: [], truncated: true }));
  const cut = { cut: false };
  const stages = [];
  for (let i = 0; i < pipeline.length; i++) {
    const out = { stage: Object.keys(pipeline[i])[0], definition: toPlain(pipeline[i]) };
    stages.push(out);
    const part = room.share(pipeline.length - i); // so the first stages don't leave the last ones without documents
    if (!part.take(out.definition)) { delete out.definition; cut.cut = out.truncated = true; }
    if (pipelineWrites([pipeline[i]])) { out.writes = true; break; }
    const upTo = pipeline.slice(0, i + 1);
    try {
      const [documents, [counted]] = await Promise.all([
        run([...upTo, { $limit: limit }]),
        run([...upTo, { $limit: PREVIEW_COUNT + 1 }, { $count: 'n' }]),
      ]);
      const n = counted ? counted.n : 0;
      out.count = Math.min(n, PREVIEW_COUNT);
      if (n > PREVIEW_COUNT) out.countMore = true; // there are more than were counted
      const shown = await collect(documents, { room: part, convert: toPlain });
      out.documents = shown.items;
      if (shown.cut || shown.tooLarge.length) out.truncated = cut.cut = true;
      // Only the size: a larger limit is shared by all stages, so there's no telling what this one would need.
      if (shown.tooLarge.length) out.tooLarge = shown.tooLarge.map(({ needsMaxBytes, ...d }) => d);
    } catch (e) {
      if (!e || e.name !== 'MongoServerError') throw e; // e.g. the connection was lost
      out.error = e.message;
      break;
    }
  }
  return {
    stages, ...(stages.length < pipeline.length ? { notRun: pipeline.length - stages.length } : {}),
    ...cutFields(cut, room, 'The stages with truncated: true show fewer documents than asked for. Add a $project for fewer fields.'),
  };
}

// ---------- Schema ----------

const MAX_FIELDS = 1000; // documents that use data as field names could have any number
const MAX_VALUES = 300; // different values remembered for each field
const BSON_TYPES = { Double: 'double', Int32: 'int', Long: 'long', Decimal128: 'decimal', ObjectId: 'objectId', Binary: 'binData',
  Timestamp: 'timestamp', BSONRegExp: 'regex', BSONSymbol: 'symbol', MinKey: 'minKey', MaxKey: 'maxKey', DBRef: 'object' };
const NUMBERS = new Set(['int', 'long', 'double', 'decimal']);
const COUNTED = new Set([...NUMBERS, 'string', 'bool', 'date', 'objectId']);

// The names MongoDB's own $type operator uses.
function typeName(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v !== 'object') return typeof v;
  if (Array.isArray(v)) return 'array';
  if (v instanceof Date) return 'date';
  if (v._bsontype === 'Code') return v.scope ? 'javascriptWithScope' : 'javascript';
  return (typeof v._bsontype === 'string' && BSON_TYPES[v._bsontype]) || 'object';
}

const percent = (n, of) => (n === of ? 100 : Math.min(99.9, Math.round((n / of) * 1000) / 10));

// Looks at a random sample of documents and describes the fields found in them.
// Nested fields are "a.b"; "a[]" stands for the items of the array a.
async function analyzeSchema(client, db, coll, opts = {}) {
  const filter = parseObject(opts.filter, 'filter');
  const size = clampLimit(opts.sample, 1000, 10000);
  const root = { children: new Map() };
  let sampled = 0, fieldCount = 0, truncated = false;

  const visit = (parent, key, path, v) => {
    let f = parent.children.get(key);
    if (!f) {
      if (fieldCount >= MAX_FIELDS) { truncated = true; return; }
      fieldCount++;
      f = { path, documents: 0, lastDoc: 0, seen: 0, types: new Map(), values: new Map(), more: false, children: new Map() };
      parent.children.set(key, f);
    }
    if (f.lastDoc !== sampled) { f.lastDoc = sampled; f.documents++; }
    f.seen++;
    const type = typeName(v);
    f.types.set(type, (f.types.get(type) || 0) + 1);
    if (type === 'array') {
      f.length = f.length ? { min: Math.min(f.length.min, v.length), max: Math.max(f.length.max, v.length) } : { min: v.length, max: v.length };
      for (const item of v) visit(f, '[]', `${path}[]`, item);
    } else if (type === 'object' && isPlainObject(v)) {
      for (const k of Object.keys(v)) visit(f, k, `${path}.${k}`, v[k]);
    } else if (COUNTED.has(type)) {
      const n = NUMBERS.has(type) ? Number(v.toString()) : type === 'date' ? v.getTime() : NaN;
      if (!Number.isNaN(n)) {
        const range = type === 'date' ? 'dates' : 'numbers';
        const r = f[range] || (f[range] = { min: n, max: n, minValue: v, maxValue: v });
        if (n < r.min) { r.min = n; r.minValue = v; }
        if (n > r.max) { r.max = n; r.maxValue = v; }
      }
      // Numbers that are equal count as one value, whatever their type: 5 and 5.0.
      const text = type === 'date' ? String(n) : String(v);
      const id = `${NUMBERS.has(type) ? 'number' : type}:${text.length > 200 ? `${text.slice(0, 200)}:${text.length}` : text}`;
      const hit = f.values.get(id);
      if (hit) hit.count++;
      else if (f.values.size < MAX_VALUES) f.values.set(id, { value: type === 'string' && text.length > 100 ? `${text.slice(0, 100)}…` : v, count: 1 });
      else f.more = true;
    }
  };

  const stages = [...(Object.keys(filter).length ? [{ $match: filter }] : []), { $sample: { size } }];
  const cursor = client.db(db).collection(coll).aggregate(stages, { maxTimeMS: 60000, allowDiskUse: true, promoteValues: false });
  for await (const doc of cursor) {
    sampled++;
    for (const k of Object.keys(doc)) visit(root, k, k, doc[k]);
  }

  const fields = [];
  const list = (node) => {
    for (const f of node.children.values()) {
      const out = {
        path: f.path, documents: f.documents, percent: percent(f.documents, sampled),
        types: [...f.types].sort((a, b) => b[1] - a[1]).map(([type, n]) => ({ type, count: n, percent: percent(n, f.seen) })),
      };
      if (f.length) out.length = f.length;
      for (const range of ['numbers', 'dates']) if (f[range]) out[range] = { min: f[range].minValue, max: f[range].maxValue };
      if (f.values.size) {
        out.distinct = f.values.size;
        if (f.more) out.distinctMore = true; // there are more than were counted
        out.values = [...f.values.values()].sort((a, b) => b.count - a.count).slice(0, 5);
      }
      fields.push(out);
      list(f);
    }
  };
  list(root);
  const room = opts.budget || budget();
  const shown = await collect(toPlain(fields), { room, idOf: () => undefined });
  return {
    sampled, fields: shown.items, ...(truncated ? { truncated, reason: `There are more than ${MAX_FIELDS} fields.` } : {}),
    ...cutFields({ cut: shown.cut || shown.tooLarge.length > 0 }, room, `This shows ${shown.items.length} of ${fields.length} fields.`),
  };
}

// ---------- Explain ----------

function summarizePlan(plan) {
  const stages = [];
  const walk = (n) => {
    if (!n) return;
    // MongoDB 7+ can wrap the plan in a node that has no stage of its own.
    if (n.stage) stages.push(n.stage + (n.indexName ? ` (${n.indexName})` : ''));
    if (n.inputStage) walk(n.inputStage);
    if (n.inputStages) n.inputStages.forEach(walk);
    if (n.queryPlan) walk(n.queryPlan);
  };
  walk(plan);
  return stages;
}

function findIndexes(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.indexName) out.add(node.indexName);
  for (const v of Object.values(node)) if (v && typeof v === 'object') findIndexes(v, out);
  return out;
}

async function explain(client, db, coll, opts = {}) {
  const c = client.db(db).collection(coll);
  let raw;
  if (opts.pipeline) {
    raw = await c.aggregate(parsePipeline(opts.pipeline)).explain('executionStats');
  } else {
    raw = await c.find(parseObject(opts.filter, 'filter'), { sort: parseObject(opts.sort, 'sort'), limit: opts.limit ? clampLimit(opts.limit) : undefined }).explain('executionStats');
  }
  // Sharded aggregations have one reply per shard. Each puts the find part under the first $cursor stage.
  const replies = (raw.shards ? Object.values(raw.shards) : [raw]).map((r) => (r.stages && r.stages[0] && r.stages[0].$cursor) || r);
  const planners = replies.map((r) => r.queryPlanner || {});
  const ran = replies.map((r) => r.executionStats || {});
  const times = ran.map((es) => es.executionTimeMillis).filter((v) => v !== undefined);
  // Sharded finds have the plan of each shard under a merge stage; their executionStats are totals already.
  const shardPlans = planners.flatMap((qp) => (qp.winningPlan && qp.winningPlan.shards) || []);
  const plans = shardPlans.length ? shardPlans : planners;
  const merge = shardPlans.length ? summarizePlan(planners[0].winningPlan) : [];
  const chains = plans.map((p) => summarizePlan(p.winningPlan));
  // Shards that run the same plan are listed once.
  const stages = merge.concat(...new Map(chains.map((chain) => [chain.join(), chain])).values());
  const indexes = [...new Set(plans.flatMap((p, i) => {
    const names = [...findIndexes(p.winningPlan)];
    // _id lookups (IDHACK, and EXPRESS_* on MongoDB 8) use the _id index without naming it.
    return !names.length && chains[i].some((s) => s === 'IDHACK' || s.startsWith('EXPRESS')) ? ['_id_'] : names;
  }))];
  return toPlain({
    summary: {
      usesIndex: indexes.length > 0,
      indexes,
      collectionScan: stages.some((s) => s.startsWith('COLLSCAN')),
      stages,
      nReturned: total(ran, 'nReturned'),
      docsExamined: total(ran, 'totalDocsExamined'),
      keysExamined: total(ran, 'totalKeysExamined'),
      executionTimeMillis: times.length ? Math.max(...times) : undefined,
      rejectedPlans: Math.max(0, ...plans.map((p) => (p.rejectedPlans || []).length)),
    },
    raw,
  });
}

// ---------- Indexes ----------

async function listIndexes(client, db, coll) {
  const idx = await indexesOf(client.db(db).collection(coll));
  return toPlain((idx || []).map((i) => {
    const out = { name: i.name, key: i.key };
    for (const k of ['unique', 'sparse', 'expireAfterSeconds', 'partialFilterExpression', 'hidden']) if (i[k] !== undefined) out[k] = i[k];
    return out;
  }));
}

async function createIndex(client, db, coll, keysInput, options = {}) {
  const { keys, opts } = indexSpec(keysInput, options);
  return { name: await client.db(db).collection(coll).createIndex(keys, opts) };
}

function indexSpec(keysInput, options) {
  const keys = parseQuery(keysInput, 'index keys');
  if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) {
    throw userError('Index keys look like { "email": 1 } or { "name": "text" }.');
  }
  // The driver wants plain numbers here, not {"$numberInt": "1"} objects.
  for (const [k, v] of Object.entries(keys)) if (v && ['Int32', 'Long', 'Double'].includes(v._bsontype)) keys[k] = Number(v);
  const opts = {};
  if (options.name) opts.name = String(options.name);
  if (options.unique) opts.unique = true;
  if (options.sparse) opts.sparse = true;
  if (options.expireAfterSeconds !== undefined && options.expireAfterSeconds !== '' && options.expireAfterSeconds !== null) {
    // Rounded or read as 0, documents would expire at once.
    if (!['number', 'string'].includes(typeof options.expireAfterSeconds) || !/^\d+$/.test(options.expireAfterSeconds)) throw userError('expireAfterSeconds must be a whole number of seconds, 0 or more.');
    opts.expireAfterSeconds = Number(options.expireAfterSeconds);
  }
  return { keys, opts };
}

async function dropIndex(client, db, coll, name) {
  await indexToDrop(client, db, coll, name);
  await client.db(db).collection(coll).dropIndex(name);
  return { dropped: name };
}

async function indexToDrop(client, db, coll, name) {
  if (!name || typeof name !== 'string') throw userError('Give the index name to drop.');
  if (name === '_id_') throw userError('The _id index can\'t be dropped.');
  if (name === '*') throw userError('"*" would drop every index. OneLeaf drops one index at a time, by its name.');
  // Newer MongoDB versions report success for an index that doesn't exist, so look first.
  const index = (await listIndexes(client, db, coll)).find((i) => i.name === name);
  if (!index) {
    throw Object.assign(userError(`No index named "${name}" on ${coll}.`), { code: 27, codeName: 'IndexNotFound' });
  }
  return index;
}

// ---------- Collections and databases ----------

function checkName(name, what) {
  if (!name || typeof name !== 'string' || !name.trim()) throw userError(`Give a ${what} name.`);
  if (/[\0$]/.test(name) || (what === 'database' && /[\/\\. "*<>:|?]/.test(name))) throw userError(`That isn't a valid ${what} name.`);
  return name; // not trimmed: " logs" and "logs" are different collections
}

async function createCollection(client, db, name) {
  await checkNew(client, db, name);
  await client.db(db).createCollection(name);
  return { created: name, database: db };
}

async function checkNew(client, db, name) {
  checkName(db, 'database');
  name = checkName(name, 'collection');
  // Newer MongoDB versions report success for one that exists, so look first. Not everyone may.
  const existing = await client.db(db).listCollections({ name }, { nameOnly: true }).toArray().catch(() => []);
  if (existing.length) throw userError(`A collection named ${name} already exists.`);
}

async function dropCollection(client, db, name) {
  try {
    await client.db(db).collection(checkName(name, 'collection')).drop();
  } catch (e) {
    if (e.code === 26) throw userError(`There's no collection named ${name}.`);
    throw e;
  }
  return { dropped: name };
}

async function renameCollection(client, db, from, to) {
  checkRename(from, to);
  try {
    await client.db(db).collection(from).rename(to);
  } catch (e) {
    if (e.code === 48) throw userError(`A collection named ${to} already exists.`);
    if (e.code === 26) throw userError(`There's no collection named ${from}.`);
    throw e.originalError || e; // the driver blames retryable writes for every error with code 20
  }
  return { renamed: from, to };
}

function checkRename(from, to) {
  checkName(to, 'collection');
  if (from === to) throw userError(`The collection is already named ${to}.`);
  checkName(from, 'collection');
}

function checkDropDatabase(db) {
  checkName(db, 'database');
  if (['admin', 'local', 'config'].includes(db)) throw userError(`OneLeaf won't drop the ${db} database.`);
}

async function dropDatabase(client, db) {
  checkDropDatabase(db);
  await client.db(db).dropDatabase();
  return { dropped: db };
}

// ---------- Export and import ----------

async function* iterateDocs(client, db, coll, opts = {}, typed = false) {
  const filter = parseObject(opts.filter, 'filter');
  const sort = parseObject(opts.sort, 'sort');
  const projection = parseObject(opts.projection, 'projection');
  const findOpts = { sort, projection, raw: true };
  if (opts.limit) findOpts.limit = Math.max(1, parseInt(opts.limit, 10) || 0);
  const cursor = client.db(db).collection(coll).find(filter, findOpts);
  for await (const d of cursor) yield typed ? toTyped(decode(d, { promoteValues: false })) : toPlain(decode(d));
}

// No prototype, so a field named "__proto__" or "constructor" is just a column.
function flatten(doc, prefix = null, out = Object.create(null)) {
  for (const [k, v] of Object.entries(doc)) {
    const key = prefix === null ? k : `${prefix}.${k}`; // a field's name can be empty
    const add = (value) => {
      if (key in out) throw userError(`A document has two fields for the CSV column "${key}", one with a dot in its name and one inside another field. Export as JSON to keep both.`);
      out[key] = value;
    };
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0].startsWith('$')) add(scalarOf(v));
      else if (keys.length === 0) add('{}');
      else flatten(v, key, out);
    } else add(v);
  }
  return out;
}

function scalarOf(v) {
  if ('$oid' in v) return v.$oid;
  if ('$date' in v) return typeof v.$date === 'object' ? new Date(Number(v.$date.$numberLong)).toISOString() : v.$date;
  const inner = Object.values(v)[0];
  return typeof inner === 'object' ? JSON.stringify(inner) : inner;
}

function csvCell(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') v = JSON.stringify(v);
  v = String(v);
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

async function* jsonChunks(docs, res) {
  for await (const d of docs) yield (res.count++ ? ',\n' : '[\n') + JSON.stringify(d);
  yield res.count ? '\n]\n' : '[]\n';
}

// The header needs every column, and they are only known after the last document. So the
// rows wait in a private file, each as [columns known so far, row]: reading the documents
// twice could give two different results.
async function* csvChunks(docs, res) {
  const cols = [];
  const seen = new Set();
  async function* rows() {
    for await (const d of docs) {
      const flat = flatten(d);
      for (const k of Object.keys(flat)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
      res.count++;
      yield JSON.stringify([cols.length, cols.map((c) => csvCell(flat[c])).join(',')]) + '\n';
    }
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'oneleaf-'));
  const remove = () => fsp.rm(dir, { recursive: true, force: true });
  let file;
  try {
    file = await fsp.open(path.join(dir, 'rows'), 'wx+', 0o600);
    // Where an open file can be removed, nothing is left behind even if the process is killed.
    await remove().catch(() => {});
    for await (const chunk of inBatches(rows())) await file.appendFile(chunk);
    yield cols.map(csvCell).join(',') + '\n';
    for await (const line of readLines(file)) {
      const [known, row] = JSON.parse(line);
      yield row + ','.repeat(cols.length - known) + '\n';
    }
  } finally {
    if (file) await file.close();
    await remove();
  }
}

// Not readline, which also splits at U+2028 and U+2029.
async function* readLines(file) {
  let rest = '';
  for await (const chunk of file.createReadStream({ start: 0, encoding: 'utf8', autoClose: false })) {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    yield* lines;
  }
}

// Joins small chunks, so that each document isn't a write of its own.
async function* inBatches(chunks) {
  let text = '';
  for await (const chunk of chunks) {
    text += chunk;
    if (text.length >= 65536) { yield text; text = ''; }
  }
  if (text) yield text;
}

// Returns { contentType, ext, count, chunks }. The export is the text of all the chunks;
// documents are read as they are consumed, and count is right after the last one.
function exportStream(client, db, coll, opts = {}) {
  const csv = opts.format === 'csv';
  const res = csv ? { contentType: 'text/csv', ext: 'csv', count: 0 } : { contentType: 'application/json', ext: 'json', count: 0 };
  res.chunks = inBatches((csv ? csvChunks : jsonChunks)(iterateDocs(client, db, coll, opts, !csv), res));
  return res;
}

// Returns { contentType, ext, count, body } with the whole export as a string.
async function exportDocs(client, db, coll, opts = {}) {
  const res = exportStream(client, db, coll, opts);
  let body = '';
  for await (const chunk of res.chunks) body += chunk;
  return { contentType: res.contentType, ext: res.ext, count: res.count, body };
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false, closed = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    // A quote only starts a quoted cell at the beginning; elsewhere (5" pipe) it's just text.
    } else if (ch === '"' && !closed && !cell.trim()) { q = true; closed = true; }
    else if (ch === ',') { row.push(cell); cell = ''; closed = false; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = ''; closed = false;
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (q) throw userError('The CSV has a quoted cell that is never closed. Look for a stray " at the start of a cell.');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function csvValue(s, key) {
  if (s === '') return undefined;
  if (key === '_id' && /^[0-9a-fA-F]{24}$/.test(s)) return { $oid: s };
  // Only if it reads back the same: 007, 5.10 and 1.0 are codes, prices or versions, so they stay text.
  if (/^-?\d+(\.\d+)?$/.test(s) && s.length < 16 && String(Number(s)) === s) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  if (s === 'null') return null;
  if (/^([+-]\d{2})?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s) && !Number.isNaN(dateMs(s))) return { $date: s };
  if (/^[\[{]/.test(s)) { try { return parseJson(s); } catch (_) { /* keep text */ } }
  return s;
}

// One CSV row as a document: a column "a.b" is the field b inside a.
function csvDocument(head, row, n) {
  const doc = Object.create(null); // no prototype, so a "__proto__.x" column is just a field
  row.forEach((cell, i) => {
    const h = head[i];
    const v = csvValue(cell, h);
    if (v === undefined || (!h && !cell.trim())) return;
    if (!h) throw userError(`Data row ${n} of the CSV has a value in column ${i + 1}, which has no name in the header row.`);
    const parts = h.split('.');
    const last = parts.pop();
    let o = doc;
    // Only into the row's own objects. The value of another column can be one too, like {"x":1},
    // but not a list or a typed value such as {"$oid": "..."}.
    for (const p of parts) {
      if (!Object.hasOwn(o, p)) setOwn(o, p, Object.create(null));
      o = o[p];
      if (!isPlainObject(o) || (Object.getPrototypeOf(o) && Object.keys(o).some((k) => k.startsWith('$')))) { o = null; break; }
    }
    if (!o || Object.hasOwn(o, last)) throw userError(`Data row ${n} of the CSV has a value in "${h}" and one in a column that overlaps with it, like "b" and "b.c". Rename a column, or leave one of the two cells empty.`);
    setOwn(o, last, v);
  });
  return doc;
}

// A plain assignment to "__proto__" would change the prototype instead.
function setOwn(o, key, value) {
  Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
}

function parseImport(text, format) {
  text = String(text || '').replace(/^\uFEFF/, '');
  if (!text.trim()) throw userError('The file is empty.');
  if (!format) format = /^\s*[\[{]/.test(text) ? 'json' : 'csv';
  let docs;
  if (format === 'csv') {
    const rows = parseCsv(text);
    if (rows.length < 2) throw userError('The CSV needs a header row and at least one row of data.');
    const head = rows[0].map((h) => h.trim());
    const twice = head.find((h, i) => h && head.indexOf(h) !== i);
    if (twice) throw userError(`The CSV has more than one column named "${twice}". Rename or remove one of them.`);
    docs = rows.slice(1).map((r, i) => csvDocument(head, r, i + 1));
  } else {
    const t = text.trim();
    if (t.startsWith('[')) {
      try { docs = parseJson(t); } catch (_) { throw userError("The JSON file isn't valid JSON."); }
    } else {
      // One document (it may span lines), or newline-delimited JSON with one per line.
      try { docs = [parseJson(t)]; } catch (_) { /* more than one document */ }
      docs = docs || text.split(/\r?\n/).flatMap((l, i) => {
        if (!l.trim()) return [];
        try { return [parseJson(l)]; } catch (_) { throw userError(`Line ${i + 1} isn't valid JSON.`); }
      });
    }
  }
  if (!Array.isArray(docs) || docs.some((d) => !d || typeof d !== 'object' || Array.isArray(d))) {
    throw userError('Import a JSON array of documents, one JSON document per line, or a CSV with a header row.');
  }
  return docs.map((d, i) => {
    try { return fromPlain(d); } catch (e) { throw userError(`Document ${i + 1} can't be imported: ${e.message}`); }
  });
}

// Why MongoDB can't take this document at all, or null. The driver would refuse
// its whole batch, so these are left out before sending.
const MAX_DOC = 16 * 1024 * 1024;
const MAX_DEPTH = 180;
function cannotStore(doc) {
  try {
    if (tooDeep(doc, MAX_DEPTH)) return `A document has fields nested more than ${MAX_DEPTH} levels deep, the most MongoDB can store.`;
    const size = BSON.serialize(doc).length + (doc._id === undefined ? 17 : 0); // the driver adds an ObjectId _id
    return size > MAX_DOC ? 'A document is larger than 16 MB, the most MongoDB can store.' : null;
  } catch (e) { return e.message; }
}

function tooDeep(v, left) {
  if (v && v._bsontype === 'Code') return tooDeep(v.scope, left);
  const inside = Array.isArray(v) ? v : isPlainObject(v) ? Object.values(v) : null;
  return left < 0 || (!!inside && inside.some((x) => tooDeep(x, left - 1)));
}

async function importDocs(client, db, coll, text, format) {
  const docs = parseImport(text, format);
  if (!docs.length) return { inserted: 0, failed: 0 };
  let inserted = 0, failed = 0, firstError = null;
  for (let i = 0; i < docs.length; i += 1000) {
    const batch = docs.slice(i, i + 1000).filter((d) => {
      const why = cannotStore(d);
      if (why) { failed++; firstError = firstError || why; }
      return !why;
    });
    if (!batch.length) continue;
    try {
      const r = await client.db(db).collection(coll).insertMany(batch, { ordered: false });
      inserted += r.insertedCount;
    } catch (e) {
      const n = e.result ? e.result.insertedCount : (e.insertedCount || 0);
      inserted += n;
      // Errors from MongoDB have a number as code. Without one it can't be reached, and each further batch would wait for it again.
      if (typeof e.code !== 'number' && !e.originalError) {
        failed = docs.length - inserted;
        firstError = `The connection to MongoDB was lost, so the import stopped. Some of the documents counted as failed may have been saved. (${e.message})`;
        break;
      }
      failed += batch.length - n;
      if (!firstError) firstError = (e.writeErrors && e.writeErrors[0] && (e.writeErrors[0].errmsg || e.writeErrors[0].err?.errmsg)) || (e.originalError || e).message;
    }
  }
  return { inserted, failed, ...(firstError ? { firstError } : {}) };
}

module.exports = {
  connect, disconnect, closeAll, parseJson, parseQuery, parseObject, parseDocument, toPlain, listDatabases, listCollections,
  find, count, stats, getDocument, insertDocument, replaceDocument, deleteDocument,
  serverInfo, userError, EJSON,
  parsePipeline, pipelineWrites, bulkFilter, parseUpdate, updateMany, deleteMany, aggregate, previewPipeline, previewStages, analyzeSchema, explain, listIndexes, createIndex, dropIndex,
  createCollection, dropCollection, renameCollection, dropDatabase, exportStream, exportDocs, parseImport, importDocs,
  // For dryrun.js and suggest.js: the parts of the above that only read.
  isPlainObject, isOn, setOwn, decode, idFilter, findOnly, prepareReplace, countMatching, indexesOf, indexSpec, indexToDrop, checkNew, checkRename, checkName, checkDropDatabase, cannotStore,
};
