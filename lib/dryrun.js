'use strict';
// What a write would do, found out by reading only. These functions have the names and arguments of the
// ones in db.js that write, so the CLI and the MCP server can put one in place of the other. Nothing in
// this file writes: it only sends find, count, aggregate (never with $out or $merge), listCollections,
// listIndexes, and explain of an update, which MongoDB works out without making the change.
const { BSON } = require('mongodb');
const db = require('./db');
const { budget, collect, cutFields } = require('./limit');
const { Long, Double, Int32 } = BSON;
const { userError, toPlain, decode, isPlainObject } = db;

const EXAMPLES = 3;
const TIME = { maxTimeMS: 60000 };
const RULES = ['unique indexes', 'the collection\'s validation rules', 'whether this user may write'];

const reply = (fields, notChecked) => ({ dryRun: true, ...fields, ...(notChecked && notChecked.length ? { notChecked } : {}) });

async function examples(items, room = budget()) {
  const found = await collect(items, { room, idOf: (x) => (x.before || x)._id });
  return { examples: found.items, ...cutFields(found, room) };
}

// What a collection is now. Not everyone may list collections; then we can't say.
async function look(client, dbName, coll) {
  const info = await client.db(dbName).listCollections({ name: coll }).toArray().catch(() => null);
  if (info && info[0] && info[0].type === 'view') throw new Error(`${coll} is a view, so its documents can't be changed.`);
  return info && !info.length ? { newCollection: true } : {};
}

// ---------- Documents ----------

async function insertDocument(client, dbName, coll, input) {
  const doc = db.parseDocument(input);
  const why = whyNot(doc);
  if (why) throw new Error(why);
  const info = await look(client, dbName, coll);
  if (doc._id !== undefined && (await existingIds(client.db(dbName).collection(coll), [doc._id])).size) {
    throw new Error('A document with this _id already exists, so the insert would fail.');
  }
  return reply({ wouldInsert: 1, ...info }, RULES);
}

async function replaceDocument(client, dbName, coll, id, input, opts = {}) {
  await look(client, dbName, coll);
  const { raw, stored, doc } = await db.prepareReplace(client, dbName, coll, id, input);
  const next = withId(stored._id, doc);
  const why = db.cannotStore(next);
  if (why) throw new Error(why);
  const changes = Buffer.compare(Buffer.from(BSON.serialize(next)), raw) !== 0;
  return reply({
    matched: 1, changes, ...await examples([{ before: toPlain(decode(raw)), after: toPlain(next) }], opts.budget),
  }, RULES);
}

function withId(_id, doc) {
  const { _id: old, ...rest } = doc;
  return { _id, ...rest };
}

async function deleteDocument(client, dbName, coll, id, opts = {}) {
  await look(client, dbName, coll);
  const raw = await db.findOnly(client.db(dbName).collection(coll), db.idFilter(id), { raw: true });
  if (!raw) return reply({ wouldDelete: 0 });
  return reply({ wouldDelete: 1, ...await examples([toPlain(decode(raw))], opts.budget) }, [RULES[2]]);
}

async function deleteMany(client, dbName, coll, filterInput, opts = {}) {
  const filter = db.bulkFilter(filterInput, db.isOn(opts, 'all'));
  await look(client, dbName, coll);
  const c = client.db(dbName).collection(coll);
  const matched = await db.countMatching(client, dbName, coll, filter);
  const docs = await c.find(filter, { ...TIME, raw: true }).limit(EXAMPLES).toArray();
  return reply({ matched, wouldDelete: matched, ...await examples(docs.map((d) => toPlain(decode(d))), opts.budget) }, [RULES[2]]);
}

