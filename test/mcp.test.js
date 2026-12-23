'use strict';
// The MCP server: tool arguments, and how it reads and writes messages. Most of it needs a MongoDB (set ONELEAF_TEST_URI).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const URI = process.env.ONELEAF_TEST_URI;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-mcphome-')); // never the real ~/.oneleaf
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

// The result of one tool call. args is JSON text, so numbers reach the server exactly as written.
function call(name, args) {
  const line = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}\n`;
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'oneleaf.js'), 'mcp', '--allow-writes'], {
    env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ONELEAF_URI: URI }, input: line, encoding: 'utf8', timeout: 30000,
  });
  const reply = JSON.parse(r.stdout);
  assert.equal(reply.id, 1);
  return reply.result;
}
const mcp = (name, args) => JSON.parse(call(name, args).content[0].text);
const mcpError = (name, args) => {
  const r = call(name, args);
  assert.equal(r.isError, true, r.content[0].text);
  return r.content[0].text;
};

test('MCP keeps large integers in tool arguments exact', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, () => {
  const db = `oneleaf_mcptest_${process.pid}`;
  const at = `"db":"${db}","collection":"c"`;
  try {
    mcp('insert_document', `{${at},"document":{"_id":9007199254740992}}`);
    mcp('insert_document', `{${at},"document":{"_id":9007199254740993}}`);
    assert.deepEqual(mcp('delete_document', `{${at},"id":9007199254740993}`), { deleted: 1 });
    assert.equal(mcp('preview_pipeline', `{${at},"pipeline":[{"$match":{"_id":9007199254740993}}]}`).stages[0].count, 0);
    assert.deepEqual(mcp('analyze_schema', `{${at}}`).fields.map((f) => [f.path, f.types[0].type]), [['_id', 'long']]);
    assert.deepEqual(mcp('update_documents', `{${at},"filter":{"_id":9007199254740993},"update":{"$set":{"a":1}}}`), { matched: 0, modified: 0 });
    assert.deepEqual(mcp('delete_documents', `{${at},"filter":{"_id":9007199254740993}}`), { deleted: 0 });
    assert.deepEqual(mcp('find', `{${at}}`).documents, [{ _id: 2 ** 53 }]);
  } finally {
    mcp('drop_collection', `{${at}}`);
  }
});

test('MCP refuses a blank document', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, () => {
  const at = `"db":"oneleaf_mcpblank_${process.pid}","collection":"c"`;
  try {
    mcp('insert_document', `{${at},"document":{"_id":1,"a":1}}`);
    assert.match(mcpError('replace_document', `{${at},"id":1,"document":" "}`), /document is empty/);
    assert.match(mcpError('insert_document', `{${at},"document":"\\n"}`), /document is empty/);
    assert.deepEqual(mcp('find', `{${at}}`).documents, [{ _id: 1, a: 1 }]);
    assert.deepEqual(mcp('replace_document', `{${at},"id":1,"document":{}}`), { matched: 1, modified: 1 });
  } finally {
    mcp('drop_collection', `{${at}}`);
  }
});

test('MCP drop_index only drops the exact name', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, () => {
  const at = `"db":"oneleaf_mcpindex_${process.pid}","collection":"c"`;
  const names = () => mcp('list_indexes', `{${at}}`).indexes.map((i) => i.name);
  try {
    for (const k of ['a', 'b']) mcp('create_index', `{${at},"keys":{"${k}":1}}`);
    assert.match(mcpError('drop_index', `{${at},"name":"*"}`), /one index at a time/);
    assert.match(mcpError('drop_index', `{${at},"name":"nope"}`), /No index named "nope"/);
    assert.match(mcpError('drop_index', `{${at},"name":["a_1","b_1"]}`), /must be a string/);
    assert.deepEqual(names(), ['_id_', 'a_1', 'b_1']);
    assert.deepEqual(mcp('drop_index', `{${at},"name":"a_1"}`), { dropped: 'a_1' });
    assert.deepEqual(names(), ['_id_', 'b_1']);
  } finally {
    mcp('drop_collection', `{${at}}`);
  }
});

test('MCP string ids stay strings', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, () => {
  const at = `"db":"oneleaf_mcpids_${process.pid}","collection":"c"`;
  const [hex, hexText] = ['650000000000000000000001', '650000000000000000000002'];
  const ids = [123, '123', true, 'true', null, 'null', { a: 1 }, '{"a":1}', '"q"', ' 7 ', '9007199254740993', { $oid: hex }, hexText, { $date: '2025-01-01T00:00:00Z' }];
  const get = (id) => mcp('get_document', `{${at},"id":${JSON.stringify(id)}}`).document._id;
  try {
    mcp('import_documents', `{${at},"data":${JSON.stringify(JSON.stringify(ids.map((_id) => ({ _id }))))}}`);
    for (const id of ids) if (id !== null) assert.deepEqual(get(id), id);
    // The text forms of an ObjectId or another Extended JSON type.
    for (const id of [hex, `ObjectId("${hex}")`, `{"$oid":"${hex}"}`]) assert.deepEqual(get(id), { $oid: hex });
    assert.deepEqual(get('{"$date":"2025-01-01T00:00:00Z"}'), { $date: '2025-01-01T00:00:00Z' });
    assert.equal(get('{"$numberInt":"123"}'), 123);

    assert.deepEqual(mcp('replace_document', `{${at},"id":"123","document":{"s":1}}`), { matched: 1, modified: 1 });
    assert.deepEqual(mcp('find', `{${at},"filter":{"s":1}}`).documents, [{ _id: '123', s: 1 }]);
    assert.deepEqual(mcp('delete_document', `{${at},"id":"123"}`), { deleted: 1 });
    assert.match(mcpError('delete_document', `{${at},"id":"123"}`), /No document/);
    assert.equal(get(123), 123, 'the number 123 is another document');
    assert.deepEqual(mcp('delete_document', `{${at},"id":123}`), { deleted: 1 });
  } finally {
    mcp('drop_collection', `{${at}}`);
  }
});

// Starts the server. done resolves with its exit code, signal, replies and stderr.
function startMcp(t, args = [], env = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'oneleaf.js'), 'mcp', ...args], { env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ...env } });
  t.after(() => child.kill('SIGKILL'));
  child.stdin.on('error', () => {}); // it may exit before reading everything
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const chunks = [];
  const read = () => child.stdout.on('data', (d) => chunks.push(d));
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, err, replies: Buffer.concat(chunks).toString().split('\n').filter(Boolean) }));
  });
  return { child, read, done };
}
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const request = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

test('MCP writes every reply before it exits, also to a slow reader', { timeout: 30000 }, async (t) => {
  const { child, read, done } = startMcp(t);
  const n = 300; // several MB of replies
  child.stdin.end(Array.from({ length: n }, (_, i) => request(i, 'tools/list')).join(''));
  await wait(1500);
  read();
  const r = await done;
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.replies.map((l) => JSON.parse(l).id), Array.from({ length: n }, (_, i) => i));
});

test('MCP finishes running requests and large replies after stdin closes', { skip: !URI && 'set ONELEAF_TEST_URI to run', timeout: 30000 }, async (t) => {
  const db = `oneleaf_mcpflush_${process.pid}`;
  const at = `"db":"${db}","collection":"c"`;
  try {
    mcp('import_documents', `{${at},"data":${JSON.stringify(JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ _id: i, s: 'x'.repeat(1e6) }))))}}`);
    const { child, read, done } = startMcp(t, ['--max-bytes', '50000000'], { ONELEAF_URI: URI });
    child.stdin.end(request(1, 'tools/call', { name: 'find', arguments: { db, collection: 'c' } }) + request(2, 'ping'));
    await wait(1500);
    read();
    const r = await done;
    assert.equal(r.code, 0, r.err);
    const replies = r.replies.map((l) => JSON.parse(l));
    assert.deepEqual(replies.map((x) => x.id).sort(), [1, 2]);
    assert.equal(replies.find((x) => x.id === 1).result.structuredContent.documents.length, 12);
  } finally {
    mcp('drop_collection', `{${at}}`);
  }
});

test('MCP exits quietly when nobody reads its replies any more', { timeout: 30000 }, async (t) => {
  for (const closeStdin of [true, false]) {
    const { child, done } = startMcp(t);
    child.stdout.once('data', () => child.stdout.destroy());
    const text = request(1, 'tools/list').repeat(300);
    if (closeStdin) child.stdin.end(text);
    else child.stdin.write(text);
    const r = await done;
    assert.deepEqual([r.code, r.signal], [0, null], r.err);
    assert.match(r.err, /^\[oneleaf mcp\] ready [^\n]*\n$/);
  }
});

test('MCP messages end at a newline and nowhere else', { timeout: 30000 }, async (t) => {
  const { child, read, done } = startMcp(t);
  read();
  const ping = (id) => `{"jsonrpc":"2.0","id":"${id}","method":"ping"}`;
  const ids = ['line\u2028and paragraph\u2029', 'crlf', 'split é😀', 'long ' + 'é'.repeat(3e6), 'no newline'];
  child.stdin.write(`${ping(ids[0])}\n${ping(ids[1])}\r\n\r\n\n  \n`);
  const split = Buffer.from(ping(ids[2]) + '\n');
  const middle = split.indexOf(Buffer.from('😀')) + 2; // inside a character
  child.stdin.write(split.subarray(0, middle));
  await wait(300);
  child.stdin.write(split.subarray(middle));
  child.stdin.end(`${ping(ids[3])}\n${ping(ids[4])}`);
  const r = await done;
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.replies.map((l) => JSON.parse(l)), ids.map((id) => ({ jsonrpc: '2.0', id, result: {} })));
});

test('MCP only allows writes when --allow-writes is clearly on', () => {
  const start = (...args) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'oneleaf.js'), 'mcp', ...args], {
      env: { PATH: process.env.PATH, ONELEAF_HOME: HOME }, input: request(1, 'tools/list'), encoding: 'utf8', timeout: 30000,
    });
    return { code: r.status, err: r.stderr, writes: r.stdout ? r.stdout.includes('"insert_document"') : null };
  };
  for (const args of [['--allow-writes'], ['--allow-writes', '--uri', 'mongodb://h'], ['--allow-writes=true'], ['--allow-writes=1'], ['--allow-writes=YES'], ['--allow-writes=on']]) {
    assert.equal(start(...args).writes, true, args.join(' '));
  }
  for (const args of [[], ['--allow-writes=false'], ['--allow-writes=0'], ['--allow-writes=No'], ['--allow-writes=off'], ['--allow-writes', '--allow-writes=false']]) {
    assert.equal(start(...args).writes, false, args.join(' '));
  }
  for (const args of [['--allow-writes='], ['--allow-writes=disabled'], ['--allow-writes', 'false'], ['--allow-writes', 'off'], ['--allow-writes', '']]) {
    const r = start(...args);
    assert.deepEqual([r.code, r.writes], [2, null], args.join(' '));
    assert.match(r.err, /--allow-writes/);
  }
});

// The replies to some lines, without a MongoDB: a tool call that gets as far as connecting fails with CONNECTS.
const CONNECTS = /^Connection strings start with/;
function replies(...lines) {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'oneleaf.js'), 'mcp', '--allow-writes'], {
    env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ONELEAF_URI: 'nowhere' }, input: lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''), encoding: 'utf8', timeout: 30000,
  });
  return r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function toolErrors(calls) {
  const out = replies(...calls.map(([name, args], id) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`));
  return out.sort((a, b) => a.id - b.id).map((x) => x.result.content[0].text);
}

