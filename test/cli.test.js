'use strict';
// Smoke test for the agent CLI. Needs a scratch MongoDB:
//   ONELEAF_TEST_URI=mongodb://127.0.0.1:27017 node --test test/
// It creates and then drops a database named oneleaf_clitest_<random>.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile, spawnSync } = require('node:child_process');

const URI = process.env.ONELEAF_TEST_URI;
const BIN = path.join(__dirname, '..', 'bin', 'oneleaf.js');
const DB = `oneleaf_clitest_${process.pid}_${Date.now().toString(36)}`;
const OID = '650000000000000000000001';
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-clihome-')); // never the real ~/.oneleaf
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

function cli(args, { env = { ONELEAF_URI: URI }, input } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ...env }, input, encoding: 'utf8', timeout: 30000,
  });
  const parse = (s) => { try { return JSON.parse(s); } catch (_) { return undefined; } };
  return { code: r.status, out: parse(r.stdout), err: parse(r.stderr), stdout: r.stdout, stderr: r.stderr };
}
const base = ['--db', DB, '--coll', 'users'];

if (!URI) {
  test('cli smoke test', { skip: 'set ONELEAF_TEST_URI to a scratch MongoDB to run it' }, () => {});
} else {
  test('agent CLI', async (t) => {
    t.after(async () => {
      const { MongoClient } = require('mongodb');
      const c = new MongoClient(URI);
      await c.db(DB).dropDatabase().catch(() => {});
      await c.close();
    });

    await t.test('write guard refuses without --allow-writes', () => {
      const r = cli(['insert', ...base, '--doc', '{"name":"Ada"}']);
      assert.equal(r.code, 2);
      assert.match(r.err.error, /--allow-writes/);
    });

    await t.test('insert', () => {
      let r = cli(['insert', ...base, '--doc', `{_id: ObjectId("${OID}"), name: "Ada", age: 36, joined: ISODate("2024-01-05")}`, '--allow-writes']);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.out, { insertedId: { $oid: OID } });
      r = cli(['insert', ...base, '--doc', '-', '--allow-writes'], { input: '{"name":"Bo","age":22}' });
      assert.equal(r.code, 0, r.stderr);
    });

    await t.test('dbs and collections', () => {
      assert.ok(cli(['dbs']).out.some((d) => d.name === DB));
      assert.deepEqual(cli(['collections', '--db', DB]).out.map((c) => c.name), ['users']);
    });

    await t.test('find, count, stats', () => {
      const f = cli(['find', ...base, '--filter', '{age:{$gt:30}}', '--projection', '{name:1,_id:0}']);
      assert.deepEqual(f.out.documents, [{ name: 'Ada' }]);
      assert.equal(f.out.total, 1);
      assert.deepEqual(cli(['count', ...base]).out, { count: 2 });
      assert.equal(cli(['stats', ...base]).out.count, 2);
      assert.ok(cli(['find', ...base, '--pretty']).stdout.includes('\n  "'));
    });

    await t.test('update-many and delete-many', () => {
      const many = [...base.slice(0, 2), '--coll', 'bulk'], w = '--allow-writes';
      for (const x of [1, 2, 3]) cli(['insert', ...many, '--doc', `{x: ${x}}`, w]);
      const set = ['--update', '{$set:{y:1}}'];
      assert.equal(cli(['update-many', ...many, '--filter', '{x:1}', ...set]).code, 2, 'needs --allow-writes');
      assert.equal(cli(['delete-many', ...many, '--filter', '{x:1}']).code, 2);
      for (const f of [[], ['--filter', '{}'], ['--filter', '{x:1}', '--all']]) assert.equal(cli(['delete-many', ...many, ...f, w]).code, 2);
      assert.equal(cli(['update-many', ...many, '--filter', '{x:1}', '--update', '{y:1}', w]).code, 2);
      assert.deepEqual(cli(['count', ...many]).out, { count: 3 });
      assert.deepEqual(cli(['update-many', ...many, '--filter', '{x:{$gt:1}}', ...set, w]).out, { matched: 2, modified: 2 });
      assert.deepEqual(cli(['delete-many', ...many, '--filter', '{y:1}', w]).out, { deleted: 2 });
      assert.deepEqual(cli(['delete-many', ...many, '--all', w]).out, { deleted: 1 });
    });

    await t.test('preview', () => {
      let r = cli(['preview', ...base, '--pipeline', '[{$sort:{age:1}},{$count:"n"},{$out:"copy"}]', '--limit', '1']);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.out.stages.map((s) => s.count), [2, 1, undefined]);
      r = cli(['preview', ...base, '--pipeline', '[{$nope:1},{$count:"n"}]']);
      assert.equal(r.code, 1);
      assert.equal(r.out.notRun, 1);
      assert.match(r.err.error, /Stage 1 \(\$nope\) failed/);
      assert.equal(cli(['preview', ...base, '--pipeline', '[]']).code, 2);
    });

    await t.test('schema', () => {
      const s = cli(['schema', ...base, '--sample', '50']);
      assert.equal(s.code, 0, s.stderr);
      assert.equal(s.out.sampled, 2);
      assert.deepEqual(s.out.fields.find((f) => f.path === 'joined').percent, 50);
      assert.equal(cli(['schema', ...base, '--sample', 'x']).code, 2);
    });

    await t.test('get and not found', () => {
      const g = cli(['get', ...base, '--id', OID]);
      assert.equal(g.code, 0);
      assert.equal(g.out.joined.$date, '2024-01-05T00:00:00Z');
      assert.equal(cli(['get', ...base, '--id', '650000000000000000000002']).code, 3);
    });

    await t.test('update replaces the document', () => {
      const r = cli(['update', ...base, '--id', OID, '--doc', '{"name":"Ada L."}', '--allow-writes']);
      assert.deepEqual(r.out, { matched: 1, modified: 1 });
      assert.deepEqual(cli(['get', ...base, '--id', OID]).out, { _id: { $oid: OID }, name: 'Ada L.' });
    });

    await t.test('a blank document is refused before connecting, {} is not', () => {
      const env = { ONELEAF_URI: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=2000' };
      const blank = [['insert', ...base], ['update', ...base, '--id', OID]];
      for (const c of blank) {
        for (const input of ['', ' \n']) {
          const r = cli([...c, '--doc', '-', '--allow-writes'], { env, input });
          assert.equal(r.code, 2, r.stderr);
          assert.match(r.err.error, /document is empty/);
        }
        assert.equal(cli([...c, '--doc', '  ', '--allow-writes']).code, 2);
      }
      assert.deepEqual(cli(['get', ...base, '--id', OID]).out, { _id: { $oid: OID }, name: 'Ada L.' });
      assert.deepEqual(cli(['count', ...base]).out, { count: 2 });
      const other = ['--db', DB, '--coll', 'blank'];
      assert.equal(cli(['insert', ...other, '--doc', '{_id: 1, a: 1}', '--allow-writes']).code, 0);
      assert.deepEqual(cli(['update', ...other, '--id', '1', '--doc', '-', '--allow-writes'], { input: '{}' }).out, { matched: 1, modified: 1 });
      assert.deepEqual(cli(['get', ...other, '--id', '1']).out, { _id: 1 });
      assert.equal(cli(['drop-collection', ...other, '--allow-writes', '--yes']).code, 0);
    });

    await t.test('--id 123 is a number, --id \'"123"\' a string', () => {
      const c = ['--db', DB, '--coll', 'ids'];
      for (const id of ['123', '"123"']) cli(['insert', ...c, '--doc', `{_id: ${id}}`, '--allow-writes']);
      assert.deepEqual(cli(['get', ...c, '--id', '123']).out, { _id: 123 });
      assert.deepEqual(cli(['get', ...c, '--id', '"123"']).out, { _id: '123' });
      assert.equal(cli(['drop-collection', ...c, '--allow-writes', '--yes']).code, 0);
    });

    await t.test('delete', () => {
      assert.deepEqual(cli(['delete', ...base, '--id', OID, '--allow-writes']).out, { deleted: 1 });
      assert.equal(cli(['delete', ...base, '--id', OID, '--allow-writes']).code, 3);
    });

    await t.test('aggregate, with the $out guard', () => {
      cli(['insert', ...base, '--doc', '{"name":"Cy","age":41,"tags":["x"],"addr":{"city":"Oslo"}}', '--allow-writes']);
      let r = cli(['aggregate', ...base, '--pipeline', '[{$group:{_id:null,n:{$sum:1}}}]']);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.out.documents, [{ _id: null, n: 2 }]);
      r = cli(['aggregate', ...base, '--pipeline', '[{$sort:{age:1}}]', '--limit', '1']);
      assert.equal(r.out.truncated, true);
      r = cli(['aggregate', ...base, '--pipeline', '[{$out:"copy"}]']);
      assert.equal(r.code, 2);
      assert.match(r.err.error, /--allow-writes/);
      assert.equal(cli(['aggregate', ...base, '--pipeline', '[]']).code, 2);
    });

    await t.test('indexes and explain', () => {
      assert.equal(cli(['create-index', ...base, '--keys', '{age:1}']).code, 2);
      assert.deepEqual(cli(['create-index', ...base, '--keys', '{age:1}', '--unique', '--allow-writes']).out, { name: 'age_1' });
      const idx = cli(['indexes', ...base]).out;
      assert.deepEqual(idx.map((i) => i.name), ['_id_', 'age_1']);
      assert.equal(idx[1].unique, true);
      let e = cli(['explain', ...base, '--filter', '{age:{$gt:30}}']).out;
      assert.deepEqual(e.summary.indexes, ['age_1']);
      assert.equal(e.raw, undefined);
      e = cli(['explain', ...base, '--pipeline', '[{$match:{name:"Bo"}}]', '--raw']).out;
      assert.equal(e.summary.collectionScan, true);
      assert.ok(e.raw);
      assert.equal(cli(['explain', ...base, '--pipeline', '[{$match:{}}]', '--filter', '{}']).code, 2);
      assert.deepEqual(cli(['drop-index', ...base, '--name', 'age_1', '--allow-writes']).out, { dropped: 'age_1' });
      assert.equal(cli(['drop-index', ...base, '--name', 'age_1', '--allow-writes']).code, 3);
    });

    await t.test('drop-index only drops the exact name', () => {
      const c = ['--db', DB, '--coll', 'idx'], w = '--allow-writes';
      for (const k of ['{a:1}', '{b:1}']) assert.equal(cli(['create-index', ...c, '--keys', k, w]).code, 0);
      const star = cli(['drop-index', ...c, '--name', '*', w]);
      assert.equal(star.code, 2, star.stdout);
      assert.match(star.err.error, /one index at a time/);
      for (const name of ['a', 'A_1', 'a_1 ']) assert.equal(cli(['drop-index', ...c, '--name', name, w]).code, 3, name);
      assert.deepEqual(cli(['indexes', ...c]).out.map((i) => i.name), ['_id_', 'a_1', 'b_1']);
      assert.deepEqual(cli(['drop-index', ...c, '--name', 'a_1', w]).out, { dropped: 'a_1' });
      assert.deepEqual(cli(['indexes', ...c]).out.map((i) => i.name), ['_id_', 'b_1']);
      assert.equal(cli(['drop-collection', ...c, w, '--yes']).code, 0);
    });

    await t.test('export and import round trip (JSON and CSV)', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const original = cli(['export', ...base, '--sort', '{age:1}']).stdout;
      assert.equal(JSON.parse(original).length, 2);
      for (const format of ['json', 'csv']) {
        const file = path.join(dir, `users.${format}`);
        const r = cli(['export', ...base, '--format', format, '--out', file]);
        assert.deepEqual(r.out, { exported: 2, file, format });
        assert.equal(cli(['import', '--db', DB, '--coll', `back_${format}`, '--file', file]).code, 2);
        const i = cli(['import', '--db', DB, '--coll', `back_${format}`, '--file', file, '--allow-writes']);
        assert.deepEqual(i.out, { inserted: 2, failed: 0 });
        assert.equal(cli(['export', '--db', DB, '--coll', `back_${format}`, '--sort', '{age:1}']).stdout, original);
      }
      const csv = cli(['export', ...base, '--format', 'csv', '--projection', '{_id:0,name:1,age:1}', '--sort', '{age:1}']);
      assert.equal(csv.stdout, 'name,age\nBo,22\nCy,41\n');
      // Importing the same _ids again fails per document: result on stdout, exit 1.
      const dup = cli(['import', '--db', DB, '--coll', 'back_json', '--file', '-', '--format', 'json', '--allow-writes'], { input: original });
      assert.equal(dup.code, 1);
      assert.equal(dup.out.failed, 2);
      assert.equal(cli(['import', '--db', DB, '--coll', 'x', '--file', path.join(dir, 'nope.json'), '--allow-writes']).code, 2);
      assert.equal(cli(['export', ...base, '--format', 'xml']).code, 2);
    });

    await t.test('JSON export keeps number types that plain digits would lose', async () => {
      const { MongoClient, Long, Double, Int32, Decimal128, DBRef, Code, Timestamp } = require('mongodb');
      const mongo = new MongoClient(URI);
      try {
        const nums = () => ({
          int: new Int32(5), long: Long.fromNumber(5), neg: Long.fromNumber(-7), big: Long.MAX_VALUE,
          whole: new Double(1), half: new Double(0.5), tiny: new Double(5e-324), zero: new Double(-0), huge: new Double(1e21), past53: new Double(2 ** 53),
          nan: new Double(NaN), inf: new Double(Infinity), ninf: new Double(-Infinity), dec: Decimal128.fromString('1.00'),
        });
        const c = mongo.db(DB).collection('types');
        await c.insertMany([
          { _id: Long.fromNumber(1), ...nums(), sub: { a: { ...nums() } }, list: [new Int32(1), Long.fromNumber(1), new Double(1), [new Double(2)], { x: Long.fromNumber(3) }],
            ref: new DBRef('users', Long.fromNumber(9), undefined, { rank: new Double(2) }), code: new Code('f', { n: Long.fromNumber(4) }),
            ts: new Timestamp({ t: 5, i: 1 }), at: new Date(0), text: '5', none: null },
          { _id: new Double(2), views: Long.fromNumber(5), price: new Double(1) },
        ]);
        const from = ['--db', DB, '--coll', 'types'], to = ['--db', DB, '--coll', 'types_back'];
        const out = cli(['export', ...from, '--sort', '{_id:1}']).stdout;
        assert.ok(out.includes('{"_id":{"$numberDouble":"2.0"},"views":{"$numberLong":"5"},"price":{"$numberDouble":"1.0"}}'), out);
        assert.ok(out.includes('"int":5,') && out.includes('"half":0.5,') && out.includes('"zero":{"$numberDouble":"-0.0"}'), out);
        assert.deepEqual(cli(['import', ...to, '--file', '-', '--format', 'json', '--allow-writes'], { input: out }).out, { inserted: 2, failed: 0 });

        const bytes = (coll) => mongo.db(DB).collection(coll).find({}, { raw: true, sort: { _id: 1 } }).map((b) => Buffer.from(b).toString('hex')).toArray();
        assert.deepEqual(await bytes('types_back'), await bytes('types'));
        const typed = { _id: 'double', views: 'long', price: 'double' };
        const query = Object.fromEntries(Object.entries(typed).map(([k, v]) => [k, { $type: v }]));
        assert.equal(await mongo.db(DB).collection('types_back').countDocuments(query), 1);

        // Only JSON exports are typed: find, get and CSV print plain numbers.
        const plain = { _id: 2, views: 5, price: 1 };
        assert.deepEqual(cli(['find', ...from, '--filter', '{_id:2}']).out.documents, [plain]);
        assert.deepEqual(cli(['get', ...from, '--id', '2']).out, plain);
        assert.equal(cli(['export', ...from, '--format', 'csv', '--filter', '{_id:2}']).stdout, '_id,views,price\n2,5,1\n');
      } finally { await mongo.close(); }
    });

    await t.test('export streams, and cleans up after itself', async (t) => {
      const { MongoClient } = require('mongodb');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-'));
      const tmp = path.join(dir, 'tmp'), out = path.join(dir, 'out');
      fs.mkdirSync(tmp);
      fs.mkdirSync(out);
      const mongo = new MongoClient(URI);
      t.after(async () => { await mongo.close(); fs.rmSync(dir, { recursive: true, force: true }); });
      const pad = 'x'.repeat(1024 * 1024);
      await mongo.db(DB).collection('big').insertMany(Array.from({ length: 64 }, (_, i) => ({ _id: i, pad })));
      // Dividing by n fails at document 300, long after the first ones were read.
      await mongo.db(DB).collection('bad').insertMany(Array.from({ length: 400 }, (_, i) => ({ _id: i, n: i === 300 ? 0 : 1, pad: 'y'.repeat(2000) })));
      const big = ['--db', DB, '--coll', 'big'];
      const bad = ['--db', DB, '--coll', 'bad', '--sort', '{_id:1}', '--filter', '{$expr:{$gt:[{$divide:[1,"$n"]},0]}}'];
      const env = { ONELEAF_URI: URI, TMPDIR: tmp };
      const small = { env: { ...env, NODE_OPTIONS: '--max-old-space-size=48' } };
      const sh = (script, args) => spawnSync('sh', ['-c', script, 'sh', process.execPath, BIN, ...args], { env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ...env }, encoding: 'utf8', timeout: 30000 });
      const clean = () => assert.deepEqual([fs.readdirSync(tmp), fs.readdirSync(out).filter((f) => f.startsWith('.'))], [[], []]);

      await t.test('more than fits in memory', () => {
        for (const format of ['json', 'csv']) {
          const file = path.join(out, `big.${format}`);
          const r = cli(['export', ...big, '--format', format, '--out', file], small);
          assert.equal(r.code, 0, r.stderr.slice(-500));
          assert.deepEqual(r.out, { exported: 64, file, format });
          assert.ok(fs.statSync(file).size > 64 * pad.length);
          fs.rmSync(file);
          clean();
        }
        const r = spawnSync('sh', ['-c', '"$@" | wc -c', 'sh', process.execPath, BIN, 'export', ...big, '--format', 'csv'], { env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ...small.env }, encoding: 'utf8' });
        const ids = Array.from({ length: 64 }, (_, i) => String(i).length).reduce((a, b) => a + b);
        assert.equal(Number(r.stdout), '_id,pad\n'.length + 64 * (pad.length + 2) + ids, r.stderr.slice(-500));
      });

      await t.test('CSV columns that first appear in later documents', async () => {
        await mongo.db(DB).collection('cols').insertMany([{ _id: 1, a: 'x\ny,"z"' }, { _id: 2, b: { c: '\u2028é' } }, { _id: 3, a: 'q', d: [1] }]);
        const r = cli(['export', '--db', DB, '--coll', 'cols', '--format', 'csv', '--sort', '{_id:1}'], { env });
        assert.equal(r.stdout, '_id,a,b.c,d\n1,"x\ny,""z""",,\n2,,\u2028é,\n3,q,,[1]\n');
        assert.equal(cli(['export', '--db', DB, '--coll', 'none', '--format', 'csv'], { env }).stdout, '\n');
        assert.equal(cli(['export', '--db', DB, '--coll', 'none'], { env }).stdout, '[]\n');
        clean();
      });

      await t.test('an error midway', () => {
        for (const format of ['json', 'csv']) {
          const file = path.join(out, `bad.${format}`);
          assert.equal(cli(['export', ...bad, '--format', format, '--out', file], { env }).code, 1);
          assert.ok(!fs.existsSync(file), 'no half file');
          fs.writeFileSync(file, 'precious');
          const r = cli(['export', ...bad, '--format', format, '--out', file], { env });
          assert.equal(r.code, 1);
          assert.match(r.err.error, /divide by zero/);
          assert.equal(r.stdout, '');
          assert.equal(fs.readFileSync(file, 'utf8'), 'precious');
          const std = cli(['export', ...bad, '--format', format], { env });
          assert.equal(std.code, 1);
          assert.match(std.err.error, /divide by zero/);
          clean();
        }
      });

      await t.test('--out keeps symlinks and permissions, and reports a bad path', () => {
        const file = path.join(out, 'real.json'), link = path.join(out, 'link.json'), dangling = path.join(out, 'dangling.json');
        fs.writeFileSync(file, 'old');
        fs.chmodSync(file, 0o600);
        fs.symlinkSync('real.json', link);
        fs.symlinkSync('new.json', dangling);
        const args = ['export', ...bad.slice(0, 4), '--limit', '2'];
        const body = cli(args).stdout;
        assert.equal(JSON.parse(body).length, 2);
        for (const [l, target] of [[link, file], [dangling, path.join(out, 'new.json')]]) {
          assert.deepEqual(cli([...args, '--out', l], { env }).out, { exported: 2, file: l, format: 'json' });
          assert.ok(fs.lstatSync(l).isSymbolicLink());
          assert.equal(fs.readFileSync(target, 'utf8'), body);
        }
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        for (const [p, code] of [[path.join(out, 'nope', 'x.json'), 'ENOENT'], [out, 'EISDIR'], [path.join(file, 'x.json'), 'ENOTDIR']]) {
          const r = cli([...args, '--out', p], { env });
          assert.equal(r.code, 1);
          assert.equal(r.err.error, `Could not write ${p}: ${code}`);
        }
        clean();
      });

      await t.test('--out to a pipe', { skip: process.platform === 'win32' }, () => {
        const args = ['export', ...bad.slice(0, 4), '--limit', '2'];
        const body = cli(args).stdout;
        let r = sh('"$@" --out /dev/stdout | cat', args);
        assert.equal(r.stdout, `${body}{"exported":2,"file":"/dev/stdout","format":"json"}\n`, r.stderr);
        const fifo = path.join(dir, 'fifo');
        r = sh(`mkfifo '${fifo}'; cat '${fifo}' & "$@" --out '${fifo}' >&2; wait`, args);
        assert.equal(r.stdout, body, r.stderr);
        assert.ok(fs.statSync(fifo).isFIFO());
      });

      await t.test('--out to the file that stdout or stderr goes to', { skip: process.platform === 'win32' }, () => {
        const args = ['export', ...bad.slice(0, 4), '--limit', '2'];
        const body = cli(args).stdout;
        const file = path.join(out, 'std.json');
        const done = (name) => `{"exported":2,"file":"${name}","format":"json"}\n`;
        for (const [script, want] of [
          [`"$@" --out /dev/stdout > '${file}'`, body + done('/dev/stdout')],
          [`"$@" --out /dev/stdout >> '${file}'`, 'before\n' + body + done('/dev/stdout')],
          [`"$@" --out '${file}' >> '${file}'`, 'before\n' + body + done(file)],
          [`{ echo first; "$@" --out /dev/stdout; echo last; } > '${file}'`, `first\n${body}${done('/dev/stdout')}last\n`],
          [`"$@" --out /dev/stderr 2>> '${file}'`, 'before\n' + body],
        ]) {
          fs.writeFileSync(file, 'before\n');
          const r = sh(script, args);
          assert.equal(r.status, 0, r.stderr);
          assert.equal(fs.readFileSync(file, 'utf8'), want, script);
          clean();
        }
        fs.rmSync(file);
      });

      await t.test('a reader that stops early', { skip: process.platform === 'win32' }, () => {
        for (const format of ['json', 'csv']) {
          const r = sh('{ "$@"; echo "exit $?" >&2; } | head -c 1', ['export', ...big, '--format', format]);
          assert.equal(r.stdout.length, 1);
          assert.equal(r.stderr, 'exit 0\n');
          clean();
        }
      });
    });

    await t.test('CSV import only makes a number of text that reads back the same', () => {
      const c = ['--db', DB, '--coll', 'csvnum'];
      const text = ['5.10', '1.0', '-1.50', '0.0', '-0', '007', '-07', '1234567890123456', '12345678901234567890', '1e5', '+1', '.5', '5.'];
      const numbers = ['0', '5', '-5', '5.1', '-0.25', '1200', '123456789012345'];
      const input = 'v\n' + [...text, ...numbers].join('\n') + '\n';
      assert.deepEqual(cli(['import', ...c, '--file', '-', '--format', 'csv', '--allow-writes'], { input }).out, { inserted: 20, failed: 0 });
      const docs = cli(['find', ...c, '--sort', '{_id:1}']).out.documents.map((d) => d.v);
      assert.deepEqual(docs, [...text, ...numbers.map(Number)]);
      assert.equal(cli(['export', ...c, '--format', 'csv', '--projection', '{_id:0,v:1}', '--sort', '{_id:1}']).stdout, input);
      assert.equal(cli(['drop-collection', ...c, '--allow-writes', '--yes']).code, 0);
    });

    await t.test('collections: create, rename, drop with --yes', () => {
      const d = ['--db', DB];
      assert.deepEqual(cli(['create-collection', ...d, '--coll', 'tmp', '--allow-writes']).out, { created: 'tmp', database: DB });
      assert.deepEqual(cli(['rename-collection', ...d, '--coll', 'tmp', '--to', 'tmp2', '--allow-writes']).out, { renamed: 'tmp', to: 'tmp2' });
      assert.equal(cli(['rename-collection', ...d, '--coll', 'tmp', '--to', 'tmp3', '--allow-writes']).code, 3);
      const taken = cli(['rename-collection', ...d, '--coll', 'tmp2', '--to', 'users', '--allow-writes']);
      assert.deepEqual([taken.code, taken.err], [1, { error: `A collection named "users" already exists in "${DB}".` }]);
      const noYes = cli(['drop-collection', ...d, '--coll', 'tmp2', '--allow-writes']);
      assert.equal(noYes.code, 2);
      assert.match(noYes.err.error, /--yes/);
      assert.match(noYes.err.error, /permanent/);
      assert.equal(cli(['drop-collection', ...d, '--coll', 'tmp2', '--yes']).code, 2);
      assert.deepEqual(cli(['drop-collection', ...d, '--coll', 'tmp2', '--allow-writes', '--yes']).out, { dropped: 'tmp2' });
      assert.equal(cli(['drop-collection', ...d, '--coll', 'tmp2', '--allow-writes', '--yes']).code, 3);
    });

    await t.test('drop-database guards', () => {
      assert.equal(cli(['drop-database', '--db', DB, '--allow-writes']).code, 2);
      assert.equal(cli(['drop-database', '--db', 'admin', '--allow-writes', '--yes']).code, 2);
      assert.equal(cli(['drop-database', '--db', `${DB}_missing`, '--allow-writes', '--yes']).code, 3);
    });

    await t.test('drop-database', () => {
      const scratch = `${DB}_drop`;
      cli(['create-collection', '--db', scratch, '--coll', 'a', '--allow-writes']);
      assert.deepEqual(cli(['drop-database', '--db', scratch, '--allow-writes', '--yes']).out, { dropped: scratch });
      assert.ok(!cli(['dbs']).out.some((x) => x.name === scratch));
    });

    await t.test('usage errors exit 2', () => {
      assert.equal(cli(['find', '--db', DB]).code, 2);
      assert.equal(cli(['find', ...base, '--filter', '{nope']).code, 2);
      assert.equal(cli(['find', ...base, '--wat', '1']).code, 2);
      const r = cli(['dbs'], { env: {} });
      assert.equal(r.code, 2);
      assert.match(r.err.error, /ONELEAF_URI/);
    });

    await t.test('--help prints usage for every command', () => {
      const { COMMANDS } = require('../lib/cli');
      for (const name of Object.keys(COMMANDS)) {
        const r = spawnSync(process.execPath, [BIN, name, '--help'], { encoding: 'utf8' });
        assert.equal(r.status, 0, `${name}: ${r.stderr}`);
        assert.match(r.stdout, new RegExp(`^oneleaf ${name}:`), name);
      }
      const top = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' }).stdout;
      for (const name of Object.keys(COMMANDS)) assert.ok(top.includes(name), `top-level help mentions ${name}`);
    });

    await t.test('import only reads UTF-8', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneleaf-utf8-'));
      const at = ['--db', DB, '--coll', 'encodings'];
      const bytes = (enc, text) => Buffer.from(text, enc);
      const csv = 'name\nJosé\n';
      try {
        const bad = { latin1: bytes('latin1', csv), 'UTF-16': bytes('utf16le', '\ufeff' + csv), 'UTF-16 without BOM': bytes('utf16le', 'name\nJose\n'), 'UTF-16 BE': bytes('utf16le', 'name\nJose\n').swap16() };
        for (const [name, data] of Object.entries(bad)) {
          const file = path.join(dir, 'bad.csv');
          fs.writeFileSync(file, data);
          for (const [arg, input] of [[file], ['-', data]]) {
            const r = cli(['import', ...at, '--file', arg, '--allow-writes'], { input });
            assert.equal(r.code, 2, `${name} ${arg}: ${r.stdout}${r.stderr}`);
            assert.match(r.err.error, /UTF-8/, name);
          }
        }
        assert.deepEqual(cli(['count', ...at]).out, { count: 0 });

        // A byte order mark, and a real U+FFFD, are fine.
        const good = path.join(dir, 'good.csv');
        fs.writeFileSync(good, '\ufeffname\nJosé \ufffd\n');
        for (const [arg, input] of [[good], ['-', fs.readFileSync(good)]]) {
          assert.deepEqual(cli(['import', ...at, '--file', arg, '--allow-writes'], { input }).out, { inserted: 1, failed: 0 });
        }
        assert.deepEqual(cli(['find', ...at, '--projection', '{_id:0}']).out.documents, [{ name: 'José \ufffd' }, { name: 'José \ufffd' }]);

        const big = path.join(dir, 'big.ndjson');
        fs.writeFileSync(big, `${JSON.stringify({ a: 'é'.repeat(5e6) })}\n`.repeat(3));
        assert.deepEqual(cli(['import', ...at, '--file', big, '--allow-writes']).out, { inserted: 3, failed: 0 });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

// The rest needs no MongoDB: a command that gets as far as connecting fails with this error.
const NOWHERE = { ONELEAF_URI: 'nowhere' };
const CONNECTS = /^Connection strings start with/;

test('--doc - only reads UTF-8', () => {
  const insert = (input) => cli(['insert', '--db', 'd', '--coll', 'c', '--doc', '-', '--allow-writes'], { env: NOWHERE, input });
  for (const input of [Buffer.from('{"name":"José"}', 'latin1'), Buffer.from('\ufeff{"name":"José"}', 'utf16le')]) {
    const r = insert(input);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.err.error, /UTF-8/);
  }
  assert.match(insert('\ufeff{"name":"José \ufffd"}').err.error, CONNECTS);
});

test('on/off flags only take a clear yes or no', () => {
  const run = (...flags) => cli(['drop-collection', '--db', 'd', '--coll', 'c', ...flags], { env: NOWHERE });
  for (const v of ['true', '1', 'yes', 'on', 'ON', 'True']) assert.match(run(`--allow-writes=${v}`, `--yes=${v}`).err.error, CONNECTS, v);
  for (const v of ['false', '0', 'no', 'off', 'OFF', 'False']) {
    assert.match(run(`--allow-writes=${v}`, '--yes').err.error, /needs --allow-writes/, v);
    assert.match(run('--allow-writes', `--yes=${v}`).err.error, /needs --yes/, v);
  }
  for (const v of ['', ' ', 'disabled', 'n', '2', 'mongodb://bob:s3cret@h/x']) {
    for (const name of ['allow-writes', 'yes', 'all', 'unique', 'sparse', 'pretty', 'raw']) {
      const r = run('--allow-writes', '--yes', `--${name}=${v}`);
      assert.equal(r.code, 2, `--${name}=${v}`);
      assert.match(r.err.error, new RegExp(`^--${name} .*true or false`));
      assert.doesNotMatch(r.stderr, /s3cret/);
    }
  }
});

test('a connection string in the wrong place is never printed', async () => {
  const start = (args) => new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ...NOWHERE }, timeout: 30000 }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })).stdin.end();
  });
  const at = ['--db', 'd', '--coll', 'c'];
  for (const uri of [
    'mongodb://bob:s3cret@h/x', 'mongodb+srv://bob:s3cret@h/x', 'MongoDB://bob:s3cret@h/x', 'bob:s3cret@h/x', 'bob:s3cret=s3cret@h/x',
    'mongodb://bob:p@s3cret:s3cret@h/x', 'mongodb://bob:%73s3cret%40@h/x', `mongodb://bob:a'b "s3cret@h/x`,
    'mongodb://h/?tls=true&tlsCertificateKeyFilePassword=s3cret', 'mongodb://h/?proxyHost=p&proxyPassword=a s3cret',
    'mongodb://h/?authMechanismProperties=AWS_SESSION_TOKEN:s3cret',
  ]) {
    await Promise.all([
      [uri], ['serve', uri], ['serve', `--url=${uri}`], [`--${uri}`], ['serve', '--port', uri], ['serve', '--host', uri], [`--host=${uri}`], ['--uri', uri],
      ['mcp', uri], ['mcp', `--url=${uri}`], ['mcp', '--url', uri], ['mcp', `--${uri}`], ['mcp', `--allow-writes=${uri}`], ['mcp', '--allow-writes', uri],
      ['find', uri], ['find', `--${uri}`], ['find', `--${uri}`, 'x'], ['find', ...at, '--url', uri], ['find', ...at, '--pretty', uri], ['find', ...at, '--limit', uri],
      ['find', ...at, '--filter', uri], ['find', ...at, '--filter', `{a: ${uri}}`], ['aggregate', ...at, '--pipeline', uri], ['export', ...at, '--format', uri],
    ].map(async (args) => {
      const r = await start(args);
      assert.equal(typeof r.code, 'number', `${args.join(' ')} must not start a server`);
      assert.ok(r.stderr, args.join(' '));
      assert.doesNotMatch(r.stdout + r.stderr, /s3cret/, args.join(' '));
    }));
  }
  const { redact } = require('../lib/cli');
  for (const text of ['No file at mongodb://bob:s3cret@h/x.', 'Could not write /tmp/mongodb:/bob:s3cret@h/x: ENOENT', `No collection "mongodb+srv://bob:p@a'b "s3cret@h" in "d".`]) {
    assert.doesNotMatch(redact(text), /s3cret/);
  }
  for (const text of ['No file at C:\\code\\@me\\a.json.', 'connect ECONNREFUSED 127.0.0.1:1', 'Connection strings start with mongodb:// or mongodb+srv://']) assert.equal(redact(text), text);
  redact('a'.repeat(1e6)); // quick, also for a long message
  redact('ab:'.repeat(3e5));
  assert.doesNotMatch(cli(['serve', 'proxyPassword=s3cret']).stderr, /s3cret/);

  assert.match(cli(['mongodb://h']).stderr, /ONELEAF_URI.*--uri/);
  assert.match(cli(['mcp', 'mongodb://h'], { input: '' }).stderr, /ONELEAF_URI.*--uri/);
  assert.match(cli(['serve', 'mongodb://h']).stderr, /paste/);
  assert.match(cli(['serve', '--wat=1']).stderr, /Unknown option "--wat"/);
});

