'use strict';
// What the CLI and the MCP server do for agents: dry runs, reply sizes and paging, the change log, index suggestions.
// Most of it needs a MongoDB (set ONELEAF_TEST_URI).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-agent-')); // never the real ~/.oneleaf
process.env.ONELEAF_HOME = HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { MongoClient, ObjectId, Long, Double, Int32, Decimal128, BSON } = require('mongodb');
const db = require('../lib/db');
const dry = require('../lib/dryrun');
const { wanted, isPrefix } = require('../lib/suggest');

const URI = process.env.ONELEAF_TEST_URI;
const needsDb = { skip: !URI && 'set ONELEAF_TEST_URI to run', timeout: 120000 };
const BIN = path.join(__dirname, '..', 'bin', 'oneleaf.js');
const NOWHERE = { ONELEAF_URI: 'nowhere' };
const CONNECTS = /^Connection strings start with/;
const parse = (s) => { try { return JSON.parse(s); } catch (_) { return undefined; } };

function cli(args, { env = {}, input } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ONELEAF_URI: URI, ...env }, input, encoding: 'utf8', timeout: 60000, maxBuffer: 1e9,
  });
  return { code: r.status, out: parse(r.stdout), err: parse(r.stderr), stdout: r.stdout, stderr: r.stderr };
}

// Runs tool calls in one server. Gives the raw reply lines, in the order of the calls.
function mcpLines(calls, args = [], env = {}) {
  const input = [{ method: 'initialize', params: { protocolVersion: '2025-06-18' } }, ...calls]
    .map((c, id) => JSON.stringify({ jsonrpc: '2.0', id, ...(Array.isArray(c) ? { method: 'tools/call', params: { name: c[0], arguments: c[1] } } : c) }) + '\n').join('');
  const r = spawnSync(process.execPath, [BIN, 'mcp', ...args], {
    env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ONELEAF_URI: URI, ...env }, input, encoding: 'utf8', timeout: 60000, maxBuffer: 1e9,
  });
  const lines = r.stdout.split('\n').filter(Boolean).sort((a, b) => JSON.parse(a).id - JSON.parse(b).id).slice(1);
  return Object.assign(lines, { stderr: r.stderr });
}
function mcp(calls, args, env) {
  return mcpLines(calls, args, env).map((l) => {
    const { isError, content, structuredContent } = JSON.parse(l).result;
    if (isError) return { error: content[0].text };
    assert.deepEqual(JSON.parse(content[0].text), structuredContent);
    return structuredContent;
  });
}

async function withDb(prefix, run) {
  const name = `oneleaf_agent_${prefix}_${process.pid}`;
  const client = new MongoClient(URI);
  try { await run(client.db(name), name, client); } finally {
    await client.db(name).dropDatabase().catch(() => {});
    await client.close();
    await db.closeAll();
  }
}