async function updateMany(client, dbName, coll, filterInput, updateInput, opts = {}) {
  const filter = db.bulkFilter(filterInput, db.isOn(opts, 'all'));
  const update = db.parseUpdate(updateInput);
  await look(client, dbName, coll);
  const c = client.db(dbName).collection(coll);
  const allowed = await checkUpdate(client.db(dbName), coll, filter, update);
  const matched = await db.countMatching(client, dbName, coll, filter);
  const raws = await c.find(filter, { ...TIME, raw: true }).limit(EXAMPLES).toArray();
  const list = [];
  let unknown = false;
  for (const raw of raws) {
    const stored = decode(raw, { promoteValues: false });
    const after = Array.isArray(update) ? await runStages(c, stored._id, update) : applyUpdate(stored, update);
    if (!after) unknown = true;
    list.push({ before: toPlain(decode(raw)), ...(after ? { after: toPlain(after) } : {}) });
  }
  const notChecked = [...RULES.slice(0, 2), 'how many of the matched documents already have these values'];
  if (unknown) notChecked.push('the documents after the update, for the examples without "after"');
  if (!allowed) notChecked.push('the update itself: this user may not run updates, so the real one would be refused');
  return reply({ matched, ...await examples(list, opts.budget) }, notChecked);
}

// Lets MongoDB try the update on every match without making it, and throws if it would fail.
// False if this user may not update. (Its own count of changes includes documents that stay the same.)
async function checkUpdate(database, coll, q, u) {
  let res;
  try {
    res = await database.command({ explain: { update: coll, updates: [{ q, u, multi: true }], ...TIME }, verbosity: 'executionStats' });
  } catch (e) {
    if (e.code === 13) return false;
    throw e;
  }
  const check = (node) => { // each shard has its own result
    if (!node || typeof node !== 'object') return;
    if (node.executionSuccess === false) {
      throw Object.assign(new Error(`The update would fail: ${node.errorMessage || 'MongoDB gives no reason.'}`), { code: node.errorCode });
    }
    Object.values(node).forEach(check);
  };
  check(res.executionStats);
  return true;
}

// An update pipeline has the same stages as an aggregation. Only these: $out would write.
const UPDATE_STAGES = ['$set', '$addFields', '$unset', '$project', '$replaceRoot', '$replaceWith'];

async function runStages(c, _id, stages) {
  if (!stages.every((s) => Object.keys(s).length === 1 && UPDATE_STAGES.includes(Object.keys(s)[0]))) return null;
  const [raw] = await c.aggregate([{ $match: { _id: { $eq: _id } } }, { $limit: 1 }, ...stages], { ...TIME, raw: true }).toArray();
  return raw ? withId(_id, decode(raw, { promoteValues: false })) : null; // an update always keeps the _id
}

// The document after $set, $unset and $inc on fields that aren't inside arrays, as MongoDB would make it.
// Null for anything else: rather no answer than a wrong one.
function applyUpdate(doc, update) {
  const changes = [];
  for (const [op, fields] of Object.entries(update)) {
    if (!['$set', '$unset', '$inc'].includes(op) || !isPlainObject(fields)) return null;
    for (const [field, value] of Object.entries(fields)) {
      const parts = field.split('.');
      if (parts[0] === '_id' || parts.some((p) => !p || p.startsWith('$') || /^\d+$/.test(p))) return null;
      if (value && value._bsontype === 'Timestamp') return null; // an empty one becomes the current time
      changes.push({ op, parts, value });
    }
  }
  // MongoDB goes by field name, so that is the order in which new fields are added.
  changes.sort((a, b) => {
    const i = a.parts.findIndex((p, n) => p !== b.parts[n]);
    return a.parts[i] === undefined ? -1 : b.parts[i] === undefined ? 1 : Buffer.compare(Buffer.from(a.parts[i]), Buffer.from(b.parts[i]));
  });
  const next = copy(doc);
  for (const { op, parts, value } of changes) {
    const last = parts[parts.length - 1];
    let o = next;
    for (const p of parts.slice(0, -1)) {
      if (!Object.hasOwn(o, p)) {
        if (op === '$unset') { o = null; break; }
        db.setOwn(o, p, {});
      }
      o = o[p];
      if (!isPlainObject(o)) return null;
    }
    if (!o) continue;
    if (op === '$unset') delete o[last];
    else if (op === '$set' || !Object.hasOwn(o, last)) db.setOwn(o, last, value);
    else {
      const sum = add(o[last], value);
      if (sum === null) return null;
      o[last] = sum;
    }
  }
  return next;
}