test('MCP whole numbers are integers or digits, and null means not given', () => {
  const at = '"db":"d","collection":"c"';
  const tools = [['create_index', 'expireAfterSeconds', ',"keys":{"at":1}'], ['find', 'limit', ''], ['find', 'skip', ''], ['analyze_schema', 'sample', '']];
  for (const [tool, name, more] of tools) {
    const errors = (values) => toolErrors(values.map((v) => [tool, `{${at}${more},"${name}":${v}}`]));
    const bad = ['""', '" "', '[]', '[5]', '{}', 'true', 'false', '-1', '1.5', '"1.5"', '"1e3"', '"0x10"', '"5s"'];
    errors(bad).forEach((e, i) => assert.equal(e, `"${name}" must be a whole number.`, `${name}: ${bad[i]}`));
    const good = ['0', '5', '"5"', '" 7 "', 'null'];
    errors(good).forEach((e, i) => assert.match(e, CONNECTS, `${name}: ${good[i]}`));
  }
  // Also where a tool looks at whether an argument was given.
  assert.match(toolErrors([['explain_query', `{${at},"pipeline":[],"limit":null,"filter":null}`]])[0], CONNECTS);
  assert.match(toolErrors([['find', `{${at.replace('"c"', 'null')}}`]])[0], /Missing required argument "collection"/);
});