// Every collection with its options, indexes and documents, byte for byte.
async function snapshot(client, prefix) {
  const out = {};
  for (const { name } of (await client.db('admin').admin().listDatabases({ nameOnly: true })).databases.filter((d) => d.name.startsWith(prefix))) {
    const d = client.db(name);
    for (const info of (await d.listCollections().toArray()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const c = d.collection(info.name);
      const docs = (await c.find({}, { raw: true }).toArray()).map((b) => Buffer.from(b).toString('hex')).sort();
      out[`${name}.${info.name}`] = { info: JSON.stringify(info), docs, indexes: info.type === 'view' ? [] : await c.indexes() };
    }
  }
  return out;
}

const HEX = '650000000000000000000001';

// ---------- Dry runs ----------

test('a dry run never writes, needs no --allow-writes, and says what would happen', needsDb, () => withDb('dry', async (d, name, client) => {
  await d.collection('c').insertMany([
    { _id: new ObjectId(HEX), a: 1, s: 'one' }, { _id: 2, a: new Double(1), s: 'two', n: Long.fromNumber(5) }, { _id: 3, a: 1, s: 'x', sub: { z: 1, k: [1, 2] } }, { _id: 4, a: 1 }, { _id: 5, a: 9, at: new Date(0) },
  ]);
  await d.collection('c').createIndex({ a: 1 });
  await d.collection('other').insertOne({ _id: 1 });
  await d.createCollection('v', { viewOn: 'c', pipeline: [] });
  const before = await snapshot(client, name);
  const log = path.join(HOME, 'changes.log');
  fs.rmSync(log, { force: true });
  const at = ['--db', name, '--coll', 'c'];
  const file = path.join(HOME, 'in.csv');
  fs.writeFileSync(file, '_id,x\n2,5\n70,007\n70,1\n');

  // [command, exit code, what the output has at least]
  const cases = [
    [['insert', ...at, '--doc', '{x:1}'], 0, { wouldInsert: 1 }],
    [['insert', '--db', name, '--coll', 'fresh', '--doc', '{x:1}'], 0, { wouldInsert: 1, newCollection: true }],
    [['insert', '--db', `${name}_new`, '--coll', 'fresh', '--doc', '{x:1}'], 0, { wouldInsert: 1 }],
    [['insert', ...at, '--doc', '{_id:2}'], 1],
    [['insert', ...at, '--doc', '{nope'], 2],
    [['insert', '--db', name, '--coll', 'v', '--doc', '{x:1}'], 1],
    [['update', ...at, '--id', HEX, '--doc', '{a:2}'], 0, { matched: 1, changes: true, examples: [{ before: { _id: { $oid: HEX }, a: 1, s: 'one' }, after: { _id: { $oid: HEX }, a: 2 } }] }],
    [['update', ...at, '--id', '2', '--doc', '{a:1,s:"two",n:5}'], 0, { matched: 1, changes: false }],
    [['update', ...at, '--id', '2', '--doc', '{_id:3}'], 2],
    [['update', ...at, '--id', '99', '--doc', '{a:2}'], 3],
    [['delete', ...at, '--id', '4'], 0, { wouldDelete: 1, examples: [{ _id: 4, a: 1 }] }],
    [['delete', ...at, '--id', '99'], 3],
    [['update-many', ...at, '--filter', '{a:1}', '--update', '{$set:{a:1,t:"new"}}'], 0, { matched: 4 }],
    [['update-many', ...at, '--filter', '{_id:4}', '--update', '{$set:{a:1}}'], 0, { matched: 1, examples: [{ before: { _id: 4, a: 1 }, after: { _id: 4, a: 1 } }] }],
    [['update-many', ...at, '--filter', '{_id:4}', '--update', '{$push:{l:1}}'], 0, { matched: 1, examples: [{ before: { _id: 4, a: 1 } }] }],
    [['update-many', ...at, '--filter', '{_id:4}', '--update', '[{$set:{b:{$add:["$a",1]}}}]'], 0, { matched: 1, examples: [{ before: { _id: 4, a: 1 }, after: { _id: 4, a: 1, b: 2 } }] }],
    [['update-many', ...at, '--filter', '{a:1}', '--update', '[{$out:"stolen"}]'], 1],
    [['update-many', ...at, '--filter', '{a:1}', '--update', '[{$merge:"other"}]'], 1],
    [['update-many', ...at, '--filter', '{}', '--update', '{$set:{a:1}}'], 2],
    [['update-many', ...at, '--filter', '{a:1}', '--update', '{a:1}'], 2],
    [['update-many', ...at, '--filter', '{a:1}', '--update', '{$nope:{a:1}}'], 1],
    [['update-many', ...at, '--filter', '{a:1}', '--update', '{$inc:{s:1}}'], 1],
    [['update-many', ...at, '--all', '--update', '{$unset:{a:1}}'], 0, { matched: 5 }],
    [['delete-many', ...at, '--filter', '{a:1}'], 0, { matched: 4, wouldDelete: 4 }],
    [['delete-many', ...at], 2],
    [['delete-many', ...at, '--all'], 0, { matched: 5 }],
    [['create-index', ...at, '--keys', '{s:1}', '--unique'], 0, { name: 's_1', wouldCreate: true, documents: 5 }],
    [['create-index', ...at, '--keys', '{at:1}', '--ttl', '60'], 0, { wouldCreate: true, wouldExpireNow: 1 }],
    [['create-index', ...at, '--keys', '{a:1}'], 0, { wouldCreate: false }],
    [['create-index', ...at, '--keys', '{s:1}', '--name', 'a_1'], 1],
    [['create-index', ...at, '--keys', '{s:0}'], 1],
    [['create-index', ...at, '--keys', '5'], 2],
    [['drop-index', ...at, '--name', 'a_1'], 0, { wouldDrop: 'a_1', indexes: [{ name: 'a_1', key: { a: 1 } }] }],
    [['drop-index', ...at, '--name', 'nope'], 3],
    [['drop-index', ...at, '--name', '*'], 2],
    [['create-collection', '--db', name, '--coll', 'fresh'], 0, { wouldCreate: 'fresh', database: name }],
    [['create-collection', ...at], 2],
    [['rename-collection', ...at, '--to', 'fresh'], 0, { wouldRename: 'c', to: 'fresh' }],
    [['rename-collection', ...at, '--to', 'other'], 1],
    [['rename-collection', '--db', name, '--coll', 'nope', '--to', 'x'], 3],
    [['drop-collection', ...at], 0, { wouldDrop: 'c', documents: 5, indexes: [{ name: '_id_', key: { _id: 1 } }, { name: 'a_1', key: { a: 1 } }] }],
    [['drop-collection', '--db', name, '--coll', 'nope'], 3],
    [['drop-database', '--db', name], 0, { wouldDrop: name, documents: 6 }],
    [['drop-database', '--db', `${name}_no`], 3],
    [['drop-database', '--db', 'admin'], 2],
    [['import', ...at, '--file', file], 1, { parsed: 3, wouldInsert: 1, wouldFail: 2, firstError: 'There is already a document with _id 2.', examples: [{ _id: 2, x: 5 }, { _id: 70, x: '007' }, { _id: 70, x: 1 }] }],
    [['import', '--db', name, '--coll', 'fresh', '--file', file], 1, { wouldInsert: 2, wouldFail: 1, newCollection: true }],
    [['import', ...at, '--file', path.join(HOME, 'nope')], 2],
  ];
  for (const [args, code, want] of cases) {
    const r = cli([...args, '--dry-run']);
    const label = args.join(' ');
    assert.equal(r.code, code, `${label}: ${r.stdout}${r.stderr}`);
    if (want) {
      assert.equal(r.out.dryRun, true, label);
      for (const [k, v] of Object.entries(want)) assert.deepEqual(r.out[k], v, `${label}: ${k}`);
      assert.ok(!['insertedId', 'modified', 'deleted', 'dropped', 'inserted', 'created', 'renamed'].some((k) => k in r.out), `${label} doesn't look like the real thing`);
    } else assert.equal(r.stdout, '', label);
    assert.deepEqual(await snapshot(client, name), before, `${label} changed something`);
  }
  assert.ok(!fs.existsSync(log), 'dry runs are not logged');
  // --allow-writes and --yes don't make a dry run real.
  for (const args of [['delete-many', ...at, '--all'], ['drop-collection', ...at, '--yes'], ['drop-database', '--db', name, '--yes']]) {
    assert.equal(cli([...args, '--allow-writes', '--dry-run']).out.dryRun, true);
    assert.deepEqual(await snapshot(client, name), before);
  }
  // The exit codes are those of the real thing, for everything that is refused.
  for (const [args, code] of cases.filter(([, c, want]) => c && !want)) {
    assert.equal(cli([...args, '--allow-writes', '--yes'].filter((f) => f !== '--yes' || ['drop-collection', 'drop-database'].includes(args[0]))).code, code, `real ${args.join(' ')}`);
  }
}));

test('dry runs only send commands that read', needsDb, () => withDb('reads', async (d, name) => {
  await d.collection('c').insertMany([{ _id: 1, a: 1 }, { _id: 2, a: 1 }]);
  await d.collection('c').createIndex({ a: 1 });
  const client = new MongoClient(URI, { monitorCommands: true });
  const sent = [];
  client.on('commandStarted', (e) => sent.push([e.commandName, e.command]));
  try {
    const on = [client, name, 'c'];
    await dry.insertDocument(...on, { _id: 3 });
    await dry.replaceDocument(...on, 1, { a: 5 });
    await dry.deleteDocument(...on, 1);
    await dry.updateMany(...on, { a: 1 }, { $set: { b: 1 } });
    await dry.updateMany(...on, { a: 1 }, [{ $set: { b: 1 } }]);
    await assert.rejects(dry.updateMany(...on, { a: 1 }, [{ $out: 'x' }]));
    await dry.deleteMany(...on, { a: 1 });
    await dry.importDocs(...on, '[{"_id":1},{"_id":9}]');
    await dry.createIndex(...on, { b: 1 }, { expireAfterSeconds: 5 });
    await dry.dropIndex(...on, 'a_1');
    await dry.dropCollection(...on);
    await dry.renameCollection(...on, 'z');
    await dry.createCollection(client, name, 'z');
    await dry.dropDatabase(client, name);
  } finally { await client.close(); }
  const reads = new Set(['find', 'count', 'aggregate', 'listCollections', 'listIndexes', 'explain', 'getMore', 'killCursors', 'endSessions']);
  assert.ok(sent.length > 20);
  for (const [command, body] of sent) {
    assert.ok(reads.has(command), command);
    if (command === 'aggregate') assert.ok(!body.pipeline.some((s) => '$out' in s || '$merge' in s));
  }
  // The same names as the functions that write, and none that is missing.
  const names = ['insertDocument', 'replaceDocument', 'deleteDocument', 'updateMany', 'deleteMany', 'importDocs', 'createIndex', 'dropIndex', 'createCollection', 'dropCollection', 'renameCollection', 'dropDatabase'];
  for (const n of names) { assert.equal(typeof dry[n], 'function', n); assert.notEqual(dry[n], db[n], n); }
}));

test('what a dry run says about an update is what the update then does', needsDb, () => withDb('truth', async (d, name, client) => {
  const c = d.collection('c');
  const docs = () => [
    { _id: 1 }, { _id: 2, a: 1, b: { c: 1 } }, { _id: 3, b: { c: new Double(1.5), d: 'x' }, a: Long.fromNumber(2 ** 40) }, { _id: 4, a: new Double(2), z: null }, { _id: 5, a: new Int32(2147483647), b: {} },
  ];
  const updates = [
    { $set: { a: 1 } }, { $set: { 'b.c': 1, 'b.a': 'é', a: new Double(1) } }, { $unset: { a: '', 'b.c': 1, 'q.r': 1 } }, { $inc: { a: 1, 'b.c': new Double(0.5), n: Long.fromNumber(3) } },
    { $set: { z: { y: 1 }, m: 1, 'b.z': 1, 'b-x': 1, 'b.b.b': 1 }, $unset: { a: 1 }, $inc: { k: 2 } }, { $set: { z: [1, { a: null }] } }, { $inc: { a: 0 } }, { $inc: { a: Long.fromString('9007199254740993') } },
    { $set: { a: 1 }, $push: { l: 1 } }, { $rename: { a: 'aa' } }, { $set: { b: new Decimal128('1.0') } }, { $currentDate: { t: true } },
    [{ $set: { x: { $add: ['$a', 1] }, 'b.n': '$_id' } }], [{ $unset: ['a', 'b.c'] }], [{ $replaceWith: { a: '$a' } }], [{ $project: { a: 1, _id: 0 } }, { $addFields: { b: { c: 9 } } }],
  ];
  let shown = 0;
  for (const update of updates) {
    for (const id of [1, 2, 3, 4, 5]) {
      await c.deleteMany({});
      await c.insertMany(docs());
      const label = `${JSON.stringify(update)} on ${id}`;
      const said = await dry.updateMany(client, name, 'c', { _id: id }, update).catch((e) => ({ error: e }));
      const did = await db.updateMany(client, name, 'c', { _id: id }, update).catch((e) => ({ error: e }));
      assert.equal(!!said.error, !!did.error, `${label}: ${said.error} / ${did.error}`);
      if (said.error) continue;
      assert.equal(said.matched, did.matched, label);
      const [{ after }] = said.examples;
      if (!after) { assert.ok(said.notChecked.some((s) => /without "after"/.test(s)), label); continue; }
      shown++;
      assert.equal(JSON.stringify(after), JSON.stringify(await db.getDocument(client, name, 'c', id)), label);
    }
  }
  assert.ok(shown >= 50, `${shown} examples with after`);
  // The types too, which JSON doesn't show.
  const types = (doc) => JSON.stringify(BSON.EJSON.serialize(doc, { relaxed: false }));
  for (const doc of docs()) {
    for (const update of [{ $inc: { a: 1 } }, { $inc: { a: new Double(1) } }, { $inc: { a: Long.fromNumber(1) } }, { $set: { 'b.y': Long.fromNumber(1) } }]) {
      await c.deleteMany({});
      await c.insertOne(doc);
      const typed = async () => db.decode((await c.find({}, { raw: true }).toArray())[0], { promoteValues: false });
      const after = dry.applyUpdate(await typed(), update);
      await c.updateMany({}, update);
      const next = await typed();
      // MongoDB keeps a long a long; the size of a whole number is all that may differ, and that isn't shown.
      assert.equal(types(db.toPlain(after)), types(db.toPlain(next)));
    }
  }
  // Replacing: the same comparison.
  await c.deleteMany({});
  await c.insertMany(docs());
  for (const [id, doc] of [[1, {}], [2, { a: 1, b: { c: 1 } }], [2, { b: { c: 1 }, a: 1 }], [3, { _id: 3, b: { c: 1.5, d: 'x' }, a: 2 ** 40 }], [4, { a: 2 }]]) {
    const said = await dry.replaceDocument(client, name, 'c', id, { ...doc });
    const did = await db.replaceDocument(client, name, 'c', id, { ...doc });
    assert.equal(said.matched, did.matched);
    assert.equal(said.changes, JSON.stringify(said.examples[0].before) !== JSON.stringify(said.examples[0].after));
    assert.equal(JSON.stringify(said.examples[0].after), JSON.stringify(await db.getDocument(client, name, 'c', id)));
  }
  // Importing: what fails in one fails in the other.
  const text = JSON.stringify([{ _id: 1 }, { _id: 1.0 }, { _id: { $numberLong: '50' } }, { _id: 50 }, { _id: { $numberDecimal: '50.0' } }, { _id: [1] }, { x: 1 }, { _id: 'a' }, { _id: { k: 1 } }, { _id: { k: 1 } }, { _id: null }]);
  const said = await dry.importDocs(client, name, 'c', text), did = await db.importDocs(client, name, 'c', text);
  assert.deepEqual([said.wouldInsert, said.wouldFail], [did.inserted, did.failed]);
}));

test('a dry-run flag that is mistyped never runs the real thing', () => {
  const at = ['--db', 'd', '--coll', 'c', '--filter', '{a:1}', '--allow-writes'];
  const run = (...flags) => cli(['delete-many', ...at, ...flags], { env: NOWHERE });
  for (const flags of [['--dry-run=maybe'], ['--dry-run='], ['--dry-run', 'maybe'], ['--dry-run', 'false'], ['--dry-run', 'true'], ['--dryrun'], ['--dry_run'], ['--dry-run=n'], ['--DRY-RUN'], ['--dry'],
    ['\u2013dry-run'], ['\u2014dry-run'], ['dry-run'], ['--dry-run', '--dry-run=false'], ['--dry-run=false', '--dry-run']]) {
    const r = run(...flags);
    assert.equal(r.code, 2, `${flags}: ${r.stderr}`);
    assert.doesNotMatch(r.err.error, CONNECTS, flags.join(' '));
  }
  for (const flags of [['--dry-run'], ['--dry-run=true'], ['--dry-run=yes'], ['-dry-run']]) assert.match(run(...flags).err.error, CONNECTS);
  assert.match(cli(['delete-many', ...at.slice(0, 6), '--dry-run=false'], { env: NOWHERE }).err.error, /needs --allow-writes/);
  for (const pipeline of ['[{$out:"x"}]', '[{$match:{}}]']) assert.match(cli(['aggregate', ...at.slice(0, 4), '--pipeline', pipeline, '--dry-run', '--allow-writes'], { env: NOWHERE }).err.error, /oneleaf preview/);
  assert.match(cli(['find', ...at.slice(0, 4), '--dry-run'], { env: NOWHERE }).err.error, /Unknown option --dry-run/);

  const args = { db: 'd', collection: 'c', filter: { a: 1 } };
  const bad = ['true', 'yes', 1, 0, '', [], {}, [true]].map((v) => ['delete_documents', { ...args, dry_run: v }]);
  for (const r of mcp([...bad, ['delete_documents', { ...args, dryRun: true }], ['delete_documents', { ...args, 'dry-run': true }]], ['--allow-writes'], NOWHERE)) assert.match(r.error, /dry_run" must be true or false|Unknown argument/);
  const [agg, read] = mcp([['aggregate', { db: 'd', collection: 'c', pipeline: [{ $out: 'x' }], dry_run: true }], ['find', { db: 'd', collection: 'c', dry_run: true }]], ['--allow-writes'], NOWHERE);
  assert.match(agg.error, /preview_pipeline/);
  assert.match(read.error, /has no dry_run/);
});

test('MCP dry runs, also on a read-only server', needsDb, () => withDb('mcpdry', async (d, name, client) => {
  await d.collection('c').insertMany([{ _id: 1, a: 1 }, { _id: 2, a: 1 }]);
  await d.collection('c').createIndex({ a: 1 });
  const before = await snapshot(client, name);
  const at = { db: name, collection: 'c' };
  const calls = [
    ['insert_document', { ...at, document: { x: 1 } }, { wouldInsert: 1 }], ['replace_document', { ...at, id: 1, document: { a: 2 } }, { changes: true }], ['delete_document', { ...at, id: 1 }, { wouldDelete: 1 }],
    ['update_documents', { ...at, filter: { a: 1 }, update: { $set: { a: 2 } } }, { matched: 2 }], ['delete_documents', { ...at, filter: {}, all: true }, { wouldDelete: 2 }],
    ['create_index', { ...at, keys: { b: 1 } }, { name: 'b_1' }], ['drop_index', { ...at, name: 'a_1' }, { wouldDrop: 'a_1' }], ['create_collection', { db: name, collection: 'n' }, { wouldCreate: 'n' }],
    ['drop_collection', at, { wouldDrop: 'c', documents: 2 }], ['rename_collection', { ...at, to: 'n' }, { wouldRename: 'c' }], ['import_documents', { ...at, data: '[{"_id":1},{}]' }, { wouldInsert: 1, wouldFail: 1 }],
  ];
  const check = async (results) => {
    results.forEach((r, i) => {
      assert.equal(r.dryRun, true, `${calls[i][0]}: ${r.error}`);
      for (const [k, v] of Object.entries(calls[i][2])) assert.deepEqual(r[k], v, calls[i][0]);
    });
    assert.equal(results.length, calls.length);
    assert.deepEqual(await snapshot(client, name), before);
  };
  await check(mcp(calls.map(([tool, args]) => [tool, { ...args, dry_run: true }]), ['--allow-writes']));
  for (const server of [[], ['--allow-writes']]) await check(mcp(calls.map(([tool, args]) => ['preview_write', { tool, arguments: args }]), server));

  // On a read-only server the write tools aren't there, with or without dry_run.
  const [list] = mcpLines([{ method: 'tools/list' }]).map((l) => JSON.parse(l).result.tools);
  assert.deepEqual(list.filter((t) => !t.annotations.readOnlyHint), []);
  assert.ok(!list.some((t) => calls.some(([n]) => n === t.name)));
  for (const r of mcp(calls.flatMap(([tool, args]) => [[tool, args], [tool, { ...args, dry_run: true }]]))) assert.match(r.error, /is disabled.*preview_write/);
  const refused = mcp([
    ['preview_write', { tool: 'aggregate', arguments: { ...at, pipeline: [{ $out: 'x' }] } }], ['preview_write', { tool: 'drop_database', arguments: { db: name } }], ['preview_write', { tool: 'constructor', arguments: at }],
    ['preview_write', { tool: 'preview_write', arguments: {} }], ['preview_write', { tool: 'drop_collection', arguments: { ...at, dry_run: false } }], ['preview_write', { tool: 'drop_collection', arguments: '{}' }],
    ['preview_write', { tool: 'delete_documents', arguments: { ...at, filter: {} } }], ['preview_write', { tool: 'delete_document', arguments: { ...at, id: 9 } }], ['preview_write', { tool: 'drop_collection', arguments: at, dry_run: false }],
  ], ['--allow-writes']);
  for (const [i, re] of [/preview_pipeline/, /can't preview/, /can't preview/, /can't preview/, /never writes/, /must be an object/, /filter is empty/, /No document/, /no dry_run/].entries()) assert.match(refused[i].error, re);
  assert.deepEqual(await snapshot(client, name), before);
}));

// ---------- Sizes and paging ----------

test('paging with a size limit gives every document exactly once', needsDb, () => withDb('pages', async (d, name) => {
  const sizes = [10, 3000, 100, 9000, 50, 2000, 60000, 5, 1, 700, 80000];
  const docs = Array.from({ length: 120 }, (_, i) => ({ _id: i, pad: (i % 7 ? 'x' : '"é\n').repeat(sizes[i % sizes.length]) }));
  await d.collection('c').insertMany(docs);
  const max = 20000;
  const walk = (get) => {
    const seen = [], large = [];
    let skip = 0, pages = 0;
    for (;;) {
      const { page, bytes } = get(skip);
      assert.ok(bytes <= max, `${bytes} bytes`);
      assert.equal(page.total, docs.length);
      seen.push(...page.documents.map((x) => x._id));
      for (const t of page.tooLarge || []) { large.push(t._id); assert.equal(t.skip, t._id); }
      assert.equal(!!page.truncated, !!page.reason);
      pages++;
      if (!page.hasMore) { assert.equal(page.nextSkip, undefined); break; }
      assert.ok(page.nextSkip > skip, 'it always gets further');
      skip = page.nextSkip;
    }
    assert.deepEqual([...seen, ...large].sort((a, b) => a - b), docs.map((x) => x._id));
    return { large, pages };
  };
  const at = ['--db', name, '--coll', 'c', '--sort', '{_id:1}', '--limit', '15', '--max-bytes', String(max)];
  for (const more of [[], ['--pretty']]) {
    const { large } = walk((skip) => { const r = cli(['find', ...at, ...more, '--skip', String(skip)]); return { page: r.out, bytes: Buffer.byteLength(r.stdout) }; });
    assert.ok(large.length >= 10 && large.length < 40, `${large.length} too large`);
  }
  const ask = (skip) => ['find', { db: name, collection: 'c', sort: { _id: 1 }, limit: 40, max_bytes: max, skip }];
  walk((skip) => { const [l] = mcpLines([ask(skip)]); return { page: JSON.parse(l).result.structuredContent, bytes: Buffer.byteLength(l) }; });

  // The limit alone also says how to go on; without a limit on size nothing else changes.
  const plain = cli(['find', '--db', name, '--coll', 'c', '--sort', '{_id:1}', '--limit', '50']).out;
  assert.deepEqual([plain.documents.length, plain.hasMore, plain.nextSkip, plain.truncated], [50, true, 50, undefined]);
  const last = cli(['find', '--db', name, '--coll', 'c', '--limit', '20', '--skip', '100']).out;
  assert.deepEqual([last.documents.length, last.hasMore, last.nextSkip], [20, false, undefined]);

  // A document that is too large can be had with the limit it asks for, and read in parts.
  const [first] = mcp([ask(6)]);
  assert.deepEqual(first.tooLarge[0]._id, 6);
  const [whole, still, part, direct] = mcp([
    ['find', { ...ask(6)[1], limit: 1, max_bytes: first.tooLarge[0].needsMaxBytes }], ['find', { ...ask(6)[1], limit: 1, max_bytes: first.tooLarge[0].needsMaxBytes - 1 }],
    ['find', { db: name, collection: 'c', filter: { _id: 6 }, projection: { n: { $strLenCP: '$pad' } }, max_bytes: max }], ['get_document', { db: name, collection: 'c', id: 6, max_bytes: max }],
  ]);
  assert.equal(whole.documents.length, 1);
  assert.equal(still.documents.length, 0);
  assert.deepEqual(part.documents, [{ _id: 6, n: 60000 }]);
  assert.match(direct.error, /_id 6 is 60\d+ bytes, over the size limit of 20000 bytes.*projection/);
  const get = cli(['get', '--db', name, '--coll', 'c', '--id', '6', '--max-bytes', String(max)]);
  assert.equal(get.code, 1);
  assert.match(get.err.error, /projection/);
  assert.equal(cli(['get', '--db', name, '--coll', 'c', '--id', '0', '--max-bytes', String(max)]).out._id, 0);
}));

test('every large reply is cut to the limit, whole documents only', needsDb, () => withDb('cut', async (d, name) => {
  await d.collection('c').insertMany(Array.from({ length: 300 }, (_, i) => ({ _id: i, k: 1, pad: 'y"'.repeat(1000 + i), [`f${'z'.repeat(200)}${i}`]: i })));
  const at = { db: name, collection: 'c' };
  const calls = [
    ['find', { ...at, limit: 500 }], ['aggregate', { ...at, pipeline: [{ $sort: { _id: 1 } }], limit: 1000 }], ['preview_pipeline', { ...at, pipeline: [{ $match: { k: 1 } }, { $sort: { _id: 1 } }, { $skip: 1 }], limit: 20 }],
    ['analyze_schema', at], ['preview_write', { tool: 'update_documents', arguments: { ...at, filter: { k: 1 }, update: { $set: { a: 1 } } } }],
    ['preview_write', { tool: 'delete_documents', arguments: { ...at, filter: { k: 1 } } }], ['preview_write', { tool: 'import_documents', arguments: { ...at, data: JSON.stringify([{ p: 'x'.repeat(9000) }, { p: 1 }]) } }],
  ];
  for (const max of [5000, 30000]) {
    const lines = mcpLines(calls.map(([n, a]) => [n, { ...a, max_bytes: max }]));
    lines.forEach((l, i) => {
      const { result } = JSON.parse(l);
      assert.ok(!result.isError, result.content[0].text);
      assert.ok(Buffer.byteLength(l) <= max, `${calls[i][0]}: ${Buffer.byteLength(l)} of ${max}`);
      if (max === 5000) assert.equal(result.structuredContent.truncated, true, calls[i][0]);
      if (max === 5000) assert.match(result.structuredContent.reason, /limit/);
    });
  }
  // On by default for MCP; a server can have another default; the CLI has none.
  const all = [['find', { ...at, limit: 500 }]];
  const [byDefault] = mcpLines(all);
  assert.ok(Buffer.byteLength(byDefault) <= 1e6 && Buffer.byteLength(byDefault) > 9e5, String(Buffer.byteLength(byDefault)));
  assert.equal(JSON.parse(byDefault).result.structuredContent.truncated, true);
  assert.ok(Buffer.byteLength(mcpLines(all, ['--max-bytes=9000'])[0]) <= 9000);
  assert.equal(mcp(all, ['--max-bytes', '90000000'])[0].documents.length, 300);
  assert.equal(cli(['find', '--db', name, '--coll', 'c', '--limit', '500']).out.documents.length, 300);
  assert.equal(cli(['preview', '--db', name, '--coll', 'c', '--pipeline', '[{$match:{}},{$sort:{_id:1}}]', '--max-bytes', '9000']).out.stages[1].truncated, true);
  assert.equal(cli(['delete-many', '--db', name, '--coll', 'c', '--all', '--dry-run', '--max-bytes', '5000']).out.truncated, true);
}));

test('size limits have to be clear numbers', () => {
  const at = ['--db', 'd', '--coll', 'c'];
  for (const v of ['1999', '0', 'x', '', '-1', '1e6']) assert.equal(cli(['find', ...at, '--max-bytes', v], { env: NOWHERE }).code, 2, v);
  assert.match(cli(['find', ...at, '--max-bytes', '2000'], { env: NOWHERE }).err.error, CONNECTS);
  assert.match(cli(['delete-many', ...at, '--all', '--allow-writes', '--max-bytes', '5000'], { env: NOWHERE }).err.error, /only goes with --dry-run/);
  for (const v of ['1999', 'x', '']) assert.match(mcpLines([], ['--max-bytes', v], NOWHERE).stderr, /--max-bytes must be/);
  for (const [r, re] of mcp([1999, 0, '1', 'x', 2000, null].map((max_bytes) => ['find', { db: 'd', collection: 'c', max_bytes }]), [], NOWHERE)
    .map((r, i) => [r, [/at least 2000/, /at least 2000/, /at least 2000/, /whole number/, CONNECTS, CONNECTS][i]])) assert.match(r.error, re);
});

// ---------- The change log ----------

const readLog = (home) => fs.readFileSync(path.join(home, 'changes.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('a malformed ObjectId is refused as bad input and never logged', async () => {
  const changes = require('../lib/changes');
  const id = { $oid: 'ada@example.com' };
  assert.throws(() => db.idFilter(id), { userError: true, message: /^This _id is not valid/ });
  const before = fs.existsSync(changes.FILE) ? fs.readFileSync(changes.FILE, 'utf8') : '';
  const added = () => fs.readFileSync(changes.FILE, 'utf8').slice(before.length);
  const track = (note, run) => changes.track({ via: 'mcp', command: 'delete_document', client: {}, args: { database: 'd', collection: 'c' }, note, warn: assert.fail }, run);
  const noDb = { db: () => ({ collection: () => ({}) }) };
  await assert.rejects(track({ id }, () => db.deleteDocument(noDb, 'd', 'c', id)), { userError: true });
  assert.equal(fs.existsSync(changes.FILE) ? added() : '', '', 'a refused id is not a change');
  // Even when a write with such an id gets through, the log leaves it out.
  await track({ id }, async () => ({ deleted: 0 }));
  await track({ id: { $oid: '650000000000000000000001' } }, async () => ({ deleted: 1 }));
  assert.deepEqual(added().trim().split('\n').map((l) => JSON.parse(l).id), ['(not logged)', '650000000000000000000001']);
  fs.writeFileSync(changes.FILE, before);
});

test('every write is logged, without values, ids or secrets', needsDb, () => withDb('log', async (d, name) => {
  const home = fs.mkdtempSync(path.join(HOME, 'log-'));
  const env = { ONELEAF_HOME: path.join(home, 'new', 'folder') };
  const w = '--allow-writes', at = ['--db', name, '--coll', 'c'];
  const run = (args, code = 0, more = {}) => { const r = cli(args, { env: { ...env, ...more.env }, input: more.input }); assert.equal(r.code, code, `${args.join(' ')}: ${r.stderr}`); return r; };
  run(['insert', ...at, '--doc', `{_id: ObjectId("${HEX}"), mail: "SECRETdoc"}`, w]);
  run(['insert', ...at, '--doc', '{_id: "SECRETid@example.com", n: 1}', w]);
  run(['insert', ...at, '--doc', '{_id: "SECRETid@example.com"}', w], 1);
  run(['update', ...at, '--id', HEX, '--doc', '{mail: "SECRETdoc"}', w]);
  run(['update-many', ...at, '--filter', '{$or:[{mail:"SECRETa"},{n:{$gt:0,$ne:777333}}],"a.b":{SECRETkey:1},l:{$in:["SECRETb"]}}', '--update', '{$set:{mail:"SECRETc",o:{SECRETin:1}},$inc:{n:777333}}', w]);
  run(['update-many', ...at, '--all', '--update', '[{$set:{p:"SECRETd"}},{$unset:"q"}]', w]);
  run(['update-many', ...at, '--filter', '{_id:"SECRETid@example.com"}', '--update', '{$inc:{p:1}}', w], 1);
  run(['delete', ...at, '--id', 'SECRETid@example.com', w]);
  run(['delete', ...at, '--id', 'SECRETgone', w], 3);
  run(['import', ...at, '--file', '-', w], 1, { input: `[{"_id":"SECRETe"},{"_id":"SECRETe"}]` });
  run(['aggregate', ...at, '--pipeline', '[{$match:{mail:"SECRETf"}},{$merge:{into:"copy",on:"_id"}}]', w]);
  run(['aggregate', ...at, '--pipeline', '[{$match:{mail:"SECRETf"}},{$out:{db:"' + name + '",coll:"copy"}}]', w]);
  run(['aggregate', ...at, '--pipeline', '[{$match:{mail:"SECRETf"}}]', w]);
  run(['create-index', ...at, '--keys', '{n:1,mail:-1}', w]);
  run(['drop-index', ...at, '--name', 'n_1_mail_-1', w]);
  run(['create-collection', '--db', name, '--coll', 'mongodb://bob:SECRETpw@h/x', w]);
  run(['rename-collection', '--db', name, '--coll', 'mongodb://bob:SECRETpw@h/x', '--to', 'fine', w]);
  run(['drop-collection', '--db', name, '--coll', 'fine', w, '--yes']);
  run(['delete-many', ...at, '--filter', '{}', w], 2);
  run(['delete-many', ...at, '--filter', '{a:1}', '--dry-run']);
  run(['find', ...at]);
  mcp([
    ['insert_document', { db: name, collection: 'm', document: { _id: 'SECRETg', s: 'SECRETh' } }], ['update_documents', { db: name, collection: 'm', filter: { s: 'SECRETh' }, update: { $set: { s: 'SECRETi' } } }],
  ].slice(0, 1), [w], env);
  mcp([['update_documents', { db: name, collection: 'm', filter: '{"s":"SECRETh"}', update: { $set: { s: 'SECRETi' } } }]], [w], env);
  mcp([['preview_write', { tool: 'drop_collection', arguments: { db: name, collection: 'm' } }]], [w], env);

  const file = path.join(env.ONELEAF_HOME, 'changes.log');
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /SECRET|777333|example\.com|mongodb:(?!\/\/<redacted>)/);
  if (process.platform !== 'win32') assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(env.ONELEAF_HOME).mode & 0o777], [0o600, 0o700]);
  const log = readLog(env.ONELEAF_HOME);
  const host = new MongoClient(URI).options.hosts.join(',');
  for (const e of log) {
    assert.ok(Math.abs(Date.now() - Date.parse(e.time)) < 120000);
    assert.deepEqual([e.host, e.db], [host, name]);
  }
  const short = log.map(({ time, host: h, db: n, ...e }) => e);
  const cliC = (command, more) => ({ via: 'cli', command, collection: 'c', ...more });
  assert.deepEqual(short, [
    cliC('insert', { id: HEX, ok: true }),
    cliC('insert', { id: '(not logged)', ok: true }),
    cliC('insert', { ok: false, error: { type: 'MongoServerError', code: 11000 } }),
    cliC('update', { id: HEX, ok: true, matched: 1, modified: 1 }),
    cliC('update-many', { filter: ['$or', 'mail', 'n $gt', 'n $ne', 'a.b', 'l $in'], update: ['$set mail', '$set o', '$inc n'], ok: true, matched: 0, modified: 0 }),
    cliC('update-many', { all: true, update: ['$set p', '$unset'], ok: true, matched: 2, modified: 2 }),
    cliC('update-many', { filter: ['_id'], update: ['$inc p'], ok: false, error: { type: 'MongoServerError', code: 14 } }),
    cliC('delete', { id: '(not logged)', ok: true, deleted: 1 }),
    cliC('import', { ok: false, inserted: 1, failed: 1 }),
    cliC('aggregate', { stage: '$merge', to: 'copy', ok: true }),
    cliC('aggregate', { stage: '$out', toDb: name, to: 'copy', ok: true }),
    cliC('create-index', { keys: ['n', 'mail'], index: 'n_1_mail_-1', ok: true }),
    cliC('drop-index', { index: 'n_1_mail_-1', ok: true }),
    { via: 'cli', command: 'create-collection', collection: 'mongodb://<redacted>', ok: true }, // the name was a misplaced connection string
    { via: 'cli', command: 'rename-collection', collection: 'mongodb://<redacted>', to: 'fine', ok: true },
    { via: 'cli', command: 'drop-collection', collection: 'fine', ok: true },
    { via: 'mcp', command: 'insert_document', collection: 'm', id: '(not logged)', ok: true },
    { via: 'mcp', command: 'update_documents', collection: 'm', filter: ['s'], update: ['$set s'], ok: true, matched: 1, modified: 1 },
  ]);

  // Reading it: newest first, without a connection, and over MCP only what was done on the same server.
  const shown = cli(['log', '--limit', '2'], { env: { ...env, ONELEAF_URI: '' } });
  assert.deepEqual([shown.code, shown.out], [0, [log.at(-1), log.at(-2)]]);
  fs.appendFileSync(file, JSON.stringify({ time: 'x', host: 'elsewhere:1', ok: true }) + '\n{"half');
  assert.deepEqual(mcp([['list_changes', { limit: 3 }]], [], env)[0].changes, log.slice(-3).reverse());
  assert.equal(cli(['log'], { env }).out.length, 19);
  // The next line isn't spoiled by the half one.
  run(['delete-many', ...at, '--filter', '{a:1}', w]);
  assert.equal(cli(['log'], { env }).out[0].command, 'delete-many');

  // Turned off.
  const size = fs.statSync(file).size;
  for (const v of ['1', 'true', 'please']) run(['delete-many', ...at, '--filter', '{a:1}', w], 0, { env: { ONELEAF_NO_LOG: v } });
  assert.equal(fs.statSync(file).size, size + 0);
  run(['delete-many', ...at, '--filter', '{a:1}', w], 0, { env: { ONELEAF_NO_LOG: 'false' } });
  assert.ok(fs.statSync(file).size > size);
}));

test('a log that cannot be written never makes a change look failed', needsDb, () => withDb('nolog', async (d, name) => {
  const file = path.join(HOME, 'a-file');
  fs.writeFileSync(file, 'x');
  const env = { ONELEAF_HOME: file };
  const r = cli(['insert', '--db', name, '--coll', 'c', '--doc', '{_id:1}', '--allow-writes'], { env });
  assert.deepEqual([r.code, r.out], [0, { insertedId: 1 }]);
  assert.match(r.err.warning, /could not be added to the change log/);
  const lines = mcpLines([['insert_document', { db: name, collection: 'c', document: { _id: 2 } }]], ['--allow-writes'], env);
  assert.deepEqual(JSON.parse(lines[0]).result.structuredContent, { insertedId: 2 });
  assert.match(lines.stderr, /could not be added to the change log/);
  assert.equal(await d.collection('c').countDocuments(), 2);
}));

test('credentials never reach the log, however the connection string is written', async () => {
  const { hostOf } = require('../lib/changes');
  for (const uri of ['mongodb://bob:s3cret@h:1,g:2/x?replicaSet=r', 'mongodb://bob%40s3cret:s3cret%2F@h:1,g:2/', 'mongodb://h:1,g:2/?proxyHost=p&proxyUsername=u&proxyPassword=s3cret', 'mongodb://s3cret:@h:1,g:2/']) {
    assert.equal(hostOf(new MongoClient(uri)), 'h:1,g:2');
  }
  assert.equal(hostOf(new MongoClient('mongodb+srv://bob:s3cret@cluster.example.com/x')), 'cluster.example.com');
});

test('several processes can add to the log at once, also while it starts a new file', { timeout: 60000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(HOME, 'many-'));
  const file = path.join(home, 'changes.log');
  const { MAX_SIZE } = require('../lib/changes');
  // Nearly full, so that the new file is started while all of them write. Also a lock that a killed process left behind.
  const filler = JSON.stringify({ time: 'old', pad: 'x'.repeat(1000) }) + '\n';
  fs.writeFileSync(file, filler.repeat(Math.floor(MAX_SIZE / filler.length) - 10));
  fs.writeFileSync(file + '.lock', '');
  fs.utimesSync(file + '.lock', new Date(0), new Date(0));
  const script = `const { track } = require(process.argv[1]);
    (async () => { for (let i = 0; i < 100; i++) await track({ via: 'cli', command: 'delete-many', client: {}, note: {}, warn: (m) => { throw new Error(m); },
      args: { database: process.argv[2], collection: 'c' + i, filter: { ['f'.repeat(150)]: 1 } } }, async () => ({ deleted: i })); })();`;
  const results = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script, require.resolve('../lib/changes'), name], { env: { PATH: process.env.PATH, ONELEAF_HOME: home } });
    t.after(() => child.kill('SIGKILL'));
    let err = '';
    child.stderr.on('data', (x) => { err += x; });
    child.on('close', (code) => resolve([code, err]));
  })));
  assert.deepEqual(results, Array(6).fill([0, '']));
  const lines = [file + '.1', file].flatMap((f) => fs.readFileSync(f, 'utf8').trimEnd().split('\n')).map((l) => JSON.parse(l)).filter((e) => e.time !== 'old');
  assert.equal(lines.length, 600);
  assert.equal(new Set(lines.map((e) => e.db + e.collection)).size, 600);
  assert.ok(fs.statSync(file).size < MAX_SIZE && fs.statSync(file + '.1').size <= MAX_SIZE);
  assert.deepEqual(fs.readdirSync(home).sort(), ['changes.log', 'changes.log.1']);
  const all = cli(['log', '--limit', '700'], { env: { ONELEAF_HOME: home } }).out;
  assert.equal(all.filter((e) => e.time !== 'old').length, 600, 'both files are read');
});