const copy = (v) => (isPlainObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) : v);

function add(a, b) {
  const kind = (v) => (typeof v === 'number' ? (Number.isInteger(v) && Math.abs(v) < 2 ** 53 ? 'whole' : 'Double') : v && v._bsontype);
  const kinds = [kind(a), kind(b)];
  if (!kinds.every((k) => ['whole', 'Int32', 'Long', 'Double'].includes(k))) return null;
  if (kinds.includes('Double')) return new Double(Number(a) + Number(b));
  const sum = BigInt(a.toString()) + BigInt(b.toString());
  if (BigInt.asIntN(64, sum) !== sum) return null;
  return BigInt.asIntN(32, sum) === sum ? new Int32(Number(sum)) : Long.fromString(sum.toString());
}

// ---------- Import ----------

// Why this document can't be stored, whatever is in the collection. Null if it can.
function whyNot(doc) {
  if (Array.isArray(doc._id) || (doc._id && doc._id._bsontype === 'BSONRegExp')) return 'A list or a regular expression can\'t be an _id.';
  return db.cannotStore(doc);
}

// The same text for _ids that MongoDB takes for the same, like 5 and 5.0.
function idText(id) {
  if (typeof id === 'number' || (id && ['Int32', 'Long', 'Double', 'Decimal128'].includes(id._bsontype))) {
    const n = Number(id.toString());
    return `n:${Number.isSafeInteger(n) ? n : id.toString()}`;
  }
  return BSON.EJSON.stringify({ v: id }, { relaxed: false });
}

async function existingIds(c, ids) {
  const found = await c.find({ _id: { $in: ids } }, { ...TIME, projection: { _id: 1 }, raw: true }).toArray();
  return new Set(found.map((d) => idText(decode(d, { promoteValues: false })._id)));
}

async function importDocs(client, dbName, coll, text, format, opts = {}) {
  const docs = db.parseImport(text, format);
  const info = await look(client, dbName, coll);
  const c = client.db(dbName).collection(coll);
  const seen = new Set();
  let wouldFail = 0, firstError;
  const fail = (why) => { wouldFail++; firstError = firstError || why; };
  for (let i = 0; i < docs.length; i += 1000) {
    const batch = docs.slice(i, i + 1000).map((doc) => ({ doc, why: whyNot(doc) }));
    const ids = batch.filter((x) => !x.why && x.doc._id !== undefined).map((x) => x.doc._id);
    const taken = ids.length ? await existingIds(c, ids) : new Set();
    for (const { doc, why } of batch) {
      const id = why || doc._id === undefined ? null : idText(doc._id);
      if (why) fail(why);
      else if (id && taken.has(id)) fail(`There is already a document with _id ${JSON.stringify(toPlain(doc._id))}.`);
      else if (id && seen.has(id)) fail(`The _id ${JSON.stringify(toPlain(doc._id))} is there more than once.`);
      else if (id) seen.add(id);
    }
  }
  return reply({
    parsed: docs.length, wouldInsert: docs.length - wouldFail, wouldFail, ...(firstError ? { firstError } : {}), ...info,
    ...await examples(docs.slice(0, EXAMPLES).filter((d) => !whyNot(d)).map(toPlain), opts.budget),
  }, RULES);
}

// ---------- Indexes, collections and databases ----------