test('MCP a null expireAfterSeconds makes a plain index', { skip: !URI && 'set ONELEAF_TEST_URI to run' }, () => {
  const at = `"db":"oneleaf_mcpttl_${process.pid}","collection":"c"`;
  try {
    mcp('create_index', `{${at},"keys":{"a":1},"expireAfterSeconds":null}`);
    mcp('create_index', `{${at},"keys":{"b":1},"expireAfterSeconds":"60"}`);
    assert.deepEqual(mcp('list_indexes', `{${at}}`).indexes.map((i) => i.expireAfterSeconds), [undefined, undefined, 60]);
  } finally {
    mcp('drop_collection', `{${at}}`);
  }
});

test('MCP names every object has are not arguments', () => {
  const names = ['constructor', 'toString', '__proto__'];
  toolErrors(names.map((n) => ['list_collections', `{"db":"d","${n}":"x"}`]))
    .forEach((e, i) => assert.equal(e, `Unknown argument "${names[i]}". Allowed: db.`));
});

test('MCP never answers a message without an id, but does answer an empty batch', () => {
  const v = { jsonrpc: '2.0' };
  const silent = ['initialize', 'ping', 'tools/list', 'tools/call', 'notifications/initialized', 'nope'].map((method) => ({ ...v, method }));
  assert.deepEqual(replies(...silent, silent), []);
  const invalid = { ...v, id: null, error: { code: -32600, message: 'Invalid Request' } };
  assert.deepEqual(replies('[]'), [invalid]);
  assert.deepEqual(replies('{}'), [invalid]);
  assert.deepEqual(replies([...silent, { ...v, id: 1, method: 'ping' }]), [[{ ...v, id: 1, result: {} }]]);
  assert.deepEqual(replies({ ...v, id: 0, method: 'ping' }), [{ ...v, id: 0, result: {} }]);
});