// ---------- Index suggestions ----------

test('index suggestions follow the equality, sort, range rule', () => {
  const want = (filter, sort = {}) => { const w = wanted([db.parseObject(filter, 'filter')], sort); return w && [w.equal.join(), w.sort.map(([k]) => k).join(), w.range.join()]; };
  assert.deepEqual(want('{r:{$gt:1},a:1,b:{$eq:2},c:{$in:[1]}}', { s: -1 }), ['a,b,c', 's', 'r']);
  assert.deepEqual(want('{$and:[{a:1},{b:{$lt:3}}]}', { a: 1 }), ['a', '', 'b']);
  assert.deepEqual(want('{a:{$in:[1,2]},b:1}', { s: 1 }), ['b,a', 's', '']);
  assert.deepEqual(want({ a: { $in: Array.from({ length: 300 }, (_, i) => i) } }, { s: 1 }), ['', 's', 'a']);
  assert.deepEqual(want('{a:null,b:{x:1}}'), ['a,b', '', '']);
  for (const f of ['{$where:"1"}', '{$or:[{a:1},{b:1}]}', '{$expr:{$eq:["$a","$b"]}}', '{a:{$ne:1}}', '{a:{$nin:[1]},b:{$not:{$gt:1}}}', '{a:{$exists:true}}', '{a:{$regex:"x"}}', '{a:{$regex:"^x",$options:"i"}}',
    '{a:{$in:[{$regularExpression:{pattern:"x",options:""}}]}}', '{a:[1,2]}', '{a:{$elemMatch:{b:1}}}', '{"a.0":1}', '{"__proto__":1}', '{"$comment":"x"}', '{}']) assert.deepEqual(want(f), ['', '', ''], f);
  for (const f of ['{$text:{$search:"x"}}', '{a:{$near:[1,2]},b:1}', '{_id:5,a:1}']) assert.equal(want(f), null, f);
  for (const s of [{ $natural: 1 }, { x: { $meta: 'textScore' } }, { 'a.0': 1 }]) assert.equal(want('{a:1}', s), null);
  for (const p of ['^abc', '^a b', '^abc.*', '^ab[cd]']) assert.ok(isPrefix(p), p);
  for (const p of ['abc', '^', '^a*', '^ab?c', '^a{0}', '^a|b', '^.*x', '^(a)', '^[ab]']) assert.ok(!isPrefix(p), p);
});