async function createIndex(client, dbName, coll, keysInput, options = {}) {
  const { keys, opts } = db.indexSpec(keysInput, options);
  for (const v of Object.values(keys)) {
    if (typeof v === 'number' ? !v : !['text', 'hashed', '2d', '2dsphere'].includes(v)) throw new Error('Each index key needs 1 or -1, or a type: "text", "hashed", "2d" or "2dsphere".');
  }
  const info = await look(client, dbName, coll);
  const indexes = info.newCollection ? [] : await db.listIndexes(client, dbName, coll);
  const name = opts.name || Object.entries(keys).map(([k, v]) => `${k}_${v}`).join('_');
  const taken = indexes.find((i) => i.name === name);
  const sameKeys = indexes.filter((i) => JSON.stringify(Object.entries(i.key)) === JSON.stringify(Object.entries(keys))).map((i) => i.name);
  const c = client.db(dbName).collection(coll);
  if (taken) {
    const same = sameKeys.includes(name) && ['unique', 'sparse', 'expireAfterSeconds'].every((k) => (taken[k] || 0) === (opts[k] || 0) && (k !== 'expireAfterSeconds' || (taken[k] === undefined) === (opts[k] === undefined)));
    if (!same) throw new Error(`There is already another index named "${name}" on ${coll}. Drop that one first, or give this one its own name.`);
    return reply({ name, wouldCreate: false, reason: 'This index already exists.' });
  }
  const out = { name, wouldCreate: true, keys, ...opts, documents: info.newCollection ? 0 : await c.estimatedDocumentCount(), ...info };
  if (sameKeys.length) out.sameKeys = sameKeys; // MongoDB may refuse a second one
  if (opts.expireAfterSeconds !== undefined && Object.keys(keys).length === 1) {
    // MongoDB starts to delete these within a minute or so.
    out.wouldExpireNow = await c.countDocuments({ [Object.keys(keys)[0]]: { $lt: new Date(Date.now() - opts.expireAfterSeconds * 1000) } }, TIME);
  }
  return reply(out, [...(opts.unique ? ['whether documents have the same value, which a unique index refuses'] : []),
    'whether MongoDB takes these keys and options together', RULES[2]]);
}

async function dropIndex(client, dbName, coll, name) {
  const index = await db.indexToDrop(client, dbName, coll, name);
  return reply({ wouldDrop: name, indexes: [index] }, [RULES[2]]);
}

async function createCollection(client, dbName, name) {
  await db.checkNew(client, dbName, name);
  return reply({ wouldCreate: name, database: dbName }, [RULES[2]]);
}

// A view has no documents or indexes of its own, so dropping it loses neither.
async function contents(client, dbName, name) {
  const c = client.db(dbName).collection(name);
  const own = await db.indexesOf(c);
  return own ? { documents: await c.estimatedDocumentCount(), indexes: await db.listIndexes(client, dbName, name) } : { view: true, documents: 0, indexes: [] };
}

async function dropCollection(client, dbName, name) {
  db.checkName(name, 'collection');
  return reply({ wouldDrop: name, ...await contents(client, dbName, name) }, [RULES[2]]);
}

async function renameCollection(client, dbName, from, to) {
  db.checkRename(from, to);
  const taken = await client.db(dbName).listCollections({ name: to }, { nameOnly: true }).toArray();
  if (taken.length) throw userError(`A collection named ${to} already exists.`);
  if ((await contents(client, dbName, from)).view) throw new Error(`${from} is a view, and MongoDB can't rename views.`);
  return reply({ wouldRename: from, to }, [RULES[2]]);
}

async function dropDatabase(client, dbName) {
  db.checkDropDatabase(dbName);
  const collections = [];
  for (const { name } of await db.listCollections(client, dbName)) {
    const { indexes, ...rest } = await contents(client, dbName, name);
    collections.push({ name, ...rest, indexes: indexes.map((i) => i.name) });
  }
  return reply({ wouldDrop: dbName, documents: collections.reduce((n, c) => n + c.documents, 0), collections }, [RULES[2]]);
}

module.exports = {
  insertDocument, replaceDocument, deleteDocument, updateMany, deleteMany, importDocs,
  createIndex, dropIndex, createCollection, dropCollection, renameCollection, dropDatabase, applyUpdate,
};