test('number flags only take digits', () => {
  const at = ['--db', 'd', '--coll', 'c'];
  const index = ['create-index', ...at, '--keys', '{at:1}', '--allow-writes', '--ttl'];
  const commands = [index, ['find', ...at, '--limit'], ['find', ...at, '--skip'], ['schema', ...at, '--sample']];
  for (const args of commands) {
    const name = args[args.length - 1];
    for (const v of ['', ' ', '\t', '-1', '1.5', '1e3', '0x10', '5s', 'Infinity', '9'.repeat(400)]) {
      const r = cli([...args, v], { env: NOWHERE });
      assert.equal(r.code, 2, `${name} ${JSON.stringify(v)}`);
      assert.equal(r.err.error, `${name} must be a whole number.`, JSON.stringify(v));
    }
    for (const v of ['0', '20', ' 7 ']) assert.match(cli([...args, v], { env: NOWHERE }).err.error, CONNECTS, `${name} ${v}`);
  }
});

test('an empty --uri never falls back to ONELEAF_URI', () => {
  for (const args of [['--uri', ''], ['--uri='], ['--uri', ' '], ['--uri']]) {
    for (const command of [['dbs'], ['insert', '--db', 'd', '--coll', 'c', '--doc', '{}', '--allow-writes'], ['mcp'], ['mcp', '--allow-writes']]) {
      const r = cli([...command, ...args], { env: NOWHERE, input: '' });
      assert.equal(r.code, 2, `${command[0]} ${args}: ${r.stderr}`);
      assert.match(r.stderr, /--uri needs a/);
      assert.equal(r.stdout, '');
    }
  }
  const swallowed = cli(['mcp', '--uri', '--allow-writes'], { env: NOWHERE, input: '' });
  assert.equal(swallowed.code, 2, swallowed.stderr);
  assert.match(swallowed.stderr, /--uri needs a/);
});

