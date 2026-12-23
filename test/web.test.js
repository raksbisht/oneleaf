'use strict';
// Web API smoke test. Needs a MongoDB: ONELEAF_TEST_URI=mongodb://127.0.0.1:27017 npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URI = process.env.ONELEAF_TEST_URI;
process.env.ONELEAF_HOME = path.join(os.tmpdir(), 'oneleaf-test-' + process.pid);

test('web API', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async () => {
  const web = require('../lib/web');
  const db = require('../lib/db');
  const port = 20000 + Math.floor(Math.random() * 12000);
  const { server, url } = await web.start(['--no-open', '--port', String(port)]);
  try {
    const html = await (await fetch(url)).text();
    const token = html.match(/TOKEN = '([a-f0-9]+)'/)[1];
    const call = async (action, body, headers = {}) => {
      const r = await fetch(url + 'api/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-OneLeaf-Token': token, ...headers },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    assert.equal((await call('meta', {}, { 'X-OneLeaf-Token': 'nope' })).status, 403, 'token required');
    const badStatus = await new Promise((resolve, reject) => {
      require('http').get({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example:' + port } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
    });
    assert.equal(badStatus, 421, 'foreign Host header refused');

    const dbName = 'oneleaf_webtest_' + process.pid;
    const c = await call('connect', { uri: URI });
    assert.equal(c.status, 200);
    const connId = c.body.connId;
    const ins = await call('insert', { connId, db: dbName, coll: 'items', doc: '{ name: "a", n: 1 }' });
    assert.equal(ins.status, 200);
    await call('insert', { connId, db: dbName, coll: 'items', doc: '{ "_id": "123", "name": "string id" }' });
    const found = await call('find', { connId, db: dbName, coll: 'items', filter: '{ name: "a" }' });
    assert.equal(found.body.total, 1);
    const id = found.body.documents[0]._id;
    const rep = await call('replace', { connId, db: dbName, coll: 'items', id, doc: '{ "name": "a", "n": 2 }' });
    assert.equal(rep.body.modified, 1);
    for (const doc of [undefined, null, '', ' \n']) {
      assert.equal((await call('replace', { connId, db: dbName, coll: 'items', id, doc })).status, 400, 'a blank document is refused');
      assert.equal((await call('insert', { connId, db: dbName, coll: 'items', doc })).status, 400);
    }
    const got = await call('get', { connId, db: dbName, coll: 'items', id: '123' });
    assert.equal(got.body.document.name, 'string id', 'string _id stays a string');
    const del = await call('remove', { connId, db: dbName, coll: 'items', id });
    assert.equal(del.body.deleted, 1);
    const stats = await call('stats', { connId, db: dbName, coll: 'items' });
    assert.equal(stats.body.count, 1);
    const badQ = await call('find', { connId, db: dbName, coll: 'items', filter: '{ nope' });
    assert.equal(badQ.status, 400);
    // A duplicate takes its number types from the document it was copied from.
    const nums = '{ "_id": "7", "d": { "$numberDouble": "1.0" }, "l": { "$numberLong": "5" }, "i": 5, "sub": { "d": { "$numberDouble": "2.0" } }, "arr": [{ "$numberLong": "6" }] }';
    await call('insert', { connId, db: dbName, coll: 'nums', doc: nums });
    const { _id, ...copy } = (await call('get', { connId, db: dbName, coll: 'nums', id: '7' })).body.document;
    const types = async (extra) => {
      const { insertedId } = (await call('insert', { connId, db: dbName, coll: 'nums', doc: JSON.stringify(copy), ...extra })).body;
      const pipeline = [{ $match: { _id: insertedId } }, { $project: { _id: 0, t: [{ $type: '$d' }, { $type: '$l' }, { $type: '$i' }, { $type: '$sub.d' }, { $type: { $first: '$arr' } }] } }];
      return (await call('aggregate', { connId, db: dbName, coll: 'nums', pipeline: JSON.stringify(pipeline) })).body.documents[0].t.join();
    };
    assert.equal(await types({ like: '7' }), 'double,long,int,double,long');
    assert.equal(await types({}), 'int,int,int,int,int', 'a plain insert is unchanged');
    assert.equal(await types({ like: 'gone' }), 'int,int,int,int,int', 'still inserted when the original is gone');
    await call('dropCollection', { connId, db: dbName, coll: 'nums' });
    // 0.2 features
    const agg = await call('aggregate', { connId, db: dbName, coll: 'items', pipeline: '[{ $group: { _id: null, n: { $sum: 1 } } }]' });
    assert.equal(agg.body.documents[0].n, 1);
    // A pipeline that writes needs a clear yes, however its text spells the stage.
    for (const pipeline of ['[{ "$out": "written" }]', '[{ "\\u0024out": "written" }]', "[{ '$o\\x75t': 'written' }]"]) {
      for (const allowWrites of [undefined, false, 'true', 1]) {
        const r = await call('aggregate', { connId, db: dbName, coll: 'items', pipeline, allowWrites });
        assert.deepEqual([r.status, /writes data/.test(r.body.error)], [400, true], pipeline); // the page looks for these words
      }
      assert.equal((await call('aggregate', { connId, db: dbName, coll: 'items', pipeline, allowWrites: true })).status, 200);
      assert.equal((await call('dropCollection', { connId, db: dbName, coll: 'written' })).status, 200);
    }
    const ex = await call('explain', { connId, db: dbName, coll: 'items', filter: '{ name: "x" }' });
    assert.equal(ex.body.summary.collectionScan, true);
    assert.equal((await call('createIndex', { connId, db: dbName, coll: 'items', keys: '{ name: 1 }', options: { unique: true } })).body.name, 'name_1');
    assert.equal((await call('explain', { connId, db: dbName, coll: 'items', filter: '{ name: "x" }' })).body.summary.usesIndex, true);
    assert.equal((await call('indexes', { connId, db: dbName, coll: 'items' })).body.indexes.length, 2);
    const imp = await call('importDocs', { connId, db: dbName, coll: 'items', text: 'name,n\nb,2\nc,3\n' });
    assert.deepEqual(imp.body, { inserted: 2, failed: 0 });
    const exp = await call('exportDocs', { connId, db: dbName, coll: 'items', format: 'csv', filter: '{ n: { $gte: 2 } }', sort: '{ n: 1 }' });
    assert.equal(exp.body.count, 2);
    assert.match(exp.body.body, /^_id,name,n\n/);
    for (const name of ['*', 'nope', ['name_1'], { name: 1 }, '']) {
      const r = await call('dropIndex', { connId, db: dbName, coll: 'items', name });
      assert.equal(r.status, 400, `not an index name: ${JSON.stringify(name)}`);
    }
    assert.equal((await call('indexes', { connId, db: dbName, coll: 'items' })).body.indexes.length, 2);
    assert.equal((await call('dropIndex', { connId, db: dbName, coll: 'items', name: 'name_1' })).body.dropped, 'name_1');
    assert.equal((await call('renameCollection', { connId, db: dbName, coll: 'items', to: 'things' })).status, 200);
    assert.equal((await call('createCollection', { connId, db: dbName, coll: 'more' })).status, 200);
    assert.equal((await call('dropCollection', { connId, db: dbName, coll: 'more' })).body.dropped, 'more');
    assert.equal((await call('dropDatabase', { connId, db: 'admin' })).status, 400, 'admin is protected');
    assert.equal((await call('dropDatabase', { connId, db: dbName })).body.dropped, dbName);
    const client = await db.connect(URI);
    await client.db(dbName).dropDatabase();
  } finally {
    server.close();
    await require('../lib/db').closeAll();
  }
});

// Start the server with "listen" always bound to 127.0.0.1, whatever address it asked for.
async function startLocal(t, args) {
  const net = require('net');
  const web = require('../lib/web');
  const { listen } = net.Server.prototype;
  const asked = [];
  net.Server.prototype.listen = function (port, host) {
    asked.push(host);
    t.after(() => this.close());
    return listen.call(this, port, '127.0.0.1');
  };
  try {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const error = await web.start(['--no-open', '--port', String(port), ...args]).then(() => null, (e) => e);
    return { port, asked, error };
  } finally {
    net.Server.prototype.listen = listen;
  }
}

test('--host refuses values that would listen on every address by accident', async (t) => {
  for (const args of [['--host='], ['--host', ''], ['--host'], ['--host', ' '], ['--host=\t'], ['--host', '--no-open'], ['--host', '127.0.0.1', '--host=']]) {
    const r = await startLocal(t, args);
    assert.deepEqual(r.asked, [], `${JSON.stringify(args)} must not listen`);
    assert.match(r.error.message, /--host needs an address/);
  }
  for (const host of ['0', '00', '0x0', '0.0', '000.0.0.0', '::0', '0:0:0:0:0:0:0:0', '::%lo', '::ffff:0.0.0.0']) {
    const r = await startLocal(t, ['--host', host]);
    assert.deepEqual(r.asked, [], `${host} must not listen`);
    assert.match(r.error.message, /every network address/);
  }
  assert.match((await startLocal(t, ['--host', 'localhost:80'])).error.message, /isn't a valid --host/);
  for (const host of ['0.0.0.0', '::', '127.0.0.1', 'localhost']) {
    const r = await startLocal(t, ['--host', host]);
    assert.equal(r.error, null);
    assert.deepEqual(r.asked, [host]);
  }
});

const call = async (port, action, body = {}) => {
  const url = `http://127.0.0.1:${port}/`;
  const token = (await (await fetch(url)).text()).match(/TOKEN = '([a-f0-9]+)'/)[1];
  const r = await fetch(url + 'api/' + action, { method: 'POST', headers: { 'X-OneLeaf-Token': token }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

function fakeDb(t) {
  const db = require('../lib/db');
  t.mock.method(db, 'connect', async () => ({}));
  t.mock.method(db, 'listDatabases', async () => [{ name: 'd' }]);
  t.mock.method(db, 'serverInfo', async () => ({ version: '9' }));
  return db;
}

test('a connections file that cannot be read is never overwritten', async (t) => {
  const store = require('../lib/store');
  fakeDb(t);
  const { port } = await startLocal(t, []);
  fs.mkdirSync(process.env.ONELEAF_HOME, { recursive: true });
  t.after(() => fs.rmSync(store.FILE, { recursive: true, force: true }));
  const uri = 'mongodb://127.0.0.1:1';
  const refused = (e) => e.userError && e.message.includes(store.FILE);
  for (const text of ['{ "connections": [{ "id": "a", "uri": "mongodb://keep" }], }', '', 'null', '[]', '{}', '{"connections":{}}']) {
    fs.writeFileSync(store.FILE, text);
    assert.throws(() => store.add('n', uri), refused, text);
    assert.throws(() => store.remove('a'), refused, text);
    assert.throws(() => store.resolve('a'), refused, text);
    assert.deepEqual((await call(port, 'meta')).body.saved, [], 'the connect screen still loads');
    const c = await call(port, 'connect', { uri, save: true });
    assert.equal(c.status, 200, 'connecting works even when saving fails');
    assert.ok(c.body.connId);
    assert.ok(c.body.saveError.includes(store.FILE));
    const rm = await call(port, 'savedRemove', { id: 'a' });
    assert.equal(rm.status, 400);
    assert.ok(rm.body.error.includes(store.FILE));
    assert.equal(fs.readFileSync(store.FILE, 'utf8'), text, 'the file is untouched');
  }
  // Not readable at all (a directory, because permissions don't stop root).
  fs.rmSync(store.FILE);
  fs.mkdirSync(store.FILE);
  assert.throws(() => store.add('n', uri), (e) => refused(e) && /EISDIR/.test(e.message));
  // No file yet: an empty list.
  fs.rmdirSync(store.FILE);
  const c = await call(port, 'connect', { uri, save: true, name: 'n' });
  assert.equal(c.body.saveError, undefined);
  assert.deepEqual(c.body.saved.map((s) => s.name), ['n']);
  assert.deepEqual((await call(port, 'savedRemove', { id: c.body.saved[0].id })).body.saved, []);
});

test('a result too large to send gives an error and the server keeps running', async (t) => {
  const db = fakeDb(t);
  const { port } = await startLocal(t, []);
  const { connId } = (await call(port, 'connect', { uri: 'mongodb://127.0.0.1:1' })).body;
  // What JSON.stringify does when the text passes V8's longest string.
  const body = { toJSON() { throw new RangeError('Invalid string length'); } };
  t.mock.method(db, 'exportDocs', async () => ({ ext: 'json', contentType: 'application/json', count: 1, body }));
  const r = await call(port, 'exportDocs', { connId, db: 'd', coll: 'c' });
  assert.equal(r.status, 500);
  assert.match(r.body.error, /too large.*oneleaf export/);
  assert.equal((await call(port, 'meta')).status, 200, 'still running');
});

test('an IPv6 --host answers to the address browsers send', async (t) => {
  const status = (port, host) => new Promise((resolve, reject) => {
    require('http').get({ host: '127.0.0.1', port, path: '/', headers: { Host: `${host}:${port}` } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  for (const host of ['fd00::5', 'FD00:0:0:0:0:0:0:5', '[fd00::5]']) {
    const { port, error } = await startLocal(t, ['--host', host]);
    assert.equal(error, null);
    assert.equal(await status(port, '[fd00::5]'), 200, host);
    assert.equal(await status(port, '[fd00::6]'), 421);
  }
});

test('clients are shared, and closed after the last disconnect', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, async (t) => {
  const db = require('../lib/db');
  const { MongoClient } = require('mongodb');
  const open = new Set();
  const { connect, close } = MongoClient.prototype;
  t.mock.method(MongoClient.prototype, 'connect', async function () { const c = await connect.call(this); open.add(this); return c; });
  t.mock.method(MongoClient.prototype, 'close', async function (...args) { open.delete(this); return close.apply(this, args); });
  t.after(() => db.closeAll());
  // The client closes just after the answer is sent.
  const closed = async () => {
    for (let i = 0; open.size && i < 100; i++) await new Promise((r) => { setTimeout(r, 20); });
    assert.equal(open.size, 0, 'closed after the last one');
  };
  const { port } = await startLocal(t, []);
  const ids = (await Promise.all([1, 2, 3, 4].map(() => call(port, 'connect', { uri: URI })))).map((r) => r.body.connId);
  assert.equal(new Set(ids).size, 4);
  assert.equal(open.size, 1, 'four sessions share a client');

  for (const connId of [ids[0], ids[0], ids[1], ids[2], 'nope', undefined]) assert.equal((await call(port, 'disconnect', { connId })).status, 200);
  assert.equal((await call(port, 'databases', { connId: ids[0] })).status, 401);
  assert.equal(open.size, 1);
  assert.equal((await call(port, 'databases', { connId: ids[3] })).status, 200, 'the other session still works');

  // A request that is still running keeps the client until it is done.
  let started, finish;
  const running = new Promise((r) => { started = r; });
  const wait = new Promise((r) => { finish = r; });
  const { listDatabases } = db;
  const mock = t.mock.method(db, 'listDatabases', async (c) => { started(); await wait; return listDatabases(c); });
  const slow = call(port, 'databases', { connId: ids[3] });
  await running;
  await call(port, 'disconnect', { connId: ids[3] });
  assert.equal(open.size, 1);
  assert.equal((await call(port, 'databases', { connId: ids[3] })).status, 401);
  finish();
  assert.equal((await slow).status, 200);
  mock.mock.restore();
  await closed();

  // A connect that fails after the client opened leaves nothing behind, and connecting again works.
  const fail = t.mock.method(db, 'listDatabases', async () => { throw new Error('no'); });
  assert.equal((await call(port, 'connect', { uri: URI })).status, 500);
  fail.mock.restore();
  await closed();
  const { connId } = (await call(port, 'connect', { uri: URI })).body;
  assert.equal((await call(port, 'databases', { connId })).status, 200);
  await call(port, 'disconnect', { connId });
  assert.equal(open.size, 0);
});

test('--port and --no-open only take clear values', async (t) => {
  for (const port of ['80abc', '7.5e3', '', ' ', '0', '65536', '-1', '0x50', '1.5']) {
    for (const args of [['--port', port], [`--port=${port}`]]) {
      const r = await startLocal(t, args);
      assert.deepEqual(r.asked, [], `${args} must not listen`);
      assert.match(r.error.message, /--port must be a number/);
    }
  }
  const opened = [];
  t.mock.method(require('child_process'), 'spawn', (cmd, args) => { opened.push(args[args.length - 1]); return { on() {}, unref() {} }; });
  delete require.cache[require.resolve('../lib/web')]; // it takes spawn when it loads
  t.after(() => { delete require.cache[require.resolve('../lib/web')]; });
  for (const [flag, opens] of [['--no-open=false', true], ['--no-open=true', false], ['--no-open', false]]) {
    opened.length = 0;
    const { port, error } = await startLocal(t, [flag]);
    assert.equal(error, null);
    assert.deepEqual(opened, opens ? [`http://127.0.0.1:${port}/`] : [], flag);
  }
  const r = await startLocal(t, ['--no-open=maybe']);
  assert.deepEqual(r.asked, []);
  assert.match(r.error.message, /--no-open can only be true or false/);
});

test('names every object has are not API actions', async (t) => {
  const { port } = await startLocal(t, []);
  for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.deepEqual(await call(port, name), { status: 404, body: { error: 'Unknown action.' } }, name);
  }
});

test('an error only becomes "not reachable" or "wrong password" when it is one', async (t) => {
  const { MongoServerError, MongoServerSelectionError } = require('mongodb');
  const db = fakeDb(t);
  const { port } = await startLocal(t, []);
  let error;
  t.mock.method(db, 'connect', async () => { throw error; });
  const shown = async (e) => { error = e; return (await call(port, 'connect', { uri: 'mongodb://h' })).body.error; };
  const server = (code, errmsg) => new MongoServerError({ code, errmsg });
  for (const text of ['ECONNREFUSED', 'getaddrinfo', 'Server selection timed out', 'Authentication failed']) {
    const errmsg = `E11000 duplicate key error collection: d.c index: log_1 dup key: { log: "${text}" }`;
    assert.equal(await shown(server(11000, errmsg)), errmsg);
  }
  for (const e of [server(18, 'Authentication failed.'), server(8000, 'bad auth : Authentication failed.'), new Error('Authentication failed.')]) {
    assert.match(await shown(e), /^Authentication failed\. Check the username/);
  }
  assert.match(await shown(new MongoServerSelectionError('connect ECONNREFUSED 127.0.0.1:1', {})), /^Couldn't reach the server/);
  for (const name of ['passphrase', 'key', 'pfx', 'proxyPassword', 'tlsCertificateKeyFilePassword']) {
    assert.equal(await shown(new Error(`bad mongodb://h/?${name}=s3cret,s3cret&tls=true`)), `bad mongodb://h/?${name}=****&tls=true`);
  }
  assert.equal(await shown(new Error('AWS_SESSION_TOKEN:s3cret,SERVICE_NAME:x')), 'AWS_SESSION_TOKEN:****,SERVICE_NAME:x');
});

test('saved connections never hold a key or its passphrase', (t) => {
  const store = require('../lib/store');
  t.after(() => fs.rmSync(store.FILE, { force: true }));
  const uri = 'mongodb://h/?tls=true&passphrase=s3cret&KEY=s3cret&pfx=s3cret';
  const saved = store.add('key', uri);
  assert.doesNotMatch(fs.readFileSync(store.FILE, 'utf8'), /s3cret/);
  assert.deepEqual(saved.secrets, ['passphrase', 'key', 'pfx']);
  assert.equal(store.resolve(saved.id, '', { passphrase: 's3cret', key: 's3cret', pfx: 's3cret' }), uri.replace('KEY', 'key'));
});

test('a save that fails leaves the connections file and no other file', (t) => {
  const store = require('../lib/store');
  t.after(() => fs.rmSync(store.FILE, { force: true }));
  store.add('one', 'mongodb://one');
  const before = fs.readFileSync(store.FILE, 'utf8');
  if (process.platform !== 'win32') assert.equal(fs.statSync(store.FILE).mode & 0o777, 0o600);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('no rename'); });
  assert.throws(() => store.add('two', 'mongodb://two'), /no rename/);
  rename.mock.restore();
  assert.equal(fs.readFileSync(store.FILE, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(store.FILE)), [path.basename(store.FILE)]);
});

test('several processes can save connections at the same time, also after a crash', { timeout: 60000 }, async (t) => {
  const { spawn } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-store-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // What a process that was killed while saving leaves behind.
  const lock = path.join(home, 'connections.json.lock');
  fs.writeFileSync(lock, '');
  fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  const script = `const store = require(process.argv[1]);
    for (let i = 0; i < 40; i++) { store.add(process.argv[2] + i, 'mongodb://h' + process.argv[2] + i); store.list(); }`;
  const results = await Promise.all(['a', 'b', 'c', 'd'].map((name) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script, require.resolve('../lib/store'), name], { env: { PATH: process.env.PATH, ONELEAF_HOME: home } });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve([code, err]));
  })));
  assert.deepEqual(results, Array(4).fill([0, '']));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'connections.json'), 'utf8')).connections.length, 160);
  assert.deepEqual(fs.readdirSync(home), ['connections.json']);
});
