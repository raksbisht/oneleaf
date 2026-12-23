'use strict';
// Checks that need no MongoDB, plus a few that do (set ONELEAF_TEST_URI).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
process.env.ONELEAF_HOME = path.join(os.tmpdir(), 'oneleaf-dbtest-' + process.pid);
const db = require('../lib/db');

const URI = process.env.ONELEAF_TEST_URI;
const OID = '650000000000000000000001';

test('shell-style queries never change the text inside strings', () => {
  const same = (input, expected) => assert.deepEqual(db.parseQuery(input), expected, input);
  same('{a: "x,}"}', { a: 'x,}' });
  same('{a: "see, b: c"}', { a: 'see, b: c' });
  same(`{a: "it's, ok's"}`, { a: "it's, ok's" });
  same(`{url: 'http://x/{a: 1}', b: 'say "hi"',}`, { url: 'http://x/{a: 1}', b: 'say "hi"' });
  same(`{a: 'it\\'s', re: '^\\d+'}`, { a: "it's", re: '^\\d+' });
  same(`{a: 'ObjectId("${OID}")'}`, { a: `ObjectId("${OID}")` });
  assert.equal(db.parseQuery(`{_id: ObjectId('${OID}')}`)._id.toHexString(), OID);
  assert.equal(db.parseQuery('{d: {$gte: ISODate("2025-01-01")}}').d.$gte.toISOString(), '2025-01-01T00:00:00.000Z');
  assert.throws(() => db.parseQuery('{nope'), /valid JSON/);
});

// A sharded collection can hold the same _id on several shards; deleteOne then deletes them all.
test('a single-document change is refused when several documents have the _id', async () => {
  const { BSON } = require('mongodb');
  const wrote = [];
  const client = (docs) => ({ db: () => ({ collection: () => ({
    findOne: async () => docs[0] || null,
    find: (_, opts = {}) => ({ limit: (n) => ({ toArray: async () => docs.slice(0, n).map((d) => (opts.raw ? Buffer.from(BSON.serialize(d)) : d)) }) }),
    deleteOne: async () => { wrote.push('delete'); return { deletedCount: docs.length }; },
    replaceOne: async () => { wrote.push('replace'); return { matchedCount: 1, modifiedCount: 1 }; },
  }) }) });
  const two = client([{ _id: 1, k: -5 }, { _id: 1, k: 5 }]), one = client([{ _id: 1, k: 5 }]), none = client([]);
  const several = { userError: true, message: /More than one document has this _id/ };
  await assert.rejects(db.deleteDocument(two, 'd', 'c', 1), several);
  await assert.rejects(db.replaceDocument(two, 'd', 'c', 1, '{k: 6}'), several);
  assert.deepEqual(wrote, []);
  assert.deepEqual(await db.deleteDocument(one, 'd', 'c', 1), { deleted: 1 });
  assert.deepEqual(await db.deleteDocument(none, 'd', 'c', 1), { deleted: 0 });
  assert.deepEqual(await db.replaceDocument(one, 'd', 'c', 1, '{k: 6}'), { matched: 1, modified: 1 });
});