test('names every object has are not options', () => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    const r = cli(['find', '--db', 'd', '--coll', 'c', `--${name}`, 'x'], { env: NOWHERE });
    assert.equal(r.code, 2);
    assert.match(r.err.error, new RegExp(`^Unknown option --${name} for "find"`));
  }
});

test("a server's raw reply is never printed as a result", () => {
  // MongoWriteConcernError has a result too.
  const script = `
    const { MongoWriteConcernError } = require('mongodb');
    const db = require('./lib/db');
    db.connect = async () => ({});
    db.insertDocument = async () => { throw new MongoWriteConcernError({ ok: 1, n: 1, writeConcernError: { code: 100, errmsg: 'Not enough nodes' } }); };
    db.importDocs = async () => ({ inserted: 1, failed: 1, firstError: 'no' });
    require('./lib/cli').run(process.argv[1], process.argv.slice(2));`;
  const run = (...args) => spawnSync(process.execPath, ['-e', script, '--', ...args, '--db', 'd', '--coll', 'c', '--allow-writes'], {
    cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ONELEAF_HOME: HOME, ...NOWHERE }, input: '[]', encoding: 'utf8', timeout: 30000,
  });
  const r = run('insert', '--doc', '{}');
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', '{"error":"Not enough nodes"}\n']);
  const own = run('import', '--file', '-');
  assert.deepEqual([own.status, own.stdout], [1, '{"inserted":1,"failed":1,"firstError":"no"}\n'], own.stderr);
});