test('a suggested index can be created as it says, and the query then uses it', needsDb, () => withDb('suggest', async (d, base, client) => {
  // Awkward names too: quotes, spaces, a dollar sign, a leading dash.
  const coll = `--it's "%HOME" \`x\`; é`;
  const name = `${base}`;
  const c = d.collection(coll);
  await c.insertMany(Array.from({ length: 3000 }, (_, i) => ({
    _id: i, city: `c${i % 100}`, status: i % 2 ? 'open' : 'paid', n: i, tags: [i, i + 1], more: [i], sub: { 'k': i % 50, list: [{ q: i % 300, r: i % 7 }] },
    "it's a \"field\"": i % 200, 'pri$ce': i % 150, 'sp ace': { 'x y': i % 120 }, at: new Date(i * 1000), name: `name${i}`, flag: true,
  })));
  const bin = path.join(HOME, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'oneleaf'), `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 });
  const at = [`--db=${name}`, `--coll=${coll}`];
  const explain = (args) => {
    const r = cli(['explain', ...at, ...args]);
    assert.equal(r.code, 0, r.stderr);
    return r.out;
  };

  const good = [
    [{ filter: { city: 'c5' } }, { city: 1 }],
    [{ filter: { n: { $gt: 2990 }, status: 'open' }, sort: { at: -1 } }, { status: 1, at: -1, n: 1 }],
    [{ filter: { city: { $in: ['c1', 'c2'] }, status: 'open' }, sort: { n: 1 } }, { status: 1, city: 1, n: 1 }],
    [{ filter: {}, sort: { name: 1 } }, { name: 1 }],
    [{ filter: { name: { $regularExpression: { pattern: '^name299', options: '' } } } }, { name: 1 }],
    [{ filter: { "it's a \"field\"": 7 } }, { "it's a \"field\"": 1 }],
    [{ filter: { 'pri$ce': 7 } }, { 'pri$ce': 1 }],
    [{ filter: { 'sp ace.x y': 7 }, sort: { n: -1 } }, { 'sp ace.x y': 1, n: -1 }],
    [{ filter: { tags: 7, more: 7 } }, { tags: 1 }], // two arrays can't be in one index
    [{ filter: { 'sub.list.q': 7, 'sub.list.r': 0 } }, { 'sub.list.q': 1, 'sub.list.r': 1 }], // but two fields of the same array can
    [{ filter: { city: 'c5', tags: { $gt: 5 } }, sort: { tags: 1 } }, { city: 1, tags: 1 }], // an array can't serve this sort
    [{ filter: { city: 'c5', status: { $ne: 'x' }, $or: [{ n: 5 }, { name: 'x' }] } }, { city: 1 }],
    [{ pipeline: [{ $match: { city: 'c5' } }, { $match: { n: { $gt: 5 } } }, { $sort: { at: 1 } }, { $limit: 5 }] }, { city: 1, at: 1, n: 1 }],
    [{ pipeline: [{ $match: { city: 'c5' } }, { $group: { _id: '$status', n: { $sum: 1 } } }] }, { city: 1 }],
    [{ pipeline: [{ $sort: { at: -1 } }, { $limit: 3 }] }, { at: -1 }],
  ];
  for (const [query, keys] of good) {
    const args = Object.entries(query).flatMap(([k, v]) => [`--${k}`, JSON.stringify(v)]);
    const label = JSON.stringify(query);
    const { suggestion, summary } = explain(args);
    assert.ok(suggestion, `${label}: ${JSON.stringify(summary)}`);
    assert.equal(JSON.stringify(suggestion.keys), JSON.stringify(keys), label);
    assert.match(suggestion.caveat, /insert, update and delete/);
    assert.equal((await c.indexes()).length, 1, 'explain creates nothing');
    assert.deepEqual(mcp([['explain_query', { db: name, collection: coll, ...query }]])[0].suggestion, suggestion);
    // The command as it stands, in a shell.
    const made = spawnSync('sh', ['-c', suggestion.command], { env: { PATH: `${bin}:${process.env.PATH}`, ONELEAF_HOME: HOME, ONELEAF_URI: URI, HOME: '/nowhere' }, encoding: 'utf8' });
    assert.equal(made.status, 0, `${suggestion.command}: ${made.stderr}`);
    const index = JSON.parse(made.stdout).name;
    assert.equal(JSON.stringify((await c.indexes()).find((i) => i.name === index).key), JSON.stringify(keys));
    const after = explain(args);
    assert.deepEqual(after.summary.indexes, [index], label);
    assert.equal(after.summary.collectionScan, false, label);
    const sorts = !/tags/.test(label);
    if (sorts) assert.ok(!after.summary.stages.includes('SORT'), `${label}: ${after.summary.stages}`);
    assert.equal(after.suggestion, undefined, `${label}: nothing more to suggest`);
    // And with the arguments for the MCP tool.
    await c.dropIndexes();
    assert.deepEqual(mcp([[suggestion.mcp.tool, suggestion.mcp.arguments]], ['--allow-writes'])[0], { name: index });
    await c.dropIndexes();
  }

  // An index that finds far too much.
  await c.createIndex({ status: 1 });
  const wasteful = await db.explain(client, name, coll, { filter: { status: 'open', city: 'c5' } });
  assert.deepEqual([wasteful.summary.indexes, wasteful.summary.docsExamined], [['status_1'], 1500]);
  const { suggestIndex } = require('../lib/suggest');
  const ask = async (opts, on = coll) => suggestIndex(client, name, on, opts, (await db.explain(client, name, on, opts)).summary);
  const better = await ask({ filter: { status: 'open', city: 'c5' } });
  assert.deepEqual(better.keys, { status: 1, city: 1 });
  assert.match(better.reason, /not specific enough/);
  await c.dropIndexes();

  // Nothing to say.
  const quiet = [
    { filter: {} }, { filter: { status: 'open' } }, { filter: { flag: true } }, { filter: { $where: 'this.n == 5' } }, { filter: { $or: [{ n: 5 }, { city: 'c5' }] } }, { filter: { name: { $regex: '99$' } } },
    { filter: { $expr: { $eq: ['$n', 5] } } }, { filter: { n: { $ne: 5 } } }, { filter: { nope: { $exists: true } } }, { filter: { _id: { $gt: 5 }, n: { $lt: 10 } }, sort: { _id: 1 } },
    { filter: { city: 'c5' }, sort: { $natural: 1 } }, { pipeline: [{ $group: { _id: '$city' } }] }, { pipeline: [{ $match: { status: 'open' } }, { $group: { _id: '$city' } }] }, { pipeline: [{ $set: { x: 1 } }, { $match: { x: 1, city: 'c5' } }] },
  ];
  for (const q of quiet) assert.equal(await ask(q), null, JSON.stringify(q));
  // An index that is there already, in any order that serves, also one with more fields or that is hidden.
  for (const [keys, opts, q] of [
    [{ status: 1, city: 1, n: 1 }, {}, { filter: { city: 'c5', status: 'open' }, sort: { n: -1 } }], [{ city: 1, zip: 1 }, { hidden: true }, { filter: { city: 'c5' } }],
    [{ city: 1 }, { partialFilterExpression: { n: { $gt: 5000 } } }, { filter: { city: 'c5' } }],
  ]) {
    await c.createIndex(keys, opts);
    assert.equal(await ask(q), null, JSON.stringify(keys));
    await c.dropIndexes();
  }
  await d.createCollection('view', { viewOn: coll, pipeline: [] });
  assert.equal(await ask({ filter: { city: 'c5' } }, 'view'), null);
  await d.collection('tiny').insertMany(Array.from({ length: 100 }, (_, i) => ({ n: i })));
  assert.equal(await ask({ filter: { n: 5 }, sort: { x: 1 } }, 'tiny'), null);
  assert.equal(await ask({ filter: { n: 5 } }, 'missing'), null);
}));