test('replace with the original refuses a document that changed since', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const { BSON } = require('mongodb');
  const client = await db.connect(URI);
  const name = `oneleaf_staletest_${process.pid}`;
  const c = client.db(name).collection('c');
  // As the browser sends it: read from the reply, then written as JSON again.
  const opened = async (id) => JSON.stringify(JSON.parse(JSON.stringify((await db.find(client, name, 'c', { filter: { _id: id } })).documents[0])));
  try {
    await c.insertOne({ _id: 1, a: 1, b: 1 });
    const old = await opened(1), edit = JSON.stringify({ ...JSON.parse(old), a: 2 });
    await c.updateOne({ _id: 1 }, { $set: { b: 'merged' } });
    await assert.rejects(db.replaceDocument(client, name, 'c', 1, edit, { expected: old }), { userError: true, changed: true, message: /changed since you opened it/ });
    assert.deepEqual(await c.findOne({ _id: 1 }), { _id: 1, a: 1, b: 'merged' });
    await db.replaceDocument(client, name, 'c', 1, edit); // without the original it is replaced, as before
    assert.deepEqual(await c.findOne({ _id: 1 }), { _id: 1, a: 2, b: 1 });

    // Whatever the document holds, an unchanged one can be saved.
    const { Double, Int32, Long, BSONSymbol, BSONRegExp, Decimal128, Code, Timestamp, Binary, DBRef, ObjectId, MinKey } = BSON;
    await c.insertMany([
      { _id: 2, z: 1, 10: 'x', 2: 'y', a: { b: 1, 1: 2 }, nan: NaN, inf: -Infinity, zero: new Double(-0), one: new Double(1), tiny: 0.1 + 0.2, huge: 1e300,
        int: new Int32(5), long: Long.fromNumber(5), big: Long.fromString('9007199254740993'), bigDouble: new Double(1e17), date: new Date(0), old: new Date(-1e14), none: null },
      { _id: 3, sym: new BSONSymbol('s'), re: new BSONRegExp('(?i)a', 's'), dec: Decimal128.fromString('1.10'), code: new Code('f()', { n: Long.fromNumber(5) }),
        ts: new Timestamp({ t: 1, i: 2 }), bin: new Binary(Buffer.from('hi')), ref: new DBRef('x', new ObjectId(), 'd', { n: new Double(1) }), min: new MinKey(), text: 'é\u2028"\\\n' },
      { _id: 4, list: Array.from({ length: 200000 }, (_, i) => ({ i, d: i / 7 })) },
    ]);
    // A date outside JavaScript's range: MongoDB can make one, the driver can't.
    await c.aggregate([{ $match: { _id: 1 } }, { $project: { _id: { $literal: 5 }, far: { $add: [new Date(8.64e15), 1000] } } }, { $merge: 'c' }]).toArray();
    for (const id of [2, 3, 4, 5]) {
      const text = await opened(id);
      const next = JSON.stringify({ _id: id, touched: true, z: JSON.parse(text).z });
      assert.equal((await db.replaceDocument(client, name, 'c', id, next, { expected: text })).matched, 1, `document ${id}`);
    }
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('64-bit integers beyond 2^53 survive a round trip', () => {
  const plain = { n: { $numberLong: '9007199254740993' }, list: [{ $numberLong: '-9007199254740993' }], small: 5 };
  assert.deepEqual(db.toPlain(db.parseQuery(JSON.stringify(plain))), plain);
  assert.deepEqual(db.toPlain(db.parseQuery('{n: {$numberLong: "7"}}')), { n: 7 });
});

test('a __proto__ CSV column does not touch Object.prototype', () => {
  db.parseImport('__proto__.polluted,b\n1,2\n', 'csv');
  assert.equal({}.polluted, undefined);
  assert.deepEqual(db.parseImport('a.b,c\n1,x\n', 'csv'), [{ a: { b: 1 }, c: 'x' }]);
});

test('the web server survives a malformed request path', async () => {
  const web = require('../lib/web');
  const { server, port } = await web.start(['--no-open', '--port', String(20000 + Math.floor(Math.random() * 12000))]);
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  try {
    assert.equal(await get('//'), 400);
    assert.equal(await get('/'), 200);
  } finally {
    server.close();
  }
});

test('ids and explain against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_dbtest_${process.pid}`;
  try {
    await db.insertDocument(client, name, 'c', '{_id: "a", n: {$numberLong: "9007199254740993"}}');
    assert.equal((await db.deleteDocument(client, name, 'c', { $gt: '' })).deleted, 0, 'an operator is not an id');
    const doc = await db.getDocument(client, name, 'c', '"a"');
    await db.replaceDocument(client, name, 'c', '"a"', JSON.stringify(doc));
    assert.deepEqual(await db.getDocument(client, name, 'c', '"a"'), { _id: 'a', n: { $numberLong: '9007199254740993' } });
    const ex = await db.explain(client, name, 'c', { pipeline: '[{$group: {_id: "$n", t: {$sum: 1}}}]' });
    assert.ok(ex.summary.stages.length && ex.summary.stages.every((s) => /^[A-Z]/.test(s)), ex.summary.stages.join());
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('saved connections never hold a secret', () => {
  const fs = require('node:fs');
  const store = require('../lib/store');
  const uri = 'mongodb://u:pw1@h/app?tls=true&TLSCertificateKeyFilePassword=pw2&proxyPassword=p%26w3'
    + '&authMechanismProperties=SERVICE_NAME:x,AWS_SESSION_TOKEN:pw4';
  const saved = store.add('all', uri);
  const file = () => fs.readFileSync(store.FILE, 'utf8');
  assert.doesNotMatch(file(), /pw\d|p%26w3/);
  assert.deepEqual(saved.secrets, ['tlsCertificateKeyFilePassword', 'proxyPassword', 'AWS_SESSION_TOKEN']);
  const back = new URL(store.resolve(saved.id, 'pw1', { tlsCertificateKeyFilePassword: 'pw2', proxyPassword: 'p&w3', AWS_SESSION_TOKEN: 'pw4' }));
  assert.equal(back.password, 'pw1');
  assert.equal(back.pathname, '/app');
  assert.deepEqual(Object.fromEntries(back.searchParams), {
    tls: 'true', tlsCertificateKeyFilePassword: 'pw2', proxyPassword: 'p&w3',
    authMechanismProperties: 'SERVICE_NAME:x,AWS_SESSION_TOKEN:pw4',
  });
  // A file written by an older version is cleaned as soon as it is read.
  fs.writeFileSync(store.FILE, JSON.stringify({ connections: [{ id: '1', name: 'old', uri: 'mongodb://h/?proxyPassword=pw9' }] }));
  assert.deepEqual(store.list()[0].secrets, ['proxyPassword']);
  assert.doesNotMatch(file(), /pw9/);
  assert.equal(store.resolve('1', '', { proxyPassword: 'z' }), 'mongodb://h/?proxyPassword=z');
});

test('--host 0.0.0.0 answers to this computer\'s IPs, not to host names', async (t) => {
  const ip = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal);
  if (!ip) return t.skip('no network address');
  const { server, port } = await require('../lib/web').start(['--no-open', '--host', '0.0.0.0', '--port', String(20000 + Math.floor(Math.random() * 12000))]);
  const get = (host) => new Promise((resolve, reject) => {
    http.get({ host: ip.address, port, headers: { Host: `${host}:${port}` } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  try {
    assert.equal(await get(ip.address), 200);
    assert.equal(await get('evil.example'), 421);
  } finally {
    server.close();
  }
});

test('number types and views against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_numtest_${process.pid}`;
  const types = async () => (await client.db(name).collection('c').aggregate([{ $project: {
    _id: 0, d: { $type: '$d' }, l: { $type: '$l' }, i: { $type: '$i' }, s: { $type: '$s.d' }, a: { $type: { $first: '$a' } },
  } }]).toArray())[0];
  try {
    await db.insertDocument(client, name, 'c', `{_id: 1, d: {$numberDouble: "1.0"}, l: {$numberLong: "5"}, i: 5,
      s: {d: {$numberDouble: "2.0"}}, a: [{$numberDouble: "3.0"}]}`);
    const expected = { d: 'double', l: 'long', i: 'int', s: 'double', a: 'double' };
    assert.deepEqual(await types(), expected);
    const doc = await db.getDocument(client, name, 'c', 1);
    assert.deepEqual(doc, { _id: 1, d: 1, l: 5, i: 5, s: { d: 2 }, a: [3] });
    await db.replaceDocument(client, name, 'c', 1, JSON.stringify({ ...doc, d: 7, added: 1 }));
    assert.deepEqual(await types(), expected);
    assert.equal((await db.getDocument(client, name, 'c', 1)).d, 7);
    await db.replaceDocument(client, name, 'c', 1, '{d: {$numberInt: "7"}}');
    assert.equal((await types()).d, 'int', 'an explicit type wins');
    assert.deepEqual(await db.createIndex(client, name, 'c', '{d: {$numberInt: "1"}}'), { name: 'd_1' });

    await client.db(name).createCollection('v', { viewOn: 'c', pipeline: [] });
    assert.deepEqual(await db.stats(client, name, 'v'), { collection: 'v', database: name, count: 1, view: true, indexes: [] });
    assert.deepEqual(await db.listIndexes(client, name, 'v'), []);
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('input that is not an object, or has an unreadable date, is refused', () => {
  for (const bad of ['5', 'null', '[]', '"x"']) assert.throws(() => db.parseObject(bad, 'filter'), { userError: true }, bad);
  assert.deepEqual(db.parseObject('', 'filter'), {});
  assert.throws(() => db.parseQuery('{a: ISODate("garbage")}'), /date/);
  assert.throws(() => db.parseImport('[{"a":{"$date":"zz"}}]', 'json'), /Document 1 .*date/);
  assert.throws(() => db.parseImport('[{"_id":{"$oid":"zz"}}]', 'json'), { userError: true });
  assert.deepEqual(db.parseImport('{\n "a": 1\n}', 'json'), [{ a: 1 }]);
  assert.deepEqual(db.parseImport('{"a":1}\n{"a":2}\n', 'json'), [{ a: 1 }, { a: 2 }]);
});

test('bad filters and _id changes against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_badtest_${process.pid}`;
  try {
    await db.insertDocument(client, name, 'c', '{_id: 1, a: 1}');
    for (const o of [{ filter: '5' }, { filter: 'null' }, { sort: 'null' }, { projection: '[]' }]) {
      await assert.rejects(db.find(client, name, 'c', o), { userError: true });
    }
    await assert.rejects(db.replaceDocument(client, name, 'c', 1, '{_id: 2, a: 9}'), /_id can't be changed/);
    await db.replaceDocument(client, name, 'c', 1, '{_id: 1, a: 9}');
    assert.deepEqual(await db.getDocument(client, name, 'c', 1), { _id: 1, a: 9 });
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('large integers written as plain digits are never rounded', () => {
  const big = '9007199254740993';
  const text = (v) => JSON.stringify(db.toPlain(v));
  assert.equal(text(db.parseQuery(`{n: ${big}, s: "${big} \\" ${big}", d: 1.5}`)), `{"n":{"$numberLong":"${big}"},"s":"${big} \\" ${big}","d":1.5}`);
  assert.equal(text(db.parseImport(`[{"n":-${big}}]`)[0]), `{"n":{"$numberLong":"-${big}"}}`);
  assert.equal(text(db.parseImport(`{"n":${big}}\n{"n":1}`)[0]), `{"n":{"$numberLong":"${big}"}}`);
  assert.deepEqual(db.parseQuery('{"a": 1e20, "b": 99999999999999999999, "c": 9007199254740991}'), { a: 1e20, b: 1e20, c: 9007199254740991 });
});

test('CSV: stray quotes and impossible dates stay text', () => {
  assert.deepEqual(db.parseImport('name,n\n5" pipe,10\n6 pipe,2\n', 'csv'), [{ name: '5" pipe', n: 10 }, { name: '6 pipe', n: 2 }]);
  assert.deepEqual(db.parseImport('a,b\n"x, ""y""\nz",1\n"",2\n', 'csv'), [{ a: 'x, "y"\nz', b: 1 }, { b: 2 }]);
  assert.throws(() => db.parseImport('a,b\n"x,1\ny,2\n', 'csv'), /never closed/);
  const [bad, good] = db.parseImport('d,n\n0000-00-00T00:00:00Z,1\n2025-01-01T00:00:00Z,2\n', 'csv');
  assert.equal(bad.d, '0000-00-00T00:00:00Z');
  assert.ok(good.d instanceof Date);
});

test('a bad saved connection or a failed cleanup does not hide the others', (t) => {
  const fs = require('node:fs');
  const store = require('../lib/store');
  const good = { id: 'g', name: 'good', uri: 'mongodb://good/' };
  const put = (connections) => fs.writeFileSync(store.FILE, JSON.stringify({ connections }));
  fs.mkdirSync(path.dirname(store.FILE), { recursive: true });
  put([null, { id: 'b', name: 'no uri' }, good]);
  assert.deepEqual(store.list().map((c) => c.id), ['g']);
  store.add('new', 'mongodb://new/');
  assert.deepEqual(store.list().map((c) => c.name), ['new', 'good']);
  put([good, { id: 'o', name: 'old', uri: 'mongodb://h/?proxyPassword=pw' }]);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('no'); }); // makes the write fail
  assert.deepEqual(store.list().map((c) => c.id), ['g', 'o']);
  assert.equal(rename.mock.callCount(), 1);
});

test('schema analysis against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_schematest_${process.pid}`;
  try {
    await db.importDocs(client, name, 'c', JSON.stringify([
      { _id: 1, n: 5, s: 'a', at: { $date: '2025-01-01T00:00:00Z' }, sub: { x: true }, tags: ['p', 'q'], items: [{ sku: 1 }, { sku: 2 }] },
      { _id: 2, n: { $numberDouble: '5.0' }, s: 'a', at: { $date: '2025-02-01T00:00:00Z' }, tags: [] },
      { _id: 3, n: 'five', s: 'b', big: { $numberLong: '9007199254740993' } },
      { _id: 4, n: null, s: 'x'.repeat(150), sub: null },
    ]));
    const r = await db.analyzeSchema(client, name, 'c');
    const f = Object.fromEntries(r.fields.map((x) => [x.path, x]));
    assert.equal(r.sampled, 4);
    assert.equal(r.truncated, undefined);
    assert.deepEqual(Object.keys(f).sort(), ['_id', 'at', 'big', 'items', 'items[]', 'items[].sku', 'n', 's', 'sub', 'sub.x', 'tags', 'tags[]']);
    assert.deepEqual(f.n.types.map((t) => t.type).sort(), ['double', 'int', 'null', 'string']);
    assert.deepEqual(f.n.values[0].count, 2, '5 and 5.0 are the same value');
    assert.deepEqual([f.n.percent, f.sub.percent, f['sub.x'].percent, f.big.percent], [100, 50, 25, 25]);
    assert.deepEqual(f._id.numbers, { min: 1, max: 4 });
    assert.deepEqual(f.at.dates, { min: { $date: '2025-01-01T00:00:00Z' }, max: { $date: '2025-02-01T00:00:00Z' } });
    assert.deepEqual(f.big.values, [{ value: { $numberLong: '9007199254740993' }, count: 1 }]);
    assert.deepEqual(f.tags.length, { min: 0, max: 2 });
    assert.deepEqual([f['items[].sku'].documents, f['items[].sku'].types[0].count], [1, 2]);
    assert.deepEqual([f.s.values[0], f.s.distinct], [{ value: 'a', count: 2 }, 3]);
    assert.ok(f.s.values.some((v) => v.value === `${'x'.repeat(100)}…`));
    const paths = r.fields.map((x) => x.path);
    assert.equal(paths.indexOf('sub.x'), paths.indexOf('sub') + 1, 'nested fields follow their parent');

    assert.equal((await db.analyzeSchema(client, name, 'c', { filter: '{s: "a"}' })).sampled, 2);
    assert.equal((await db.analyzeSchema(client, name, 'c', { sample: 3 })).sampled, 3);
    assert.deepEqual(await db.analyzeSchema(client, name, 'nope'), { sampled: 0, fields: [] });
    await assert.rejects(db.analyzeSchema(client, name, 'c', { filter: '[]' }), { userError: true });

    const wide = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`k${i}`, i]));
    await db.insertDocument(client, name, 'wide', JSON.stringify(wide));
    const w = await db.analyzeSchema(client, name, 'wide');
    assert.deepEqual([w.fields.length, w.truncated], [1000, true]);
    await db.importDocs(client, name, 'many', JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ v: `v${i}` }))));
    const v = (await db.analyzeSchema(client, name, 'many')).fields.find((x) => x.path === 'v');
    assert.deepEqual([v.distinct, v.distinctMore], [300, true]);
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('pipeline preview against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_previewtest_${process.pid}`;
  try {
    await db.importDocs(client, name, 'c', JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ _id: i, g: i % 3, s: `v${i}` }))));
    const preview = (pipeline, opts) => db.previewPipeline(client, name, 'c', pipeline, opts);
    const r = await preview('[{$match: {g: {$gt: 0}}}, {$sort: {_id: -1}}, {$group: {_id: "$g", n: {$sum: 1}}}, {$match: {n: 99}}]', { limit: 2 });
    assert.deepEqual(r.stages.map((s) => [s.stage, s.count, s.documents.length]), [['$match', 20, 2], ['$sort', 20, 2], ['$group', 2, 2], ['$match', 0, 0]]);
    assert.equal(r.stages[1].documents[0]._id, 29);
    assert.deepEqual(r.stages[0].definition, { $match: { g: { $gt: 0 } } });
    assert.equal(r.notRun, undefined);

    const failed = await preview('[{$match: {}}, {$project: {x: {$toInt: "$s"}}}, {$limit: 1}]');
    assert.equal(failed.stages.length, 2);
    assert.match(failed.stages[1].error, /v0|parse/i);
    assert.equal(failed.notRun, 1);

    for (const write of ['{$out: "copy"}', `{$merge: {into: "copy"}}`]) {
      const w = await preview(`[{$match: {}}, ${write}]`);
      assert.deepEqual([w.stages[1].writes, w.stages[1].documents], [true, undefined]);
      assert.deepEqual((await preview(`[${write}, {$match: {}}]`)).notRun, 1);
    }
    assert.deepEqual((await client.db(name).listCollections().toArray()).map((c) => c.name), ['c'], 'a preview writes nothing');

    const many = await preview('[{$unwind: {path: "$x", preserveNullAndEmptyArrays: true}}, {$addFields: {l: {$range: [0, 400]}}}, {$unwind: "$l"}]');
    assert.deepEqual([many.stages[2].count, many.stages[2].countMore], [10000, true]);
    await assert.rejects(preview('[]'), { userError: true });

    // Stage by stage, as the pipeline builder sends them.
    const cards = (...texts) => db.previewStages(client, name, 'c', texts);
    const c = await cards('{ "$match": {_id: 3} }', '{ "$sort":  }', '{ "$limit": 1 }');
    assert.deepEqual([c.stages[0].count, c.notRun], [1, 1]);
    assert.match(c.stages[1].error, /stage isn't valid JSON/);
    assert.match((await cards('{ "$limit": 1 }, { "$out": "copy" }')).stages[0].error, /valid JSON/);
    assert.match((await cards('{ "$limit": 1, "$out": "copy" }')).stages[0].error, /one operator/);
    assert.deepEqual((await cards('{ "$out": "copy" }', '{')).stages.map((s) => s.writes), [true]);
    assert.equal((await cards('{ "$match": {_id: {$numberLong: "9007199254740993"}} }')).stages[0].count, 0);
    await assert.rejects(cards(), { userError: true });
    assert.equal((await client.db(name).listCollections().toArray()).length, 1);
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('bulk filters and updates have to be meant', () => {
  for (const f of ['', '{}', undefined, {}]) assert.throws(() => db.bulkFilter(f), { userError: true });
  assert.throws(() => db.bulkFilter('{}', 'true'), { userError: true });
  assert.deepEqual(db.bulkFilter('{}', true), {});
  for (const u of ['', '{}', '{a: 1}', '{$set: {a: 1}, b: 2}', '[]', '[1]', '5']) assert.throws(() => db.parseUpdate(u), { userError: true }, u);
  assert.deepEqual(db.parseUpdate('[{$set: {a: "$b"}}]'), [{ $set: { a: '$b' } }]);
});

test('bulk update and delete against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_bulktest_${process.pid}`;
  const c = client.db(name).collection('c');
  try {
    await db.importDocs(client, name, 'c', JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ _id: i, g: i % 2, u: i }))));
    assert.deepEqual(await db.updateMany(client, name, 'c', '{g: 1}', '{$set: {s: "x"}}'), { matched: 5, modified: 5 });
    assert.deepEqual(await db.updateMany(client, name, 'c', '{g: 1}', '{$set: {s: "x"}}'), { matched: 5, modified: 0 });
    assert.equal(await c.countDocuments({ s: 'x' }), 5);
    await assert.rejects(db.updateMany(client, name, 'c', '{}', '{$set: {s: "y"}}'), { userError: true });
    await assert.rejects(db.deleteMany(client, name, 'c', ''), { userError: true });
    assert.equal(await c.countDocuments(), 10);
    assert.deepEqual(await db.updateMany(client, name, 'c', '{}', '[{$set: {d: {$multiply: ["$u", 2]}}}]', { all: true }), { matched: 10, modified: 10 });
    assert.equal((await c.findOne({ _id: 4 })).d, 8);
    await c.createIndex({ u: 1 }, { unique: true });
    await assert.rejects(db.updateMany(client, name, 'c', '{g: 0}', '{$set: {u: 100}}'), /duplicate key.*stay changed/);
    await assert.rejects(db.updateMany(client, name, 'c', '{g: 0}', '{$nope: 1}'), (e) => !/stay changed/.test(e.message));
    assert.deepEqual(await db.deleteMany(client, name, 'c', '{g: 1}'), { deleted: 5 });
    assert.deepEqual(await db.deleteMany(client, name, 'c', '{}', { all: true }), { deleted: 5 });
    assert.deepEqual(await db.deleteMany(client, name, 'nope', '{a: 1}'), { deleted: 0 });
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('exact ids and names, regexes, $near and oversized imports against MongoDB', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_fixtest_${process.pid}`;
  const d = client.db(name);
  const { Long, BSONRegExp, Double } = require('mongodb').BSON;
  try {
    // A large _id reaches that document and not its neighbour.
    await d.collection('ids').insertMany(['9007199254740992', '9007199254740993'].map((n) => ({ _id: Long.fromString(n), n })));
    await db.deleteDocument(client, name, 'ids', '9007199254740993');
    assert.deepEqual((await d.collection('ids').find().toArray()).map((x) => x.n), ['9007199254740992']);
    // A large double keeps its type when saved, also as the _id.
    await d.collection('dbl').insertOne({ _id: new Double(1e17), v: new Double(1e17) });
    await db.replaceDocument(client, name, 'dbl', '100000000000000000', JSON.stringify(await db.getDocument(client, name, 'dbl', '100000000000000000')));
    assert.equal(await d.collection('dbl').countDocuments({ v: { $type: 'double' } }), 1);

    // " logs" and "logs" are different collections.
    for (const c of ['logs', ' logs', ' old']) await d.createCollection(c);
    await db.dropCollection(client, name, ' logs');
    await db.renameCollection(client, name, ' old', 'new');
    const names = (await db.listCollections(client, name)).map((c) => c.name);
    assert.ok(names.includes('logs') && names.includes('new') && !names.includes(' logs') && !names.includes(' old'), names.join());

    // Patterns JavaScript can't compile can be read, and saved unchanged.
    await d.collection('re').insertOne({ _id: 1, r: new BSONRegExp('(?i)a.b', 'sx') });
    const doc = (await db.find(client, name, 're')).documents[0];
    await db.replaceDocument(client, name, 're', 1, JSON.stringify({ ...doc, touched: true }));
    assert.deepEqual((await db.getDocument(client, name, 're', 1)).r, doc.r);
    assert.deepEqual(doc.r, { $regularExpression: { pattern: '(?i)a.b', options: 'sx' } });

    // Filters countDocuments refuses still run.
    await d.collection('geo').createIndex({ loc: '2dsphere' });
    await d.collection('geo').insertMany([{ loc: { type: 'Point', coordinates: [1, 1] }, a: 1 }, { loc: { type: 'Point', coordinates: [50, 50] }, a: 2 }]);
    const near = '{loc: {$near: {$geometry: {type: "Point", coordinates: [1, 1]}, $maxDistance: 1000}}}';
    assert.equal((await db.find(client, name, 'geo', { filter: near })).total, 1);
    assert.equal(await db.count(client, name, 'geo', '{$where: "this.a == 2"}'), 1);

    // One document that is too large doesn't stop the rest.
    const r = await db.importDocs(client, name, 'imp', JSON.stringify([{ _id: 1 }, { _id: 2, s: 'x'.repeat(17e6) }, { _id: 3 }, { _id: 3 }]));
    assert.deepEqual([r.inserted, r.failed], [2, 2]);
    assert.match(r.firstError, /16 MB/);
  } finally {
    await d.dropDatabase();
    await db.closeAll();
  }
});

test('operators next to $regex are kept', () => {
  const plain = (input) => JSON.stringify(db.toPlain(db.parseQuery(input)));
  const re = (pattern, options = '') => ({ $regularExpression: { pattern, options } });
  const same = (input, expected) => {
    assert.equal(plain(input), JSON.stringify(expected), input);
    assert.equal(plain(JSON.parse(input)), JSON.stringify(expected), `${input} as an object`);
  };
  same('{"name":{"$regex":"^test","$ne":"test-prod"}}', { name: { $regex: re('^test'), $ne: 'test-prod' } });
  same('{"$and":[{"a":{"$elemMatch":{"b":{"$not":{"$nin":["x"],"$options":"i","$regex":"^t"}}}}}]}',
    { $and: [{ a: { $elemMatch: { b: { $not: { $nin: ['x'], $regex: re('^t', 'i') } } } } }] });
  same('[{"$match":{"a":{"$regex":"t","$exists":true}}}]', [{ $match: { a: { $regex: re('t'), $exists: true } } }]);
  same(`{"a":{"$regex":"t","$nin":[{"$oid":"${OID}"},{"$date":"2025-01-01T00:00:00Z"},{"$numberLong":"9007199254740993"}]}}`,
    { a: { $regex: re('t'), $nin: [{ $oid: OID }, { $date: '2025-01-01T00:00:00Z' }, { $numberLong: '9007199254740993' }] } });
  assert.equal(db.parseQuery('{a: {$regex: "t", $ne: {$numberLong: "5"}}}').a.$ne._bsontype, 'Long');
  // On its own it is still a pattern, also as a value in a document.
  same('{"a":{"$regex":"^t"}}', { a: re('^t') });
  same('{"a":[{"$regex":"^t","$options":"i"}]}', { a: [re('^t', 'i')] });
  same('{"a":{"$regularExpression":{"pattern":"^t","options":"i"}}}', { a: re('^t', 'i') });
  same('{"a":{"$regex":{"$regularExpression":{"pattern":"^t","options":""}},"$ne":"x"}}', { a: { $regex: re('^t'), $ne: 'x' } });
});

test('deleting by $regex spares what the other operators exclude', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_dbtest_regex_${process.pid}`;
  const c = client.db(name).collection('c');
  try {
    await c.insertMany(['test-a', 'TEST-b', 'test-prod', 'other'].map((n) => ({ _id: n, tags: [n] })));
    const count = (filter) => db.count(client, name, 'c', filter);
    assert.equal(await count('{_id: {$regex: "^test", $ne: "test-prod"}}'), 1);
    assert.equal(await count('{_id: {$regex: "^test", $options: "i", $nin: ["test-prod"]}}'), 2);
    assert.equal(await count('{_id: {$not: {$regex: "^test", $ne: "test-prod"}}}'), 3);
    assert.equal(await count('{tags: {$elemMatch: {$regex: "^test", $ne: "test-prod"}}}'), 1);
    assert.equal((await db.aggregate(client, name, 'c', '[{$match: {_id: {$regex: "^test", $ne: "test-prod"}}}]')).documents.length, 1);
    await db.deleteMany(client, name, 'c', '{_id: {$regex: "^test", $options: "i", $ne: "test-prod"}}');
    assert.deepEqual((await c.find().toArray()).map((d) => d._id), ['test-prod', 'other']);
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('single- and double-quoted strings decode the same escapes', () => {
  const same = (body, expected) => {
    assert.equal(db.parseQuery(`{a: '${body}'}`).a, expected, `'${body}'`);
    assert.equal(db.parseQuery(`{a: "${body}"}`).a, expected, `"${body}"`);
  };
  same(String.raw`^\\d+$`, String.raw`^\d+$`);
  same(String.raw`a\nb\tc\rd\be\ff\vg\0h`, 'a\nb\tc\rd\be\ff\vg\0h');
  same(String.raw`\'\"\/`, '\'"/');
  same(String.raw`\u00e9\x41\\n`, 'éA\\n');
  // Not an escape: the backslash stays, so an unescaped pattern still means what it says.
  same(String.raw`^\d+\.\w$`, String.raw`^\d+\.\w$`);
});

test('typed integers that do not fit are refused, not wrapped', () => {
  const n = (v) => db.parseQuery(`{"a":{"b":[${v}]}}`).a.b[0];
  for (const v of ['"5000000000"', '"2147483648"', '"-2147483649"', '"abc"', '""', '"1.5"', '5000000000', '1.5', '9007199254740993', 'true']) {
    assert.throws(() => n(`{"$numberInt":${v}}`), (e) => e.userError && /\$numberInt needs a whole number/.test(e.message), v);
  }
  for (const v of ['"9223372036854775808"', '"-9223372036854775809"', '"99999999999999999999999"', '"abc"', '1.5', '1e30']) {
    assert.throws(() => n(`{"$numberLong":${v}}`), (e) => e.userError && /\$numberLong needs a whole number/.test(e.message), v);
  }
  assert.throws(() => db.parseQuery('{a: {$numberInt: "abc"}}'), /\$numberInt needs a whole number/);
  assert.throws(() => db.parseQuery({ a: { $date: { $numberLong: '9223372036854775808' } } }), /\$numberLong needs a whole number/);
  assert.throws(() => db.parseImport('[{"a":1},{"a":{"$numberInt":"5000000000"}}]'), /Document 2 can't be imported: \$numberInt needs/);
  const is = (v, type, text) => assert.deepEqual([n(v)._bsontype, String(n(v))], [type, text], v);
  for (const v of ['"2147483647"', '"-2147483648"', '5', '-5']) is(`{"$numberInt":${v}}`, 'Int32', v.replace(/"/g, ''));
  for (const v of ['"9223372036854775807"', '"-9223372036854775808"', '5', '9007199254740993']) is(`{"$numberLong":${v}}`, 'Long', v.replace(/"/g, ''));
});

// ---------- Sharded clusters (replies as mongos sends them, trimmed) ----------

const stubClient = ({ collStats, explain }) => {
  const reply = { explain: async () => explain, toArray: async () => collStats.map((storageStats) => ({ storageStats })) };
  return { db: () => ({ collection: () => ({ aggregate: () => reply, find: () => reply, indexes: async () => [] }) }) };
};

test('stats add up all shards', async () => {
  const of = async (...collStats) => {
    const { count, size, avgObjSize, storageSize, totalIndexSize } = await db.stats(stubClient({ collStats }), 'd', 'c');
    return { count, size, avgObjSize, storageSize, totalIndexSize };
  };
  const a = { size: 352660, count: 1540, avgObjSize: 229, storageSize: 69632, totalIndexSize: 147456 };
  const b = { size: 334340, count: 1460, avgObjSize: 229, storageSize: 65536, totalIndexSize: 147456 };
  const empty = { size: 0, count: 0, storageSize: 4096, totalIndexSize: 8192 };
  assert.deepEqual(await of(a, b), { count: 3000, size: 687000, avgObjSize: 229, storageSize: 135168, totalIndexSize: 294912 });
  assert.deepEqual(await of(a), a);
  // The average is a whole number, rounded down, and missing for an empty collection, as on a single server.
  assert.equal((await of({ ...a, size: 60, count: 2 }, { ...b, size: 31, count: 2 })).avgObjSize, 22);
  const none = await of(empty);
  assert.deepEqual(await of(empty, empty), { ...none, storageSize: 8192, totalIndexSize: 16384 });
  assert.equal((await of(empty, b)).avgObjSize, 229);
});

test('explain covers every shard', async (t) => {
  const summary = async (explain, opts = { pipeline: '[{$match: {}}]' }) => (await db.explain(stubClient({ explain }), 'd', 'c', opts)).summary;
  const scan = { stage: 'SHARDING_FILTER', inputStage: { stage: 'COLLSCAN', direction: 'forward' } };
  const ixscan = (indexName) => ({ stage: 'SHARDING_FILTER', inputStage: { stage: 'FETCH', inputStage: { stage: 'IXSCAN', indexName } } });
  const express = { stage: 'EXPRESS_IXSCAN', keyPattern: '{ _id: 1 }', indexName: '_id_' };
  const sbe = (queryPlan) => ({ isCached: false, queryPlan, slotBasedPlan: {} });
  const ran = (nReturned, totalKeysExamined, totalDocsExamined, executionTimeMillis) => ({ nReturned, executionTimeMillis, totalKeysExamined, totalDocsExamined });

  await t.test('find', async () => {
    // find: the plans are under the merge stage, the totals are already added up.
    const find = (stage, executionStats, ...plans) => summary({
      queryPlanner: { winningPlan: { stage, shards: plans.map(([winningPlan, ...rejectedPlans], i) => ({ shardName: 'ab'[i], winningPlan, rejectedPlans })) } }, executionStats,
    }, {});
    assert.deepEqual(await find('SHARD_MERGE', ran(0, 0, 3000, 1), [scan], [scan]), {
      usesIndex: false, indexes: [], collectionScan: true, stages: ['SHARD_MERGE', 'SHARDING_FILTER', 'COLLSCAN'],
      nReturned: 0, docsExamined: 3000, keysExamined: 0, executionTimeMillis: 1, rejectedPlans: 0,
    });
    // Indexes of rejected plans aren't used.
    const rejected = [ixscan('_id_hashed'), ixscan('_id_')];
    assert.deepEqual(await find('SHARD_MERGE', ran(1, 1, 1, 2), [ixscan('n_1'), ...rejected], [ixscan('n_1'), ...rejected]), {
      usesIndex: true, indexes: ['n_1'], collectionScan: false, stages: ['SHARD_MERGE', 'SHARDING_FILTER', 'FETCH', 'IXSCAN (n_1)'],
      nReturned: 1, docsExamined: 1, keysExamined: 1, executionTimeMillis: 2, rejectedPlans: 2,
    });
    assert.deepEqual((await find('SINGLE_SHARD', ran(1, 1, 1, 0), [express])).stages, ['SINGLE_SHARD', 'EXPRESS_IXSCAN (_id_)']);
    // _id lookups that don't name the index, and shards that chose different plans.
    const mixed = await find('SHARD_MERGE', ran(1, 1, 1461, 3), [{ stage: 'IDHACK' }], [sbe(scan)]);
    assert.deepEqual([mixed.indexes, mixed.collectionScan, mixed.stages], [['_id_'], true, ['SHARD_MERGE', 'IDHACK', 'SHARDING_FILTER', 'COLLSCAN']]);
  });

  await t.test('pipelines', async () => {
    // Pipelines: one whole reply per shard, with the plan at the top or under $cursor.
    const top = (winningPlan, executionStats) => ({ queryPlanner: { winningPlan, rejectedPlans: [] }, executionStats });
    const cursor = (...args) => ({ stages: [{ $cursor: top(...args) }, { $lookup: { from: 'c', as: 'x' } }] });
    const group = sbe({ stage: 'GROUP', inputStage: scan });
    assert.deepEqual(await summary({ mergeType: 'router', splitPipeline: {}, shards: { b: top(group, ran(2, 0, 1460, 4)), a: top(group, ran(3, 0, 1540, 1)) } }), {
      usesIndex: false, indexes: [], collectionScan: true, stages: ['GROUP', 'SHARDING_FILTER', 'COLLSCAN'],
      nReturned: 5, docsExamined: 3000, keysExamined: 0, executionTimeMillis: 4, rejectedPlans: 0,
    });
    assert.deepEqual(await summary({ mergeType: 'router', splitPipeline: {}, shards: { b: cursor(ixscan('n_1'), ran(0, 0, 0, 0)), a: cursor(ixscan('n_1'), ran(1, 1, 1, 5)) } }), {
      usesIndex: true, indexes: ['n_1'], collectionScan: false, stages: ['SHARDING_FILTER', 'FETCH', 'IXSCAN (n_1)'],
      nReturned: 1, docsExamined: 1, keysExamined: 1, executionTimeMillis: 5, rejectedPlans: 0,
    });
    assert.deepEqual(await summary({ splitPipeline: null, shards: { a: cursor(express, ran(1, 1, 1, 0)) } }), {
      usesIndex: true, indexes: ['_id_'], collectionScan: false, stages: ['EXPRESS_IXSCAN (_id_)'],
      nReturned: 1, docsExamined: 1, keysExamined: 1, executionTimeMillis: 0, rejectedPlans: 0,
    });
  });
});

test('field names like __proto__ stay plain data and never reach a shared prototype', async (t) => {
  t.after(() => { delete Object.prototype.all; delete Object.prototype.polluted; });
  const own = (o, ...keys) => keys.reduce((v, k) => { assert.ok(Object.hasOwn(v, k), `${k} is a field`); return v[k]; }, o);
  const [doc] = db.parseImport('a,a.__proto__.all\n{},true\n', 'csv');
  assert.equal({}.all, undefined, 'Object.prototype is untouched');
  assert.equal(own(doc, 'a', '__proto__', 'all'), true);
  assert.throws(() => db.bulkFilter({}, {}.all), /filter is empty/);
  for (const [head, cell] of [['a.constructor.prototype', '{}'], ['a.x.__proto__', '{"x":{}}'], ['__proto__', '{}'], ['constructor.prototype', '']]) {
    const [d] = db.parseImport(`${head.startsWith('a.') ? 'a' : 'z'},${head}.polluted\n${cell},1\n`, 'csv');
    assert.equal({}.polluted, undefined, head);
    assert.equal(own(d, ...head.split('.'), 'polluted'), 1);
  }
  assert.equal(own(db.parseImport('a,a.__proto__\n{},5\n', 'csv')[0], 'a', '__proto__'), 5);
  const text = '{"__proto__":{"polluted":1},"s":{"__proto__":{"$numberLong":"5"}}}';
  assert.equal(JSON.stringify(db.toPlain(db.parseImport(text, 'json')[0])), '{"__proto__":{"polluted":1},"s":{"__proto__":5}}');
  assert.equal({}.polluted, undefined);

  // CSV export: a scalar named __proto__ is a column, and "constructor" is empty where it's missing.
  const stored = ['{"_id":1,"__proto__":7,"s":{"__proto__":8}}', '{"_id":2,"constructor":"x"}', '{"_id":3}'].map((s) => JSON.parse(s));
  const client = { db: () => ({ collection: () => ({ find: () => stored.map((d) => B.serialize(d)) }) }) };
  const { body } = await db.exportDocs(client, 'd', 'c', { format: 'csv' });
  assert.equal(body, '_id,__proto__,s.__proto__,constructor\n1,7,8,\n2,,,x\n3,,,\n');
  const back = db.parseImport(body, 'csv').map(db.toPlain);
  assert.deepEqual(back.map((d) => JSON.stringify(d)), stored.map((d) => JSON.stringify(d)));
});

test('"all" and "allowWrites" only count when they are really given as true', async () => {
  const run = () => assert.fail('it must not run');
  const client = { db: () => ({ collection: () => ({ aggregate: run, find: run, updateMany: run, deleteMany: run }) }) };
  for (const opts of [Object.create({ all: true, allowWrites: true }), { all: 'false', allowWrites: 'false' }, { all: 1, allowWrites: 1 }]) {
    await assert.rejects(db.deleteMany(client, 'd', 'c', {}, opts), /filter is empty/);
    await assert.rejects(db.updateMany(client, 'd', 'c', {}, { $set: { a: 1 } }, opts), /filter is empty/);
    await assert.rejects(db.aggregate(client, 'd', 'c', [{ $out: 'x' }], opts), /Allow writes/);
  }
});

test('numbers inside DBRefs and code scopes keep their value and type', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const { DBRef, Code, Long, Double } = require('mongodb');
  const big = Long.fromString('1152921504606846977');
  const client = await db.connect(URI);
  const name = `oneleaf_reftest_${process.pid}`;
  const c = client.db(name).collection('c');
  const inner = () => ({ d: new Double(2), l: Long.fromNumber(3), big });
  const raw = async () => db.EJSON.stringify(await c.findOne({}, { promoteValues: false, projection: { x: 0 } }), { relaxed: false });
  try {
    await c.insertOne({ _id: 1, x: 1, ref: new DBRef('users', big, 'other', { sub: inner() }), small: [new DBRef('users', Long.fromNumber(5))], dbl: new DBRef('users', new Double(7)), code: new Code('f', { sub: inner() }), bare: new Code('g') });
    const before = await raw();
    const doc = await db.getDocument(client, name, 'c', '1');
    const sub = { d: 2, l: 3, big: { $numberLong: '1152921504606846977' } };
    assert.deepEqual(doc.ref, { $ref: 'users', $id: { $numberLong: '1152921504606846977' }, $db: 'other', sub });
    assert.deepEqual(doc.code, { $code: 'f', $scope: { sub } });
    assert.deepEqual((await db.find(client, name, 'c')).documents, [doc]);
    doc.x = 2;
    await db.replaceDocument(client, name, 'c', '1', JSON.stringify(doc));
    assert.equal(await raw(), before);
    // Also when the big number is typed as plain digits.
    await db.replaceDocument(client, name, 'c', '1', JSON.stringify(doc).replaceAll('{"$numberLong":"1152921504606846977"}', '1152921504606846977'));
    assert.equal(await raw(), before);
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('$changeStream is refused before it runs, because it never ends', async () => {
  const run = () => assert.fail('it must not run');
  const client = { db: () => ({ collection: () => ({ aggregate: run, find: run, updateMany: run, deleteMany: run }) }) };
  const refused = (e) => e.userError && /\$changeStream/.test(e.message);
  for (const pipeline of ['[{$changeStream: {}}]', [{ $changeStream: { fullDocument: 'updateLookup' } }, { $match: {} }]]) {
    await assert.rejects(db.aggregate(client, 'd', 'c', pipeline, { allowWrites: true }), refused);
    await assert.rejects(db.previewPipeline(client, 'd', 'c', pipeline), refused);
    await assert.rejects(db.explain(client, 'd', 'c', { pipeline }), refused);
  }
  const { stages, notRun } = await db.previewStages(client, 'd', 'c', ['{$changeStream: {}}', '{$match: {}}']);
  assert.equal(stages.length, 1);
  assert.match(stages[0].error, /\$changeStream/);
  assert.equal(notRun, 1);
});

test('CSV columns that repeat or overlap are refused instead of losing data', async () => {
  const load = (text) => db.parseImport(text, 'csv').map(db.toPlain);
  const refused = (text, header) => assert.throws(() => load(text), (e) => e.userError && e.message.includes(header), text);
  refused('a,a\n1,2\n', '"a"');
  refused('a, a\n1,\n', '"a"');
  refused('b.c,x,b.c\n,1,\n', '"b.c"');
  refused('b,b.c\n1,2\n', '"b.c"');
  refused('b.c,b\n2,1\n', '"b"');
  refused('b.c,b\n2,"{""x"":1}"\n', '"b"');
  refused('b,b.c\n"{""c"":1}",2\n', '"b.c"');
  refused('b,b.0\n"[1,2]",3\n', '"b.0"');
  refused(`_id,_id.x\n${OID},1\n`, '"_id.x"');
  refused('b,b.c\n"{""$numberLong"":""5""}",1\n', '"b.c"');
  refused('a,b,b.c\n1,2,\n1,,3\n1,2,3\n', 'row 3');
  // Fine as long as no row uses both, as in an export of mixed documents.
  assert.deepEqual(load('b,b.c\n1,\n,2\n{},\n'), [{ b: 1 }, { b: { c: 2 } }, { b: {} }]);
  assert.deepEqual(load('b,b.c\n"{""x"":1}",2\n'), [{ b: { x: 1, c: 2 } }]);
  assert.deepEqual(load(`_id.$oid,r.$ref,r.$id.$oid\n${OID},users,${OID}\n`), [{ _id: { $oid: OID }, r: { $ref: 'users', $id: { $oid: OID } } }]);
  // A trailing comma or an empty column without a name is harmless; values without a name are not.
  assert.deepEqual(load('a,b,\n1,2,\n3,4\n'), [{ a: 1, b: 2 }, { a: 3, b: 4 }]);
  assert.deepEqual(load('a,,,b\n1,, ,2,,\n'), [{ a: 1, b: 2 }]);
  refused('a,,b\n1,x,2\n', 'column 2');
  refused('a,b\n1,2\n1,2,3\n', 'column 3');

  const stored = [{ _id: 1, b: 1 }, { _id: 2, b: { c: 2 } }, { _id: 3, b: {} }, { _id: 4, b: [1, { c: 1 }] }, { _id: 5, b: { c: { d: 'x' } } }];
  const client = { db: () => ({ collection: () => ({ find: () => stored.map((d) => B.serialize(d)) }) }) };
  assert.deepEqual(load((await db.exportDocs(client, 'd', 'c', { format: 'csv' })).body), stored);
});

test('stats count the documents of a time-series collection', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const client = await db.connect(URI);
  const name = `oneleaf_tstest_${process.pid}`;
  try {
    for (const coll of ['ts', 'empty']) await client.db(name).createCollection(coll, { timeseries: { timeField: 't', metaField: 'm' } });
    await client.db(name).collection('ts').insertMany(Array.from({ length: 50 }, (_, i) => ({ t: new Date(1.7e12 + i * 1000), m: i % 2, v: i })));
    const s = await db.stats(client, name, 'ts');
    assert.equal(s.count, 50);
    assert.ok(s.size > 0 && s.storageSize > 0);
    assert.equal(s.avgObjSize, Math.floor(s.size / 50));
    assert.equal((await db.stats(client, name, 'empty')).count, 0);
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
});

test('a $numberDouble that is not a number is refused', () => {
  for (const bad of ['abc', '1,5', '', ' ', '1.5x', '1e', '.', '0x10', 'inf', 'nan', '1e999', true, [1], {}]) {
    for (const input of [{ n: { $numberDouble: bad } }, JSON.stringify([{ n: { $numberDouble: bad } }])]) {
      assert.throws(() => db.parseQuery(input), (e) => e.userError && /\$numberDouble/.test(e.message), JSON.stringify(bad));
    }
  }
  assert.throws(() => db.parseImport('[{"n":1},{"n":{"$numberDouble":"abc"}}]', 'json'), /Document 2 .*\$numberDouble/);
  const good = [['1.0', 1], ['-0.0', -0], ['1.5', 1.5], ['+2', 2], ['.5', 0.5], ['5.', 5], ['1E+5', 1e5], ['1.7976931348623157e308', Number.MAX_VALUE], ['1e-400', 0],
    ['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity], [1.5, 1.5], [3, 3], [NaN, NaN], [-Infinity, -Infinity]];
  for (const [v, n] of good) {
    const d = db.parseQuery({ n: { $numberDouble: v } }).n;
    assert.equal(d._bsontype, 'Double', String(v));
    assert.ok(Object.is(d.value, n), `${v} became ${d.value}`);
  }
  assert.equal(db.parseQuery('{n: {$numberDouble: 9007199254740993}}').n.value, 9007199254740992);
});

test('connecting to one server many times at once makes one client', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const [first, ...others] = await Promise.all(Array.from({ length: 5 }, () => db.connect(URI)));
  try {
    assert.ok(others.every((c) => c === first));
  } finally { await Promise.all([first, ...others].map((c) => c.close())); await db.closeAll(); }
});

test('a failed connection is tried again', async (t) => {
  const { MongoClient } = require('mongodb');
  let tries = 0;
  t.mock.method(MongoClient.prototype, 'connect', async function () { if (++tries === 1) throw new Error('down'); return this; });
  const uri = 'mongodb://127.0.0.1:1/retry';
  const both = await Promise.allSettled([db.connect(uri), db.connect(uri)]);
  assert.deepEqual(both.map((r) => r.reason && r.reason.message), ['down', 'down']);
  assert.ok(await db.connect(uri));
  assert.equal(tries, 2);
  await db.closeAll();
});

// ---------- Values that must survive reading and saving ----------

// A database of its own for one test, dropped afterwards.
async function withDb(label, run) {
  const client = await db.connect(URI);
  const name = `oneleaf_${label}test_${process.pid}`;
  try {
    await run(client, name, client.db(name).collection('c'));
  } finally {
    await client.db(name).dropDatabase();
    await db.closeAll();
  }
}
const needsDb = { skip: !URI && 'set ONELEAF_TEST_URI to run' };
const { BSON: B } = require('mongodb');
const rawDocs = async (c) => (await c.find({}, { raw: true }).sort({ _id: 1 }).toArray()).map((d) => Buffer.from(d).toString('hex'));

test('lists of documents in fields named like Object methods are read as documents', needsDb, () => withDb('names', async (client, name, c) => {
  const text = '{"_id":1,"constructor":[{"a":1}],"toString":[{"a":1}],"valueOf":[{"a":1}],"hasOwnProperty":[{"a":1}],"__proto__":[{"a":1}],"s":{"__proto__":[{"a":1}]}}';
  await c.insertOne(JSON.parse(text));
  const before = await rawDocs(c);
  const same = (doc) => assert.equal(JSON.stringify(doc), text);
  same((await db.find(client, name, 'c')).documents[0]);
  same(await db.getDocument(client, name, 'c', 1));
  same((await db.aggregate(client, name, 'c', [{ $match: {} }])).documents[0]);
  same((await db.previewPipeline(client, name, 'c', [{ $match: {} }])).stages[0].documents[0]);
  const schema = await db.analyzeSchema(client, name, 'c');
  assert.deepEqual(schema.fields.find((f) => f.path === 'constructor[].a').types[0].type, 'int');
  await db.replaceDocument(client, name, 'c', 1, text, { expected: text });
  assert.deepEqual(await rawDocs(c), before);
  await db.importDocs(client, name, 'd', (await db.exportDocs(client, name, 'c')).body, 'json');
  assert.deepEqual(await rawDocs(client.db(name).collection('d')), before);
}));

test('references keep their collection, database, field order and types', needsDb, () => withDb('dotref', async (client, name, c) => {
  const { Long, Double, Int32, Code, ObjectId } = B;
  const ref = (extra) => ({ $ref: 'fs.files', $id: new Int32(5), ...extra });
  await c.insertMany([
    { _id: 1, r: ref({ $db: 'other' }) },
    { _id: 2, r: ref() },
    { _id: 3, list: [ref({ $db: 'other', x: 1, sub: ref() })], code: new Code('f', { q: ref() }) },
    { _id: 4, r: { $ref: 'a.b', $id: { inner: ref(), n: Long.fromNumber(5) }, x: new Double(2), $db: 'late' } },
    { _id: 5, r: { $ref: 'x', $id: 0, at: new Date(5), l: Long.fromNumber(5) } },
    { _id: 6, r: { $ref: 'x', $id: '', at: new Date(5), o: new ObjectId(OID) } },
    // The same bytes inside text and binary data are not a reference.
    { _id: 7, r: ref(), text: '\x02$ref\0', bin: new B.Binary(Buffer.from('\x02$ref\0')), dec: B.Decimal128.fromString('1.10'), re: new B.BSONRegExp('a', 'i'),
      ts: new B.Timestamp({ t: 1, i: 2 }), min: new B.MinKey(), max: new B.MaxKey(), none: null, yes: true, id: new ObjectId(), f: new Code('g'), sym: 'x', after: ref() },
  ]);
  const before = await rawDocs(c);
  const shown = { $ref: 'fs.files', $id: 5, $db: 'other' };
  const [first, , , , fifth] = (await db.find(client, name, 'c', { sort: { _id: 1 } })).documents;
  assert.deepEqual(first.r, shown);
  assert.deepEqual(fifth.r, { $ref: 'x', $id: 0, at: { $date: '1970-01-01T00:00:00.005Z' }, l: 5 });
  assert.deepEqual((await db.aggregate(client, name, 'c', [{ $match: { _id: 1 } }])).documents[0].r, shown);
  assert.deepEqual((await db.find(client, name, 'c', { filter: JSON.stringify({ r: shown }) })).documents, [first]);
  assert.match((await db.exportDocs(client, name, 'c', { format: 'csv', filter: { _id: 1 } })).body, /\n1,fs\.files,5,other\n/);
  for (let id = 1; id <= 7; id++) {
    const text = JSON.stringify(await db.getDocument(client, name, 'c', id));
    await db.replaceDocument(client, name, 'c', id, text, { expected: text });
  }
  assert.deepEqual(await rawDocs(c), before);
  await db.importDocs(client, name, 'd', (await db.exportDocs(client, name, 'c')).body, 'json');
  assert.deepEqual(await rawDocs(client.db(name).collection('d')), before);
}));

test('dates must be in ISO form and exist, and never depend on the time zone', (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = 'America/New_York';
  const iso = (v) => v.toISOString();
  for (const bad of ['2025-02-30', '2025-02-30T00:00:00Z', '2025-13-01', '2025-01-01T24:00:00Z', '2025-01-01T10:60:00Z', '2025-01-01T10:00:00+25:00', '-000000-01-01T00:00:00Z', 'item 5', '5', '', '01/02/2025']) {
    for (const parse of [() => db.parseQuery({ d: { $date: bad } }), () => db.parseQuery(`{d: ISODate("${bad}")}`), () => db.parseQuery(`{d: new Date("${bad}")}`)]) {
      assert.throws(parse, (e) => e.userError && /date/.test(e.message), bad);
    }
    assert.throws(() => db.parseImport(JSON.stringify([{ d: { $date: bad } }]), 'json'), /Document 1 .*date/, bad);
  }
  for (const bad of ['2025-02-30T00:00:00Z', '2025-01-01T24:00:00Z', '2025-01-01T10:00:00']) assert.equal(db.parseImport(`d\n${bad}\n`, 'csv')[0].d, bad);
  for (const bad of [true, [], {}]) assert.throws(() => db.parseQuery({ d: { $date: bad } }), (e) => e.userError && /date/.test(e.message));

  const good = { '2025-01-31': '2025-01-31T00:00:00.000Z', '2024-02-29T10:00Z': '2024-02-29T10:00:00.000Z', '2025-01-01T10:00:00': '2025-01-01T10:00:00.000Z', '2025-01-01 10:00:00': '2025-01-01T10:00:00.000Z',
    '2025-01-01T10:00:00.1239+05:30': '2025-01-01T04:30:00.123Z', '2025-01-01T00:30:00-0130': '2025-01-01T02:00:00.000Z', '2025-01-01T10:00:00+01': '2025-01-01T09:00:00.000Z',
    '0001-01-01T00:00:00Z': '0001-01-01T00:00:00.000Z', '-000001-02-28T00:00:00.000Z': '-000001-02-28T00:00:00.000Z', '+010000-01-01T00:00:00.000Z': '+010000-01-01T00:00:00.000Z', '+002025-01-01T00:00:00Z': '2025-01-01T00:00:00.000Z' };
  for (const [text, want] of Object.entries(good)) {
    assert.equal(iso(db.parseQuery({ d: { $date: text } }).d), want, text);
    assert.equal(iso(db.parseQuery(`{d: ISODate('${text}')}`).d), want, text);
    if (/T.*(Z|[+-]\d\d:?\d\d)$/.test(text)) assert.equal(iso(db.parseImport(`d\n${text}\n`, 'csv')[0].d), want, text);
  }
  assert.equal(iso(db.parseQuery({ d: { $date: { $numberLong: '-100000000000000' } } }).d), new Date(-1e14).toISOString());
  assert.equal(iso(db.parseQuery({ d: { $date: 5 } }).d), '1970-01-01T00:00:00.005Z');

  // new Date() reads text as JavaScript does: a time without a zone, or a date in words, is local.
  const js = { '2025-01-01': '2025-01-01T00:00:00.000Z', '2025-01-01T10:00:00': '2025-01-01T15:00:00.000Z', '2025-01-01T10:00:00Z': '2025-01-01T10:00:00.000Z', '2025/1/5': '2025-01-05T05:00:00.000Z',
    'Jan 5, 2025': '2025-01-05T05:00:00.000Z', 'January 5, 2025 10:30:00': '2025-01-05T15:30:00.000Z', '5 Jan 2025': '2025-01-05T05:00:00.000Z',
    'Sun, 05 Jan 2025 10:00:00 GMT': '2025-01-05T10:00:00.000Z', 'Sun Jan 05 2025 10:00:00 GMT+0100 (Central European Standard Time)': '2025-01-05T09:00:00.000Z' };
  for (const [text, want] of Object.entries(js)) assert.equal(iso(db.parseQuery(`{d: new Date("${text}")}`).d), want, text);
  for (const bad of ['Feb 30, 2025', '2025/02/30', '31 April 2025', 'Foo 5, 2025', 'Jan 5']) assert.throws(() => db.parseQuery(`{d: new Date("${bad}")}`), { userError: true }, bad);
});

test('a lone $regex under $elemMatch stays an operator', needsDb, () => withDb('elem', async (client, name, c) => {
  await c.insertMany([{ _id: 1, tags: ['abc', 'x'] }, { _id: 2, tags: ['xa'] }]);
  const ids = async (filter) => (await db.find(client, name, 'c', { filter, sort: { _id: 1 } })).documents.map((d) => d._id);
  assert.deepEqual(await ids('{tags: {$elemMatch: {$regex: "^a"}}}'), [1]);
  assert.deepEqual(await ids('{tags: {$elemMatch: {$regex: "^A", $options: "i"}}}'), [1]);
  assert.deepEqual(await ids('{tags: {$not: {$elemMatch: {$regex: "^a"}}}}'), [2]);
  assert.deepEqual(await ids('{tags: {$not: {$regex: "^a"}}}'), [2]);
  assert.deepEqual(await ids('{tags: {$in: [{$regex: "^a"}]}}'), [1]);
  assert.deepEqual((await db.find(client, name, 'c', { filter: { _id: 1 }, projection: '{tags: {$elemMatch: {$regex: "^a"}}}' })).documents, [{ _id: 1, tags: ['abc'] }]);
  assert.equal((await db.aggregate(client, name, 'c', '[{$match: {tags: {$elemMatch: {$regex: "^a"}}}}]')).count, 1);
}));

test('an import stops when the connection is lost', { ...needsDb, timeout: 50000 }, async () => {
  const net = require('node:net');
  const { hostname, port } = new URL(URI);
  const name = `oneleaf_losttest_${process.pid}`;
  const sockets = new Set();
  // Passes everything on, until the second insert.
  let inserts = 0;
  const proxy = net.createServer((a) => {
    const b = net.connect(Number(port) || 27017, hostname);
    for (const s of [a, b]) { sockets.add(s); s.on('error', () => {}); }
    a.on('data', (d) => {
      if (d.includes('\x02insert\0') && ++inserts === 2) { proxy.close(); for (const s of sockets) s.destroy(); } else b.write(d);
    });
    b.pipe(a);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const client = await db.connect(`mongodb://127.0.0.1:${proxy.address().port}/?directConnection=true`);
    const started = Date.now();
    const res = await db.importDocs(client, name, 'c', `[${Array.from({ length: 5000 }, (_, i) => `{"_id":${i ? i : 1}}`)}]`, 'json'); // the first two share an _id
    assert.deepEqual([res.inserted, res.failed], [999, 4001]);
    assert.match(res.firstError, /connection to MongoDB was lost/);
    assert.ok(Date.now() - started < 15000, `took ${Date.now() - started} ms`);
  } finally {
    await db.closeAll();
    await (await db.connect(URI)).db(name).dropDatabase();
    await db.closeAll();
  }
});

test('expireAfterSeconds must be a whole number', async () => {
  const made = [];
  const client = { db: () => ({ collection: () => ({ createIndex: async (keys, opts) => { made.push(opts.expireAfterSeconds); return 'n'; } }) }) };
  const create = (expireAfterSeconds) => db.createIndex(client, 'd', 'c', '{a: 1}', { expireAfterSeconds });
  for (const bad of [0.5, '0.5', ' ', -1, '-1', 'x', NaN, Infinity, true, false, [], {}]) await assert.rejects(create(bad), { userError: true, message: /whole number/ }, String(bad));
  assert.deepEqual(made, []);
  for (const v of [undefined, null, '', 0, '0', 3600, '3600']) await create(v);
  assert.deepEqual(made, [undefined, undefined, undefined, 0, 0, 3600, 3600]);
});

test('extra fields next to an Extended JSON type are refused, not dropped', async () => {
  const refused = (v, type) => {
    for (const parse of [() => db.parseQuery({ a: v }), () => db.parseQuery(JSON.stringify({ a: [v] })), () => db.parseImport(JSON.stringify([{ a: v }]), 'json')]) {
      assert.throws(parse, (e) => e.message.includes(`"${type}"`) && /note|\$ne|\$oid|\$scope/.test(e.message) && e.userError, JSON.stringify(v));
    }
  };
  const types = { $date: '2025-01-01', $oid: OID, $numberLong: '5', $numberInt: '5', $numberDouble: '5', $numberDecimal: '5', $binary: { base64: 'aGk=', subType: '00' }, $uuid: '00000000-0000-4000-8000-000000000000',
    $symbol: 'x', $timestamp: { t: 1, i: 2 }, $regularExpression: { pattern: 'a', options: '' }, $minKey: 1, $maxKey: 1, $code: 'f', $undefined: true };
  for (const [type, value] of Object.entries(types)) {
    refused({ [type]: value, note: 'hi' }, type);
    assert.ok(!JSON.stringify(db.parseQuery({ a: { [type]: value } })).includes('note'));
  }
  refused({ $date: '2025-01-01', $oid: OID }, '$date');
  refused({ $regularExpression: { pattern: 'a', options: '' }, $ne: 'b' }, '$regularExpression');
  const { a } = db.parseQuery('{a: {$code: "f", $scope: {n: {$numberLong: "5"}}}}');
  assert.equal(a.scope.n._bsontype, 'Long');
  assert.deepEqual(db.parseQuery('{a: {$ref: "x", $id: 1, $db: "d", note: "hi"}}'), { a: { $ref: 'x', $id: 1, $db: 'd', note: 'hi' } });
  assert.equal(JSON.stringify(db.parseQuery('{"a": {"$ref": "x.y", "__proto__": 5, "$id": {"$ref": "z.z", "$id": 0}}}')), '{"a":{"$ref":"x.y","__proto__":5,"$id":{"$ref":"z.z","$id":0}}}');
  assert.equal(db.parseQuery({ a: { $dbPointer: { $ref: 'd.c', $id: { $oid: OID } } } }).a.collection, 'c');
  assert.equal(db.parseQuery('{a: 9007199254740993}').a.toString(), '9007199254740993');
  for (const q of [{ a: { $gt: 1, $lt: 5, $type: 'int' } }, { a: { $regex: 'x', $options: 'i', $ne: 'y' } }, { $comment: 'x', a: { $exists: true, $not: { $size: 1 } } }]) db.parseQuery(q);
});

test('stored fields that only look like Extended JSON are still shown', needsDb, () => withDb('literal', async (client, name, c) => {
  const doc = { _id: 1, a: { $date: '2025-02-30', note: 'hi' }, b: { $oid: 'x', n: 1 } };
  await c.insertOne(doc);
  assert.deepEqual(await db.getDocument(client, name, 'c', 1), doc);
  assert.deepEqual(JSON.parse((await db.exportDocs(client, name, 'c')).body), [doc]);
  await assert.rejects(db.replaceDocument(client, name, 'c', 1, JSON.stringify(doc)), { userError: true });
  assert.deepEqual(await c.findOne({ _id: 1 }), doc);
}));

test('one document nested too deep does not fail the others of an import', needsDb, () => withDb('deep', async (client, name, c) => {
  const nested = (levels, wrap) => { let v = 1; for (let i = 0; i < levels; i++) v = wrap(v); return { v }; };
  const list = (v) => [v], object = (v) => ({ a: v });
  const text = JSON.stringify([{ v: 1 }, nested(179, list), nested(179, object), nested(180, list), nested(300, object), { v: 2 }]);
  const res = await db.importDocs(client, name, 'c', text, 'json');
  assert.deepEqual([res.inserted, res.failed], [4, 2]);
  assert.match(res.firstError, /180 levels/);
  assert.equal(await c.countDocuments({}), 4);
}));

test('messages say what is wrong', needsDb, () => withDb('message', async (client, name, c) => {
  await c.insertOne({ _id: 1 });
  await assert.rejects(db.renameCollection(client, name, 'c', 'c'), { userError: true, message: /already named c/ });
  await assert.rejects(db.createCollection(client, name, 'c'), { userError: true, message: /named c already exists/ });
  assert.deepEqual(await db.createCollection(client, name, 'c.*'), { created: 'c.*', database: name });
  assert.throws(() => db.parseImport('\n{"a":1}\n\n\n{"a":2}\r\n\n{bad}\n', 'json'), /Line 7 isn't valid JSON/);
  // The driver puts its own message on every error with code 20.
  const driver = Object.assign(new Error('This MongoDB deployment does not support retryable writes.'), { originalError: new Error('the real reason') });
  const stub = { db: () => ({ collection: () => ({ rename: async () => { throw driver; } }) }) };
  await assert.rejects(db.renameCollection(stub, 'd', 'a', 'b'), /the real reason/);
}));

test('a bulk filter that names no condition counts as empty', () => {
  for (const f of ['{$comment: "x"}', '{$and: [{}]}', '{$and: [{}, {$comment: "x"}]}', '{$or: [{a: 1}, {}]}', '{$and: [{$or: [{}]}], $comment: "x"}', '{$expr: true}']) {
    assert.throws(() => db.bulkFilter(f), { userError: true, message: /every document/ }, f);
    db.bulkFilter(f, true);
  }
  for (const f of ['{a: 1, $comment: "x"}', '{$and: [{}, {a: 1}]}', '{$or: [{a: 1}, {b: 1}]}', '{$nor: [{}]}', '{$expr: {$gt: ["$a", 1]}}', '{a: {}}']) db.bulkFilter(f);
});

test('disconnecting while connecting closes the client once it is there', async (t) => {
  const { MongoClient } = require('mongodb');
  const waiting = [], closed = [];
  t.mock.method(MongoClient.prototype, 'connect', function () { return new Promise((r) => waiting.push(() => r(this))); });
  t.mock.method(MongoClient.prototype, 'close', async function () { closed.push(this); });
  const uri = 'mongodb://127.0.0.1:1/pending';
  for (const stop of [() => db.disconnect(uri), () => db.closeAll()]) {
    const old = db.connect(uri);
    await stop();
    const next = db.connect(uri); // a new one, which the old one must not disturb
    assert.equal(waiting.length, 2);
    waiting.shift()();
    await assert.rejects(old, { userError: true, message: /closed/ });
    assert.equal(closed.length, 1);
    waiting.shift()();
    const client = await next;
    assert.equal(await db.connect(uri), client);
    await db.disconnect(uri);
    assert.deepEqual(closed.splice(0).slice(1), [client]);
  }
});

test('a CSV export refuses a document with two fields for one column', async () => {
  const client = (...docs) => ({ db: () => ({ collection: () => ({ find: () => docs.map((d) => B.serialize(d)) }) }) });
  const csv = async (...docs) => (await db.exportDocs(client(...docs), 'd', 'c', { format: 'csv' })).body;
  for (const doc of [{ 'a.b': 1, a: { b: 2 } }, { a: { b: 2 }, 'a.b': 1 }, { a: { b: { c: 1 }, 'b.c': null } }]) {
    await assert.rejects(csv({ _id: 1 }, { _id: 7, ...doc }), (e) => e.userError && /"a\.b(\.c)?"/.test(e.message) && /JSON/.test(e.message));
  }
  assert.equal(await csv({ 'a.b': 1 }, { a: { b: 2 } }), 'a.b\n1\n2\n');
  assert.equal(await csv({ '': { b: 1 }, b: 2 }), '.b,b\n1,2\n');
});
