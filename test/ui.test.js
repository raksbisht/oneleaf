'use strict';
// Browser checks with a faked API, so they need no MongoDB. They run where Playwright is installed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) { /* skipped below */ }

const DOC = { _id: 1, a: 2 };
const REPLIES = {
  meta: { saved: [] },
  connect: { connId: '1', label: 'x', databases: [{ name: 'd' }], saved: [] },
  databases: { databases: [{ name: 'd' }] },
  collections: { collections: [{ name: 'c', type: 'collection' }] },
  find: { total: 1, skip: 0, limit: 20, documents: [DOC] },
  get: { document: DOC },
};

test('document editor in the browser', { skip: !chromium && 'needs Playwright' }, async (t) => {
  const browser = await chromium.launch();
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');
  const open = async (calls = [], replies = {}, db, prepare) => {
    const page = await browser.newPage();
    if (prepare) await prepare(page);
    await page.route('**/*', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      const action = pathname.replace('/api/', '');
      calls.push(action);
      if (action === 'insert') await new Promise((r) => setTimeout(r, 200));
      if (typeof replies[action] === 'function') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(await replies[action](route.request().postDataJSON())) });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(replies[action] || REPLIES[action] || {}) });
    });
    await page.goto('http://oneleaf.test/');
    await page.click('#connect-btn');
    if (db) await page.click(db); // only a single database opens by itself
    await page.click('.coll-row');
    await page.waitForSelector('tr[data-i="0"]');
    return page;
  };
  try {
    await t.test('Escape cancels the discard dialog and keeps the edits', async () => {
      const page = await open();
      await page.click('tr[data-i="0"]');
      await page.fill('#d-text', '{"a": 3}');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.scrim');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.scrim').count(), 0);
      assert.equal(await page.inputValue('#d-text'), '{"a": 3}');
    });
    await t.test('creating and renaming ask before they discard edits', async () => {
      const text = '{"a": 3}';
      const actions = {
        newCollection: { start: '.db-row .add', fill: ['#m-input'], call: 'createCollection' },
        newDatabase: { start: '#new-db', fill: ['#m-db', '#m-coll'], call: 'createCollection' },
        renameCollection: { start: '#c-rename', fill: ['#m-input'], call: 'renameCollection' },
      };
      for (const [name, { start, fill, call }] of Object.entries(actions)) {
        const calls = [];
        let release;
        const page = await open(calls, { [call]: () => new Promise((r) => { release = () => r({}); }) });
        const title = page.locator('.scrim h3'), yes = page.locator('.scrim [data-a=yes]');
        const begin = () => page.dispatchEvent(start, 'click'); // the open drawer covers Rename, but the keyboard still reaches it
        const submit = async (coll) => {
          for (const box of fill) await page.fill(box, box === '#m-db' ? 'd2' : coll);
          await yes.click();
          while (!release) await page.waitForTimeout(10);
        };
        await page.click('tr[data-i="0"]');
        await page.fill('#d-text', text);
        await begin();
        assert.equal(await title.textContent(), 'Discard your changes?', name);
        await page.click('.scrim [data-a=no]');
        await page.waitForTimeout(100);
        assert.equal(await page.locator('.scrim').count(), 0, name);
        assert.equal(await page.inputValue('#d-text'), text, name);
        assert.ok(!calls.includes(call), name);

        await begin();
        await yes.click();
        await submit('c2');
        release();
        await page.waitForFunction(() => document.querySelector('#main h1').textContent === 'c2');
        assert.equal(await page.locator('.scrim, .drawer.open').count(), 0, `${name} asks once`);

        // Edits made while the server is still working are kept too.
        release = null;
        await page.click('tr[data-i="0"]');
        await begin();
        await submit('c3');
        await page.click('tr[data-i="0"]');
        await page.fill('#d-text', text);
        release();
        await title.waitFor();
        assert.equal(await title.textContent(), 'Discard your changes?', name);
        await page.click('.scrim [data-a=no]');
        assert.equal(await page.inputValue('#d-text'), text, name);
        assert.equal(await page.locator('.drawer.open').count(), 1, name);
        assert.equal(await page.textContent('#main h1'), name === 'renameCollection' ? 'c3' : 'c2', name);
        if (name === 'renameCollection') {
          const sent = page.waitForRequest('**/api/replace');
          await page.click('#d-save');
          assert.equal((await sent).postDataJSON().coll, 'c3', 'saves to the renamed collection');
        }
      }
    });
    await t.test('dropping or deleting one thing keeps the edits made to another meanwhile', async () => {
      const text = '{"a": 3}';
      let release;
      const databases = [{ name: 'd' }, { name: 'e' }];
      const slow = () => new Promise((r) => { release = () => r({}); });
      const page = await open([], {
        connect: { ...REPLIES.connect, databases }, databases: { databases }, dropCollection: slow, dropDatabase: slow, remove: slow,
        collections: { collections: [{ name: 'c', type: 'collection' }, { name: 'c2', type: 'collection' }] },
        find: { total: 2, skip: 0, limit: 20, documents: [DOC, { _id: 2, a: 2 }] },
      }, '.db-row[data-db=d]');
      const drop = async (start, typed) => {
        release = null;
        await page.click(start);
        if (typed) await page.fill('#m-input', typed);
        await page.click('.scrim [data-a=yes]');
        while (!release) await page.waitForTimeout(10);
      };
      const edit = async (row) => { await page.click(`tr[data-i="${row}"] td:first-child`); await page.fill('#d-text', text); };
      const kept = async (what) => {
        release();
        await page.waitForTimeout(300);
        assert.equal(await page.locator('.drawer.open').count(), 1, what);
        assert.equal(await page.inputValue('#d-text'), text, what);
        await page.keyboard.press('Escape');
        await page.click('.scrim [data-a=yes]');
      };
      await page.click('tr[data-i="0"]');
      await drop('#d-delete');
      await edit(1);
      await kept('delete');

      await drop('#c-drop', 'c');
      await page.click('.coll-row[data-coll=c2]');
      await edit(0);
      await kept('drop collection');

      await page.click('.db-row[data-db=e]');
      await page.waitForSelector('.coll-row[data-db=e]');
      await page.click('.db-row[data-db=d]');
      await drop('#db-drop', 'd');
      await page.click('.db-row[data-db=e]');
      if (!(await page.locator('.coll-row[data-db=e]').count())) await page.click('.db-row[data-db=e]');
      await page.click('.coll-row[data-db=e][data-coll=c]');
      await edit(0);
      await kept('drop database');
    });
    await t.test('Ctrl+S does nothing once the editor is closed', async () => {
      const calls = [];
      const page = await open(calls);
      await page.click('#q-insert');
      await page.keyboard.press('Escape');
      await page.waitForSelector('#drawer:not(.open)', { state: 'attached' });
      await page.keyboard.press('Control+s');
      await page.waitForTimeout(100);
      assert.equal(calls.filter((c) => c === 'insert').length, 0);
    });
    await t.test('saving twice quickly inserts once, and saving works again after', async () => {
      const calls = [];
      const page = await open(calls);
      const inserts = () => calls.filter((c) => c === 'insert').length;
      for (const expected of [1, 2]) {
        await page.click('#q-insert');
        await page.fill('#d-text', '{"z": 1}');
        await page.keyboard.press('Control+s');
        await page.keyboard.press('Control+s');
        await page.waitForSelector('#drawer:not(.open)', { state: 'attached' });
        assert.equal(inserts(), expected);
      }
    });
    await t.test('text typed while a save is running is kept, and still unsaved', async () => {
      const waiting = {}, sent = [];
      const slow = (action, reply) => (b) => { sent.push({ action, ...b }); return new Promise((r) => { waiting[action] = () => { delete waiting[action]; r(reply); }; }); };
      const saved = { _id: 1, a: 3, server: true };
      const page = await open([], {
        find: { total: 2, skip: 0, limit: 20, documents: [DOC, { _id: 2, a: 'other' }] },
        replace: slow('replace', { matched: 1 }), get: slow('get', { document: saved }), insert: slow('insert', { insertedId: { $oid: '650000000000000000000001' } }),
      });
      const release = async (action) => { while (!waiting[action]) await page.waitForTimeout(10); waiting[action](); };
      const idle = () => page.waitForFunction(() => !document.querySelector('#d-save').disabled);
      const text = () => page.inputValue('#d-text');
      const asks = async () => { await page.click('#d-close'); await page.waitForSelector('.scrim'); };

      // Typed while the document is replaced, or while it is read back.
      for (const during of ['replace', 'get']) {
        await page.click('tr[data-i="0"] td:first-child');
        await page.fill('#d-text', '{"a": 3}');
        await page.keyboard.press('Control+s');
        if (during === 'get') await release('replace');
        while (!waiting[during]) await page.waitForTimeout(10);
        await page.press('#d-text', 'ArrowLeft');
        await page.keyboard.type('4');
        if (during === 'replace') await release('replace');
        await release('get');
        await idle();
        assert.equal(await text(), '{"a": 34}', during);
        await page.keyboard.type('5');
        assert.equal(await text(), '{"a": 345}', 'the cursor stays');
        await asks();
        await page.click('.scrim [data-a=no]');
        await page.press('#d-text', 'Control+s');
        await release('replace'); await release('get');
        await idle();
        assert.deepEqual([sent.at(-2).id, sent.at(-2).doc], [1, '{"a": 345}']);
        assert.deepEqual(JSON.parse(await text()), saved, 'shows the stored document when nothing was typed');
        await page.click('#d-close');
        await page.waitForSelector('#drawer:not(.open)', { state: 'attached' });
      }

      // Another document opened during the save is left alone.
      await page.click('tr[data-i="0"] td:first-child');
      await page.fill('#d-text', '{"a": 3}');
      await page.keyboard.press('Control+s');
      await asks();
      await page.click('.scrim [data-a=yes]');
      await page.click('tr[data-i="1"] td:first-child');
      await release('replace'); await release('get');
      await page.waitForTimeout(100);
      assert.deepEqual(JSON.parse(await text()), { _id: 2, a: 'other' });
      await page.click('#d-close');

      // A new document: what was typed goes on as an edit of the inserted one, not as a second insert.
      await page.click('#q-insert');
      await page.fill('#d-text', '{"n": 1}');
      await page.keyboard.press('Control+s');
      while (!waiting.insert) await page.waitForTimeout(10);
      await page.fill('#d-text', '{"n": 12}');
      await release('insert');
      await idle();
      assert.equal(await page.locator('.drawer.open').count(), 1);
      assert.equal(await text(), '{"n": 12}');
      assert.deepEqual(await page.locator('#d-title, #d-id').allTextContents(), ['Edit document', '650000000000000000000001']);
      assert.equal(await page.isVisible('#d-delete'), true);
      await asks();
      await page.click('.scrim [data-a=no]');
      await page.press('#d-text', 'Control+s');
      await release('replace'); await release('get');
      await idle();
      const { action, id, doc } = sent.at(-2);
      assert.deepEqual([action, id, doc], ['replace', { $oid: '650000000000000000000001' }, '{"n": 12}']);
      assert.equal(sent.filter((x) => x.action === 'insert').length, 1);
    });
    await t.test('Duplicate keeps text it cannot read, and says why', async () => {
      const calls = [];
      const page = await open(calls);
      await page.click('tr[data-i="0"]');
      const before = calls.length;
      const texts = { '{"a": 3,': /isn't valid JSON/, "{a: 3, r: ObjectId('650000000000000000000001')}": /isn't valid JSON/, '': /isn't valid JSON/, null: /JSON object/, 5: /JSON object/, '[]': /JSON object/ };
      for (const [text, error] of Object.entries(texts)) {
        await page.fill('#d-text', text);
        await page.click('#d-dup');
        assert.equal(await page.inputValue('#d-text'), text);
        assert.match(await page.textContent('#d-error'), error, text);
        assert.equal(await page.textContent('#d-title'), 'Edit document', text);
      }
      assert.equal(calls.length, before);
      await page.fill('#d-text', '{"_id": 1, "a": 3}');
      await page.click('#d-dup');
      assert.deepEqual(JSON.parse(await page.inputValue('#d-text')), { a: 3 });
      assert.equal(await page.textContent('#d-error'), '');
      assert.equal(await page.textContent('#d-title'), 'Insert document');
    });
    await t.test('Duplicate keeps every digit, and leaves out only the _id at the top', async () => {
      const page = await open();
      await page.click('tr[data-i="0"]');
      await page.fill('#d-text', String.raw`{"_id": 9007199254740993, "n": 9007199254740993, "list": [-9223372036854775808, 1.50], "long": {"$numberLong": "9007199254740995"},
        "sub": {"_id": 9007199254740997}, "text": "a \"9007199254740993\": 9007199254740993", "\u005fid": 2}`);
      await page.click('#d-dup');
      assert.equal(await page.inputValue('#d-text'), String.raw`{
  "n": 9007199254740993,
  "list": [
    -9223372036854775808,
    1.50
  ],
  "long": {
    "$numberLong": "9007199254740995"
  },
  "sub": {
    "_id": 9007199254740997
  },
  "text": "a \"9007199254740993\": 9007199254740993"
}`);
      assert.equal(await page.textContent('#d-title'), 'Insert document');
    });
    await t.test('a document that changed since it was opened is only replaced when confirmed', async () => {
      const sent = [], calls = [];
      let stored = DOC;
      const page = await open(calls, {
        find: () => ({ total: 1, skip: 0, limit: 20, documents: [stored] }),
        get: () => ({ document: stored }),
        replace: (b) => {
          sent.push(b);
          if (b.expected && b.expected !== JSON.stringify(stored)) return { error: 'This document changed since you opened it.', changed: true };
          stored = { _id: 1, ...JSON.parse(b.doc) };
          return { matched: 1 };
        },
      });
      const text = '{"a": 3}', idle = () => page.waitForFunction(() => !document.querySelector('#d-save').disabled);
      await page.click('tr[data-i="0"]');
      stored = { _id: 1, a: 2, merged: true };
      await page.fill('#d-text', text);
      await page.click('#d-save');
      await page.waitForSelector('.scrim', { timeout: 2000 });
      assert.match(await page.textContent('.scrim h3'), /changed/);
      await page.click('.scrim [data-a=no]');
      await idle();
      assert.equal(await page.inputValue('#d-text'), text, 'the typed text is kept');
      assert.match(await page.textContent('#d-error'), /changed since you opened it/);
      assert.equal(stored.merged, true);
      assert.equal(sent.length, 1);

      // The list was read again, so opening it from there shows the new version, and that can be saved.
      await page.click('#d-close');
      await page.click('.scrim [data-a=yes]');
      await page.click('tr[data-i="0"]');
      assert.deepEqual(JSON.parse(await page.inputValue('#d-text')), stored);
      for (const a of [4, 5]) { // the second save starts from what the first one stored
        await page.fill('#d-text', `{"a": ${a}, "merged": true}`);
        await page.click('#d-save');
        await idle();
        assert.equal(await page.locator('.scrim').count(), 0);
        assert.deepEqual(stored, { _id: 1, a, merged: true });
      }

      stored = { _id: 1, a: 6 };
      await page.fill('#d-text', text);
      await page.click('#d-save');
      await page.click('.scrim [data-a=yes]');
      await idle();
      assert.deepEqual(stored, { _id: 1, a: 3 });
      assert.equal(await page.textContent('#d-error'), '');
    });
    await t.test('an aggregation that writes makes the Documents tab load again', async () => {
      for (const [pipeline, reply, loads] of [['[{"$merge":"c"}]', {}, 2], ['[{"$merge":"c"}]', { error: 'Failed partway.' }, 2], ['[{"$match":{}}]', {}, 1]]) {
        const calls = [];
        const page = await open(calls, { aggregate: { documents: [], count: 0, ...reply } });
        await page.click('[data-tab=agg]');
        await page.click('[data-m=text]');
        await page.fill('#a-pipe', pipeline);
        await page.click('#a-run');
        if (loads > 1) await page.click('.scrim [data-a=yes]');
        await page.waitForFunction(() => !document.querySelector('#a-results').classList.contains('loading') && document.querySelector('#a-results').textContent);
        while (!calls.includes('aggregate')) await page.waitForTimeout(10);
        await page.waitForTimeout(100);
        await page.click('[data-tab=docs]');
        await page.waitForSelector('tr[data-i="0"]');
        assert.equal(calls.filter((x) => x === 'find').length, loads, pipeline);
      }
    });
    await t.test('a fresh duplicate counts as unsaved', async () => {
      const page = await open();
      const closed = () => page.waitForSelector('#drawer:not(.open)', { state: 'attached' });
      for (const text of [null, '{"_id": 1, "a": 3}']) {
        await page.click('tr[data-i="0"] td:first-child');
        if (text) await page.fill('#d-text', text);
        await page.click('#d-dup');
        const copied = await page.inputValue('#d-text');
        for (const leave of [() => page.keyboard.press('Escape'), () => page.click('.coll-row')]) {
          await leave();
          await page.waitForSelector('.scrim', { timeout: 2000 });
          await page.click('.scrim [data-a=no]');
          assert.equal(await page.inputValue('#d-text'), copied);
        }
        await page.click('#d-save');
        await closed();
      }
      // Once it is saved or discarded nothing is left to ask about.
      await page.click('#q-insert');
      await page.click('#d-close');
      await closed();
      assert.equal(await page.locator('.scrim').count(), 0);
    });
    await t.test('only the insert of a duplicate names the document it was copied from', async () => {
      const sent = [], newId = { $oid: '650000000000000000000001' };
      let release, fail = true;
      const page = await open([], {
        find: { total: 2, skip: 0, limit: 20, documents: [{ _id: '1', a: 2 }, { _id: 2, a: 2 }] },
        insert: (b) => { sent.push(b); if (fail) { fail = false; return { error: 'Refused.' }; } return { insertedId: newId }; },
        replace: (b) => { sent.push(b); return new Promise((r) => { release = () => r({ matched: 1 }); }); },
      });
      const closed = () => page.waitForSelector('#drawer:not(.open)', { state: 'attached' });
      const row = (i) => page.click(`tr[data-i="${i}"] td:first-child`);
      const save = async () => { await page.click('#d-save'); await closed(); return sent.at(-1); };
      const discard = async () => { await page.click('#d-close'); await page.click('.scrim [data-a=yes]'); await closed(); };
      const insertNew = async () => { await page.click('#q-insert'); await page.fill('#d-text', '{"n": 1}'); };

      await row(0);
      await page.click('#d-dup');
      await page.click('#d-save');
      await page.waitForFunction(() => /Refused/.test(document.querySelector('#d-error').textContent));
      assert.equal((await save()).like, '1', 'also after an insert that failed');
      assert.equal(sent.length, 2);
      await insertNew();
      assert.ok(!('like' in await save()), 'after a saved duplicate');
      await row(0);
      await page.click('#d-dup');
      await discard();
      await insertNew();
      assert.ok(!('like' in await save()), 'after a discarded duplicate');

      // During a save: that save goes on for the original, and the copy is inserted once, as its own document.
      await row(1);
      await page.fill('#d-text', '{"_id": 2, "a": 3}');
      await page.click('#d-save');
      while (!release) await page.waitForTimeout(10);
      await page.click('#d-dup');
      release();
      await page.waitForFunction(() => /Saved/.test(document.querySelector('#toast').textContent));
      await page.waitForTimeout(100);
      assert.equal(await page.textContent('#d-title'), 'Insert document');
      assert.deepEqual(JSON.parse(await page.inputValue('#d-text')), { a: 3 });

      // Text typed while the copy is inserted edits that copy, and a duplicate of it is copied from there.
      const inserting = page.waitForRequest('**/api/insert');
      await page.click('#d-save');
      assert.equal((await inserting).postDataJSON().like, 2);
      await page.fill('#d-text', '{"a": 34}');
      await page.waitForFunction(() => document.querySelector('#d-title').textContent === 'Edit document');
      await page.click('#d-dup');
      const last = await save();
      assert.deepEqual([last.like, JSON.parse(last.doc)], [newId, { a: 34 }]);
    });
    await t.test('the Schema tab shows fields as text, and an error when it fails', async () => {
      const value = '<img src=x onerror=alert(1)>';
      const field = { path: `a.${value}`, documents: 1, percent: 50, types: [{ type: 'string', count: 1, percent: 100 }], distinct: 1, values: [{ value, count: 1 }] };
      let page = await open([], { schema: { sampled: 2, fields: [field] } });
      await page.click('[data-tab=schema]');
      await page.waitForSelector('.schema tbody tr');
      const text = await page.locator('.schema tbody tr').textContent();
      assert.ok(text.includes(`a.${value}`) && text.includes('string') && text.includes('50%'), text);
      assert.equal(await page.locator('.schema img').count(), 0);
      page = await open([], { schema: { error: 'No access.' } });
      await page.click('[data-tab=schema]');
      await page.waitForFunction(() => /No access/.test(document.querySelector('#s-results').textContent));
    });
    await t.test('Preview stages shows every stage, and never asks to write', async () => {
      const calls = [];
      const bad = '<img src=x onerror=alert(1)>';
      const page = await open(calls, { preview: { stages: [
        { stage: '$match', definition: { $match: { a: bad } }, count: 10000, countMore: true, documents: [{ a: bad }] },
        { stage: '$limit', definition: { $limit: 1 }, count: 0, documents: [] },
        { stage: '$project', definition: { $project: {} }, error: `Bad ${bad}` },
      ], notRun: 2 } });
      await page.click('[data-tab=agg]');
      await page.click('[data-m=text]');
      await page.fill('#a-pipe', '[{"$match":{}},{"$out":"x"}]');
      await page.click('#a-preview');
      await page.waitForSelector('.stage');
      const text = await page.locator('#a-results').textContent();
      for (const part of ['10,000+ documents, first 1 shown', 'Nothing comes out', `failed: Bad ${bad}`, "2 later stages weren't run"]) assert.ok(text.includes(part), `${part} in ${text}`);
      assert.equal(await page.locator('#a-results img').count(), 0);
      assert.equal(await page.locator('.scrim').count(), 0);
      await page.click('#tab-body [data-v=json]');
      assert.equal(await page.locator('.stage .jsonlist .doc').count(), 1);
      assert.ok(!calls.includes('aggregate'));
    });
    await t.test('the pipeline builder: cards, text, order, switching off and suggestions', async () => {
      const page = await open([], {
        preview: { stages: [{ stage: '$match', definition: {}, count: 1, documents: [{ total: 1, addr: { city: 'x' } }] }] },
        schema: { sampled: 1, fields: ['status', 'items', 'items[]', 'items[].sku', 'my field'].map((path) => ({ path, documents: 1, percent: 100, types: [] })) },
        aggregate: { documents: [{ done: 1 }], count: 1, truncated: false, limit: 50, ms: 1 },
      });
      const text = async () => { await page.click('[data-m=text]'); const v = await page.inputValue('#a-pipe'); await page.click('[data-m=cards]'); return v; };
      const ops = () => page.locator('.card select').evaluateAll((all) => all.map((x) => x.value));
      await page.click('[data-tab=agg]');
      await page.waitForSelector('.card .out table');

      // Text keeps the way it was typed, whatever is inside its strings.
      await page.click('[data-m=text]');
      const typed = `[{ $match: { a: "x, }] \\" $out", b: ObjectId('650000000000000000000001') } }, {'$sort': {\n    n: 1,\n  }}, { "$limit": 5 },]`;
      await page.fill('#a-pipe', typed);
      await page.click('[data-m=cards]');
      assert.deepEqual(await ops(), ['$match', '$sort', '$limit']);
      assert.equal(await page.locator('.card textarea').first().inputValue(), `{ a: "x, }] \\" $out", b: ObjectId('650000000000000000000001') }`);
      const first = await text();
      assert.equal(await text(), first, 'nothing changes on the way there and back');

      // Text that is not a pipeline stays text.
      await page.click('[data-m=text]');
      await page.fill('#a-pipe', '[{ $match: { a: 1 }');
      await page.click('[data-m=cards]');
      assert.equal(await page.inputValue('#a-pipe'), '[{ $match: { a: 1 }');
      await page.fill('#a-pipe', typed);
      await page.click('[data-m=cards]');

      await page.setViewportSize({ width: 1280, height: 1200 }); // room to drag without scrolling
      await page.click('.card[data-i="2"] .up');
      assert.deepEqual(await ops(), ['$match', '$limit', '$sort']);
      await page.dragAndDrop('.card[data-i="0"] .grip', '.card[data-i="2"] .out');
      assert.deepEqual(await ops(), ['$limit', '$sort', '$match']);
      await page.dragAndDrop('.card[data-i="2"] .grip', '.card[data-i="0"] header');
      assert.deepEqual(await ops(), ['$match', '$limit', '$sort']);
      await page.click('.card[data-i="0"] .down');
      await page.fill('.card[data-i="0"] textarea', '5');
      await page.uncheck('.card[data-i="0"] [data-do=on]');
      assert.ok(!(await text()).includes('$limit'));
      assert.deepEqual((await ops()).length, 3, 'a stage that is off is kept');
      while (await page.locator('.card').count()) await page.click('.card [data-do=remove]');
      await page.click('#a-run');
      await page.waitForFunction(() => /Add a stage/.test(document.querySelector('#toast').textContent));

      await page.click('#a-add');
      const ta = page.locator('.card textarea');
      const type = async (value) => { await ta.fill(''); await ta.pressSequentially(value); };
      await type('{ st');
      await ta.press('Enter');
      assert.equal(await ta.inputValue(), '{ status: ');
      await type('{ my');
      await ta.press('Tab');
      assert.equal(await ta.inputValue(), '{ "my field": ');
      await type('{ a: "$items.s');
      await page.click('.sugg [data-n="0"]');
      assert.equal(await ta.inputValue(), '{ a: "$items.sku');
      await type('{ a: "st');
      assert.equal(await page.locator('.sugg:visible').count(), 0, 'no fields offered inside a value');
      await type('{ a: { $gt');
      assert.equal(await page.locator('.sugg:visible').count(), 0, 'nothing to add to a finished operator');

      // The example follows the operator until it is edited.
      await page.selectOption('.card select', '$group');
      assert.equal(await ta.inputValue(), '{ a: { $gt');
      await page.click('[data-do=add]');
      await page.selectOption('.card[data-i="1"] select', '$limit');
      assert.equal(await page.inputValue('.card[data-i="1"] textarea'), '10');
      await page.press('.card[data-i="1"] textarea', 'Control+Enter');
      await page.waitForSelector('.final table');
    });
    await t.test('bulk changes show the count, need a typed name without a filter, and keep the text after an error', async () => {
      const calls = [], sent = [];
      const page = await open(calls, {
        find: { total: 1234, skip: 0, limit: 3, documents: [DOC] },
        updateMany: (b) => { sent.push(b); return sent.length === 1 ? { error: 'Bad update.' } : { matched: 1234, modified: 1200 }; },
        deleteMany: (b) => { sent.push(b); return { deleted: 1234 }; },
      });
      await page.fill('#q-filter', '{ a: 2 }');
      await page.click('#q-update');
      const yes = page.locator('.scrim [data-a=yes]');
      assert.equal(await yes.textContent(), 'Update 1,234 documents');
      await page.fill('#m-update', '{ $set: { b: 1 } }');
      await yes.click();
      await page.waitForFunction(() => /Bad update/.test(document.querySelector('#m-error').textContent));
      assert.equal(await page.inputValue('#m-update'), '{ $set: { b: 1 } }');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'm-update', 'the dialog keeps the focus');
      await yes.click();
      await page.waitForFunction(() => /Updated 1,200 of 1,234/.test(document.querySelector('#toast').textContent));
      assert.deepEqual([sent[1].filter, sent[1].update, sent[1].all], ['{ a: 2 }', '{ $set: { b: 1 } }', false]);

      await page.click('#q-delete');
      await page.click('.scrim [data-a=no]');
      assert.ok(!calls.includes('deleteMany'), 'cancelled');
      await page.fill('#q-filter', '{ }');
      await page.click('#q-delete');
      assert.equal(await yes.isDisabled(), true);
      await page.fill('#m-input', 'c');
      await yes.dblclick();
      await page.waitForFunction(() => /Deleted 1,234/.test(document.querySelector('#toast').textContent));
      assert.deepEqual([sent.length, sent[2].all], [3, true]);
    });
    await t.test('fields to show: nested ones, kept for the collection, and editing still gets the whole document', async () => {
      const doc = { _id: 1, a: 2, addr: { city: 'Oslo', zip: '1' }, items: [{ sku: 'x', n: 1 }, { sku: 'y' }], 'dot.ted': 'odd' };
      const sent = [];
      const page = await open([], {
        find: { total: 1, skip: 0, limit: 20, documents: [doc] },
        schema: { sampled: 1, fields: ['_id', 'a', 'addr', 'addr.city', 'items', 'items[]', 'items[].sku', 'rare', ...Array.from({ length: 20 }, (_, i) => `f${i}`)].map((path) => ({ path, documents: 1, percent: 100, types: [] })) },
        replace: (b) => { sent.push(b); return { matched: 1 }; }, get: { document: doc },
      });
      const heads = () => page.locator('table.docs th').allTextContents();
      await page.click('#q-fields');
      await page.fill('#f-find', 'CITY');
      assert.equal(await page.locator('.field-list label:visible').count(), 1);
      await page.fill('#f-find', '');
      for (const p of ['addr.city', 'items.sku', 'dot.ted', 'rare']) await page.check(`.field-list input[value="${p}"]`);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.pop').count(), 0);
      assert.deepEqual(await heads(), ['#', 'addr.city', 'items.sku', 'rare', 'dot.ted']);
      assert.deepEqual(await page.locator('table.docs td').allTextContents(), ['1', 'Oslo', '[ 2 ]', '', 'odd']);
      assert.equal(await page.textContent('#q-fields'), 'Fields (4)');
      await page.click('[data-v=json]');
      assert.deepEqual(JSON.parse(await page.textContent('.jsonlist pre')), { addr: { city: 'Oslo' }, items: [{ sku: 'x' }, { sku: 'y' }], 'dot.ted': 'odd' });
      await page.click('.jsonlist .doc');
      assert.deepEqual(JSON.parse(await page.inputValue('#d-text')), doc);
      await page.click('#d-save');
      await page.waitForFunction(() => /Saved/.test(document.querySelector('#toast').textContent));
      assert.deepEqual(JSON.parse(sent[0].doc), doc, 'no field is lost');
      await page.keyboard.press('Escape');
      await page.click('[data-v=table]');
      await page.click('#crumb-db');
      await page.click('.coll-row');
      await page.waitForSelector('table.docs');
      assert.equal((await heads()).length, 5, 'remembered');
      await page.setViewportSize({ width: 1000, height: 560 });
      await page.click('#q-fields');
      const pop = await page.locator('.pop').boundingBox();
      assert.ok(pop.y + pop.height <= 560, `fits in a short window: ${JSON.stringify(pop)}`);
      await page.click('#f-all');
      assert.deepEqual(await heads(), ['#', '_id', 'a', 'addr', 'items', 'dot.ted']);
    });
    await t.test('the filter and sort boxes suggest fields and operators', async () => {
      const calls = [];
      const page = await open(calls, { schema: { sampled: 1, fields: [{ path: 'status' }, { path: 'my field' }] } });
      const box = page.locator('#q-filter');
      assert.ok(!calls.includes('schema'), 'nothing is sampled until it is needed');
      await box.focus();
      while (!calls.includes('schema')) await page.waitForTimeout(20);
      await page.waitForTimeout(100);
      await box.pressSequentially('sta');
      const finds = calls.filter((c) => c === 'find').length;
      await box.press('Enter');
      assert.equal(await box.inputValue(), '{ status:  }');
      assert.equal(calls.filter((c) => c === 'find').length, finds, 'Enter took the suggestion and ran nothing');
      await box.pressSequentially('{ $n');
      await box.press('ArrowDown');
      await box.press('Tab');
      assert.equal(await box.inputValue(), '{ status: { $nin:  }');
      await box.fill('');
      await box.pressSequentially('{ status: "paid" }');
      await box.press('Enter');
      await page.waitForFunction(() => !document.querySelector('#results.loading'));
      assert.equal(calls.filter((c) => c === 'find').length, finds + 1);
      const sort = page.locator('#q-sort');
      await sort.pressSequentially('my');
      await page.click('.sugg:visible [data-n="0"]');
      assert.equal(await sort.inputValue(), '{ "my field":  }');
    });
    await t.test('a text _id is copied without quotes', async () => {
      const page = await open([], { find: { total: 1, skip: 0, limit: 20, documents: [{ _id: 'doc "1"' }] } });
      await page.evaluate(() => {
        window.copied = [];
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (s) => { window.copied.push(s); } } });
      });
      await page.click('tr[data-i="0"]');
      await page.click('#d-id');
      assert.deepEqual(await page.evaluate(() => window.copied), ['doc "1"']);
    });
    await t.test('a long database name stays inside the sidebar and its card', async () => {
      const page = await open([], { connect: { ...REPLIES.connect, databases: [{ name: 'a_very_long_database_name_that_does_not_fit', sizeOnDisk: 8192 }] },
        collections: { collections: [{ name: 'a_very_long_collection_name_that_does_not_fit_in_its_card_at_all', type: 'collection' }] } });
      const row = await page.locator('.db-row').boundingBox();
      const size = await page.locator('.db-row .size').boundingBox();
      assert.ok(size.height < 24, `size is ${size.height}px high`);
      assert.ok(size.x + size.width <= row.x + row.width, 'size is inside the row');
      await page.setViewportSize({ width: 800, height: 600 });
      await page.click('#crumb-db');
      const card = await page.locator('.grid-list button').boundingBox();
      const label = await page.locator('.grid-list b').boundingBox();
      assert.ok(label.x + label.width <= card.x + card.width, 'the name is inside its card');
      assert.equal(await page.locator('.grid-list b').evaluate((b) => getComputedStyle(b).textOverflow), 'ellipsis');
    });
    await t.test('a query that fails leaves no earlier results behind', async () => {
      const page = await open([], { stats: { count: 7 }, find: ({ filter }) => (filter ? { error: 'Bad filter.' } : { ...REPLIES.find, total: 5 }) });
      const failed = async (what) => {
        await page.waitForFunction(() => /Bad filter/.test((document.querySelector('#results') || {}).textContent));
        assert.equal(await page.locator('#results [data-i]').count(), 0, what);
        assert.equal(await page.textContent('#count') + await page.textContent('#pager'), '', what);
      };
      await page.fill('#q-filter', '{ bad }');
      await page.press('#q-filter', 'Enter');
      await failed('after the query');
      for (const view of ['json', 'table']) {
        await page.click(`[data-v=${view}]`);
        await failed(view);
      }
      await page.click('[data-tab=stats]');
      await page.waitForFunction(() => /7 documents/.test(document.querySelector('#count').textContent));
      await page.click('[data-tab=docs]');
      assert.equal(await page.inputValue('#q-filter'), '{ bad }');
      await failed('back on the tab');
    });
    await t.test('coming back to a tab while its query runs never shows the results of the one before', async () => {
      const waiting = [];
      const slow = (b, ok) => (/bad/.test(b.filter || b.pipeline) ? new Promise((r) => { waiting.push(() => r({ error: 'Bad query.' })); }) : ok);
      const page = await open([], {
        stats: { count: 7 }, find: (b) => slow(b, REPLIES.find),
        schema: (b) => slow(b, { sampled: 1, fields: [{ path: 'old', documents: 1, percent: 100, types: [] }] }),
        aggregate: (b) => slow(b, { documents: [{ old: 1 }], count: 1, truncated: false, limit: 50, ms: 1 }),
      });
      const leaveAndReturn = async (tab, result) => {
        while (!waiting.length) await page.waitForTimeout(10);
        await page.click('[data-tab=stats]');
        await page.waitForFunction(() => /7 documents/.test(document.querySelector('#count').textContent));
        await page.click(`[data-tab=${tab}]`);
        await page.waitForTimeout(100);
        assert.equal(await page.locator(result).count(), 0, `${tab}: old results under the new query`);
        while (waiting.length) waiting.shift()();
        await page.waitForFunction(() => /Bad query/.test(document.querySelector('.results').textContent));
        assert.equal(await page.locator(result).count(), 0, tab);
      };
      await page.fill('#q-filter', '{ bad: 1 }');
      await page.press('#q-filter', 'Enter');
      await leaveAndReturn('docs', '#results [data-i]');

      await page.click('[data-tab=schema]');
      await page.waitForSelector('.schema tbody tr');
      await page.fill('#s-filter', '{ bad: 1 }');
      await page.press('#s-filter', 'Enter');
      await leaveAndReturn('schema', '.schema');

      await page.click('[data-tab=agg]');
      await page.click('[data-m=text]');
      await page.click('#a-run');
      await page.waitForSelector('#a-results [data-i]');
      await page.fill('#a-pipe', '[{ $match: { bad: 1 } }]');
      await page.click('#a-run');
      await leaveAndReturn('agg', '#a-results [data-i]');
    });
    await t.test('a query that ends late leaves the count of the Stats tab alone', async () => {
      for (const reply of [{ ...REPLIES.find, total: 3 }, { error: 'Bad query.' }]) {
        let release;
        const page = await open([], { stats: { count: 7 }, find: ({ filter }) => (filter ? new Promise((r) => { release = () => r(reply); }) : REPLIES.find) });
        await page.fill('#q-filter', '{ a: 2 }');
        await page.press('#q-filter', 'Enter');
        while (!release) await page.waitForTimeout(10);
        await page.click('[data-tab=stats]');
        await page.waitForFunction(() => /7 documents/.test(document.querySelector('#count').textContent));
        release();
        await page.waitForTimeout(100);
        assert.equal(await page.textContent('#count'), '7 documents');
      }
    });
    await t.test('an import goes to the collection it was started in', async () => {
      const calls = [], sent = [];
      let release;
      const page = await open(calls, {
        collections: { collections: [{ name: 'c', type: 'collection' }, { name: 'c2', type: 'collection' }] },
        importDocs: (b) => { sent.push(b); return new Promise((r) => { release = () => r({ inserted: 1, failed: 0 }); }); },
      });
      const finds = () => calls.filter((c) => c === 'find').length;
      await page.evaluate(() => { // a file that takes a while to read
        for (const k of ['text', 'arrayBuffer']) {
          const read = Blob.prototype[k];
          Blob.prototype[k] = async function () { await new Promise((r) => { window.readFile = r; }); return read.call(this); };
        }
      });
      const start = async () => {
        await page.setInputFiles('#q-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('[{"b": 1}]') });
        await page.click('.scrim [data-a=yes]');
        await page.waitForFunction(() => window.readFile);
      };
      const finish = async () => {
        release = null;
        await page.evaluate(() => { window.readFile(); window.readFile = null; });
        while (!release) await page.waitForTimeout(10);
      };
      const imported = () => page.waitForFunction(() => { const x = document.querySelector('#toast'); const ok = !x.hidden && /Imported 1 /.test(x.textContent); if (ok) x.textContent = ''; return ok; });
      await start();
      await page.click('.coll-row[data-coll=c2]');
      await page.waitForSelector('tr[data-i="0"]');
      await finish();
      assert.deepEqual([sent[0].db, sent[0].coll], ['d', 'c']);
      let before = finds();
      release();
      await imported();
      await page.waitForTimeout(100);
      assert.equal(finds(), before, 'the other collection is not read again');

      // On another tab of the same collection, the documents are read again on the way back.
      await start();
      await page.click('[data-tab=stats]');
      await finish();
      release();
      await imported();
      before = finds();
      await page.click('[data-tab=docs]');
      await page.waitForSelector('tr[data-i="0"]');
      assert.equal(finds(), before + 1);
    });
    await t.test('an import refuses a file that is not UTF-8', async () => {
      const sent = [];
      const page = await open([], { importDocs: (b) => { sent.push(b); return { inserted: 1, failed: 0 }; } });
      const send = async (buffer, want) => {
        await page.setInputFiles('#q-file', { name: 'x.csv', mimeType: 'text/csv', buffer });
        await page.click('.scrim [data-a=yes]');
        await page.waitForFunction((w) => { const x = document.querySelector('#toast'); return !x.hidden && x.textContent.includes(w); }, want);
      };
      await send(Buffer.from('\ufeffname\ncaf\u00e9 \u65e5\u672c\n', 'utf8'), 'Imported 1');
      assert.equal(sent[0].text, 'name\ncaf\u00e9 \u65e5\u672c\n', 'UTF-8 works, with a byte order mark too');
      await send(Buffer.from('name\ncaf\u00e9\n', 'latin1'), 'UTF-8');
      assert.equal(sent.length, 1, 'nothing is sent');
    });
    await t.test('index changes and Explain stay with the collection they were started in', async () => {
      const sent = [], waiting = [];
      const slow = (reply) => (b) => new Promise((r) => { sent.push(b.coll); waiting.push(() => r(reply)); });
      const page = await open([], {
        stats: { count: 7 }, collections: { collections: ['c', 'c2', 'new'].map((name) => ({ name, type: 'collection' })) },
        indexes: { indexes: [{ name: '_id_', key: { _id: 1 } }, { name: 'a_1', key: { a: 1 } }] },
        createCollection: slow({}), dropIndex: slow({}), createIndex: slow({ name: 'b_1' }),
        explain: slow({ summary: { usesIndex: true, indexes: ['a_1'], stages: [] }, raw: {} }),
      });
      const release = async () => {
        while (!waiting.length) await page.waitForTimeout(10);
        waiting.shift()();
        await page.waitForTimeout(100);
      };
      // Creating a collection opens it when the server is done, here with a question on screen.
      await page.dispatchEvent('.db-row .add', 'click');
      await page.fill('#m-input', 'new');
      await page.click('.scrim [data-a=yes]');
      await page.click('[data-tab=indexes]');
      await page.click('[data-drop=a_1]');
      await release();
      assert.equal(await page.textContent('#main h1'), 'new');
      await page.click('.scrim [data-a=yes]');
      while (sent.length < 2) await page.waitForTimeout(10);
      assert.equal(sent[1], 'c', 'the index is dropped where the question was asked');
      await release();
      assert.equal(await page.locator('#results').count(), 1, 'the open tab stays after the drop');

      await page.click('[data-tab=indexes]');
      await page.fill('#i-keys', '{ b: 1 }');
      await page.press('#i-keys', 'Enter');
      await page.click('[data-tab=stats]');
      await release();
      assert.equal(await page.locator('#i-form').count(), 0, 'the open tab stays after creating an index');

      await page.click('[data-tab=docs]');
      await page.click('#q-explain');
      await page.click('.coll-row[data-coll=c2]');
      await release();
      assert.equal(await page.locator('.scrim').count(), 0, 'no plan of another collection');
    });
    await t.test('a delete or a writing pipeline stays with the collection it was confirmed for', async () => {
      for (const kind of ['remove', 'aggregate']) {
        const sent = [];
        let created;
        const page = await open([], {
          collections: { collections: ['c', 'new'].map((name) => ({ name, type: 'collection' })) },
          createCollection: () => new Promise((r) => { created = () => r({}); }),
          remove: (b) => { sent.push(b.coll); return { deleted: 1 }; },
          aggregate: (b) => { sent.push(b.coll); return { documents: [], count: 0, limit: 50, ms: 1 }; },
        });
        // Creating a collection opens it when the server is done, here with a question on screen.
        await page.dispatchEvent('.db-row .add', 'click');
        await page.fill('#m-input', 'new');
        await page.click('.scrim [data-a=yes]');
        if (kind === 'remove') {
          await page.click('tr[data-i="0"]');
          await page.click('#d-delete');
        } else {
          await page.click('[data-tab=agg]');
          await page.click('[data-m=text]');
          await page.fill('#a-pipe', '[{"$out": "x"}]');
          await page.click('#a-run');
        }
        await page.waitForSelector('.scrim');
        while (!created) await page.waitForTimeout(10);
        created();
        await page.waitForSelector('.coll-row.active[data-coll=new]');
        await page.click('.scrim [data-a=yes]');
        await page.waitForTimeout(200);
        assert.deepEqual(sent, kind === 'remove' ? ['c'] : [], kind);
      }
    });
    await t.test('a very long string can be shown as JSON', async () => {
      const long = '<img src=x>"' + 'x'.repeat(9e6);
      const page = await open([], { find: { ...REPLIES.find, documents: [DOC, { _id: 2, long }] } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addStyleTag({ content: '#results pre { display: none }' }); // laying it out takes seconds
      await page.click('[data-v=json]');
      assert.deepEqual(errors, []);
      assert.equal(await page.locator('#results .doc').count(), 2);
      assert.equal(await page.locator('#results img').count(), 0);
      assert.ok(await page.evaluate((s) => document.querySelectorAll('#results .doc')[1].textContent === JSON.stringify({ _id: 2, long: s }, null, 2), long));
      assert.equal(await page.locator('#results .doc').first().locator('.j-n').count(), 2, 'other documents keep their colors');
      await page.click('#q-refresh');
      await page.waitForFunction(() => !document.querySelector('#results.loading'));
      assert.equal(await page.locator('#results .doc').count(), 2);
      await page.click('[data-v=table]');
      await page.waitForSelector('tr[data-i="1"]');
    });
    await t.test('the closed editor takes no keys or room, and Ctrl+S works from anywhere while it is open', async () => {
      const sent = [];
      const page = await open([], { insert: (b) => { sent.push(b); return { insertedId: 1 }; } });
      const wide = () => page.evaluate(() => { const el = document.scrollingElement; el.scrollLeft = 999; return [el.scrollLeft, el.scrollWidth - el.clientWidth]; });
      assert.deepEqual(await wide(), [0, 0], 'nothing to scroll to at the side');
      await page.click('#q-insert');
      await page.keyboard.press('Escape');
      await page.keyboard.press('/');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'q-filter');
      await page.waitForTimeout(250);
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => !!document.activeElement.closest('#drawer')), false, 'Tab stays out of it');
      }
      await page.click('#q-insert');
      assert.deepEqual(await wide(), [0, 0]);
      await page.fill('#d-text', '{"z": 1}');
      await page.focus('#d-copy');
      const prevented = page.evaluate(() => new Promise((r) => { window.addEventListener('keydown', (e) => { if (/s/i.test(e.key)) r(e.defaultPrevented); }); }));
      await page.keyboard.press('Control+S'); // as with Caps Lock on
      assert.equal(await prevented, true);
      await page.waitForSelector('#drawer:not(.open)', { state: 'attached' });
      assert.equal(sent.length, 1);
      // A dialog keeps it from saving.
      await page.click('tr[data-i="0"]');
      await page.click('#d-delete');
      const saved = page.waitForRequest('**/api/replace', { timeout: 300 }).then(() => true, () => false);
      await page.keyboard.press('Control+s');
      assert.equal(await saved, false);
    });
    await t.test('a dialog keeps the keyboard, and gives the focus back', async () => {
      const page = await open([], { stats: { count: 1 } });
      const focus = () => page.evaluate(() => { const el = document.activeElement; return el.id || (el.closest('.scrim') ? 'dialog' : el.tagName); });
      const title = page.locator('.scrim h3');
      await page.focus('#c-rename');
      await page.keyboard.press('Enter');
      await title.waitFor();
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        assert.match(await focus(), /^(m-input|dialog|BODY)$/, 'Tab');
      }
      await page.focus('.scrim [data-a=no]');
      await page.keyboard.press('/');
      assert.equal(await focus(), 'dialog', '/');
      await title.click(); // its text
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.scrim').count(), 0, 'Escape works after a click on the text');
      assert.equal(await focus(), 'c-rename');
      // Enter closes this dialog, and doesn't open it again.
      await page.keyboard.press('Enter');
      await title.waitFor();
      await page.focus('#m-input');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.scrim').count(), 0);
      assert.equal(await focus(), 'c-rename');
      await page.keyboard.down('Enter');
      await page.keyboard.press('Escape');
      await page.keyboard.down('Enter'); // still held: a repeat
      await page.keyboard.up('Enter');
      assert.equal(await page.locator('.scrim').count(), 0, 'holding Enter opens it once');
      assert.equal(await page.evaluate(() => document.querySelector('#app').inert), false);

      // Selecting text with the mouse may end outside the dialog.
      await page.click('#c-rename');
      const box = await title.boundingBox();
      await page.mouse.move(box.x + 20, box.y + 10);
      await page.mouse.down();
      await page.mouse.move(5, box.y + 10, { steps: 4 });
      await page.mouse.up();
      assert.equal(await page.locator('.scrim').count(), 1, 'dragging out keeps it');
      assert.equal(await page.evaluate(() => { document.querySelector('#toast').hidden = false; return !!document.querySelector('#toast').closest('[inert]'); }), false, 'toasts stay readable');
      await page.mouse.click(5, 5);
      assert.equal(await page.locator('.scrim').count(), 0, 'a click outside closes it');
    });
    await t.test('two dialogs: the keyboard works in the one on top, then in the other', async () => {
      let release;
      const page = await open([], { replace: () => new Promise((r) => { release = () => r({ error: 'Changed.', changed: true }); }) });
      await page.click('tr[data-i="0"]');
      await page.fill('#d-text', '{"a": 3}');
      await page.click('#d-save');
      await page.click('#d-close');
      const titles = () => page.locator('.scrim h3').allTextContents();
      assert.deepEqual(await titles(), ['Discard your changes?']);
      release();
      await page.waitForFunction(() => document.querySelectorAll('.scrim').length === 2);
      assert.deepEqual(await page.locator('.scrim').evaluateAll((all) => all.map((x) => x.inert)), [true, false]);
      await page.keyboard.press('Escape');
      assert.deepEqual(await titles(), ['Discard your changes?']);
      await page.keyboard.press('Escape');
      assert.deepEqual(await titles(), []);
      assert.equal(await page.inputValue('#d-text'), '{"a": 3}');
    });
    await t.test('a pipeline only writes after the question, also when the server is the one to notice', async () => {
      for (const pipeline of ['[{"\\u0024out": "x"}]', "[{'$o\\x75t': 'x'}]", '[{"$out": "x"}]']) {
        const sent = [];
        const page = await open([], { aggregate: (b) => { sent.push(b.allowWrites); return b.allowWrites === true ? { documents: [], count: 0, ms: 1 } : { error: 'This pipeline writes data ($out or $merge). Allow writes to run it.' }; } });
        await page.click('[data-tab=agg]');
        await page.click('[data-m=text]');
        await page.fill('#a-pipe', pipeline);
        await page.click('#a-run');
        await page.waitForSelector('.scrim', { timeout: 2000 });
        assert.ok(!sent.includes(true), 'nothing allowed yet');
        await page.click('.scrim [data-a=no]');
        await page.waitForTimeout(100);
        assert.ok(!sent.includes(true), 'cancelled');
        assert.equal(await page.locator('.loading').count(), 0);
        await page.click('#a-run');
        await page.click('.scrim [data-a=yes]');
        await page.waitForFunction(() => /No results/.test(document.querySelector('#a-results').textContent));
        assert.equal(sent.filter((x) => x === true).length, 1);
      }
    });
    await t.test('the lists notice new collections and databases, and a failed load can be tried again', async () => {
      const calls = [], names = ['c'], databases = [{ name: 'd' }];
      let fail = false;
      const page = await open(calls, {
        databases: () => ({ databases }), aggregate: { documents: [], count: 0, ms: 1 },
        collections: () => (fail ? { error: 'Too slow.' } : { collections: names.map((name) => ({ name, type: 'collection' })) }),
      });
      const row = (name) => page.locator(`.coll-row[data-coll="${name}"]`);
      names.push('made_elsewhere');
      await page.click('.db-row');
      await row('made_elsewhere').waitFor({ timeout: 2000 });
      await page.waitForSelector('.grid-list [data-coll=made_elsewhere]');
      // Nothing new: nothing is drawn again.
      await page.evaluate(() => { document.querySelector('.grid-list').mark = 1; });
      const before = calls.length;
      await page.fill('#tree-filter', 'c');
      await page.waitForTimeout(100);
      assert.equal(calls.length, before, 'the filter uses the list there is');
      await page.fill('#tree-filter', '');
      assert.equal(await page.evaluate(() => document.querySelector('.grid-list').mark), 1);

      await row('c').click();
      await page.click('[data-tab=agg]');
      await page.click('[data-m=text]');
      await page.fill('#a-pipe', '[{"$out": "written"}]');
      names.push('written'); databases.push({ name: 'new_db' });
      await page.click('#a-run');
      await page.click('.scrim [data-a=yes]');
      await row('written').waitFor({ timeout: 2000 });
      await page.waitForSelector('.db-row[data-db=new_db]', { timeout: 2000 });

      fail = true;
      await page.click('.db-row[data-db=new_db]');
      await page.waitForFunction(() => /Too slow/.test(document.querySelector('#main').textContent), null, { timeout: 2000 });
      assert.ok(!/No collections yet/.test(await page.textContent('#main')));
      assert.match(await page.textContent('#tree'), /Couldn't load/);
      fail = false;
      await page.click('#db-retry');
      await page.waitForSelector('.grid-list [data-coll=c]', { timeout: 2000 });
      // A list that can't be read again stays.
      fail = true;
      await page.click('.db-row[data-db=d]');
      await page.waitForFunction(() => /Too slow/.test(document.querySelector('#toast').textContent));
      assert.equal(await page.locator('.grid-list [data-coll=c]').count(), 1);
    });
    await t.test('typing in the sidebar filter asks for each list once', async () => {
      const calls = [];
      const databases = [{ name: 'd' }, { name: 'e' }];
      const page = await open(calls, { connect: { ...REPLIES.connect, databases }, databases: { databases },
        collections: async (b) => { if (b.db === 'e') await new Promise((r) => setTimeout(r, 400)); return REPLIES.collections; } }, '.db-row[data-db=d]');
      const before = calls.filter((c) => c === 'collections').length;
      await page.locator('#tree-filter').pressSequentially('coll', { delay: 20 });
      await page.waitForTimeout(500);
      assert.equal(calls.filter((c) => c === 'collections').length, before + 1);
    });
    await t.test('deleting everything on a later page goes back to the first one', async () => {
      let total = 21;
      const page = await open([], { find: (b) => ({ total, skip: b.skip, limit: 20, documents: b.skip < total ? [DOC] : [] }) });
      await page.click('#pg-next');
      await page.waitForFunction(() => /^21/.test(document.querySelector('#pager').textContent));
      total = 0;
      await page.click('#q-refresh');
      await page.waitForFunction(() => /of 0/.test(document.querySelector('#pager').textContent));
      assert.match(await page.textContent('#pager span'), /^0–0 of 0$/);
    });
    await t.test('New database can be filled in with the keyboard', async () => {
      const sent = [];
      const page = await open([], { createCollection: (b) => { sent.push([b.db, b.coll]); return {}; } });
      await page.focus('#new-db');
      await page.keyboard.press('Enter');
      await page.keyboard.type('shop');
      await page.keyboard.press('Enter'); // on to the empty one
      await page.keyboard.type('orders');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /orders/.test(document.querySelector('#crumbs').textContent), null, { timeout: 2000 });
      assert.deepEqual(sent, [['shop', 'orders']]);
    });
    await t.test('works while the browser storage is full or blocked, and never puts the password in the address', async () => {
      for (const kind of ['full', 'blocked']) {
        const page = await open([], {}, null, (p) => p.addInitScript((k) => {
          if (k === 'full') Storage.prototype.setItem = () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); };
          else Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Denied', 'SecurityError'); } });
        }, kind));
        await page.fill('#q-filter', '{ a: 2 }');
        await page.press('#q-filter', 'Enter');
        await page.waitForFunction(() => !document.querySelector('#results.loading'));
        assert.equal(await page.locator('#results tr[data-i]').count(), 1, kind);
        await page.click('#q-history');
        assert.match(await page.textContent('.pop'), /a: 2/, 'remembered until the page is closed');
        const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
        const was = await theme();
        await page.click('#app .theme-toggle');
        assert.notEqual(await theme(), was);
      }
      // Even when the script stops at the start.
      const page = await browser.newPage(), urls = [];
      page.on('request', (r) => urls.push(r.url() + (r.postData() || '')));
      await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: html.replace("'use strict';", "throw new Error('no');") }));
      await page.goto('http://oneleaf.test/');
      await page.fill('#uri', 'mongodb://me:secret@localhost');
      await page.press('#uri', 'Enter');
      await page.click('#connect-btn');
      await page.waitForTimeout(100);
      assert.ok(!/secret/.test(page.url() + urls.join()), urls.join());
      // Without the attribute's script too.
      await page.evaluate(() => { const f = document.querySelector('#connect-form'); f.removeAttribute('onsubmit'); f.onsubmit = null; f.submit(); });
      await page.waitForTimeout(100);
      assert.ok(!/secret/.test(page.url() + urls.join()), urls.join());
    });
    await t.test('names like constructor are only names', async () => {
      const page = await open([], {
        connect: { ...REPLIES.connect, databases: [{ name: 'constructor' }] },
        find: { total: 2, skip: 0, limit: 20, documents: [{ _id: 1, constructor: 'x', toString: 'y' }, { _id: 2 }] },
      });
      assert.deepEqual(await page.locator('tr[data-i="1"] td').allTextContents(), ['2', '2', '', '']);
    });
    await t.test('an accepted suggestion is the one that was shown', async () => {
      const page = await open([], {
        schema: async () => { await new Promise((r) => setTimeout(r, 600)); return { sampled: 1, fields: [{ path: 'field_new' }, { path: 'field_a' }] }; },
        find: { total: 1, skip: 0, limit: 20, documents: [{ _id: 1, field_a: 1, field_b: 1 }] },
      });
      const box = page.locator('#q-filter');
      await box.pressSequentially('{ fie');
      await box.press('ArrowDown');
      const shown = await page.textContent('.sugg [aria-selected=true]');
      await page.waitForTimeout(800); // the sample arrives, with other fields first
      await box.press('Enter');
      assert.equal(await box.inputValue(), `{ ${shown}: `);
    });
    await t.test('odd values: tiny numbers, and objects that look like dates', async () => {
      const odd = [0.00001, 0.00012345678, 1.23456789, 0.5, -1e-7, { $date: null }, { $date: { x: 1 } }, { $date: { toString: 1 } }, { $date: { $numberLong: '0' } }, { $date: '2025-01-02T03:04:05Z' }];
      const page = await open([], { find: { total: odd.length, skip: 0, limit: 20, documents: odd.map((v, i) => ({ _id: i, v })) } });
      assert.deepEqual(await page.locator('tbody tr td:nth-child(3)').allTextContents(),
        ['0.00001', '0.0001235', '1.2346', '0.5', '-1e-7', 'null', '{"x":1}', '{"toString":1}', '1970-01-01 00:00:00', '2025-01-02 03:04:05']);
    });
    await t.test('a narrow window has a way back to the databases, and to a new one', async () => {
      const name = 'a_long_database_name', coll = 'a_long_collection_name', databases = [{ name }];
      const page = await open([], { connect: { ...REPLIES.connect, databases }, databases: { databases }, collections: { collections: [{ name: coll, type: 'collection' }] } });
      await page.setViewportSize({ width: 390, height: 700 });
      for (const el of ['#disconnect', '#q-insert', '#crumb-home']) {
        const box = await page.locator(el).boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 390, `${el} is on screen: ${JSON.stringify(box)}`);
      }
      await page.click('#crumb-home');
      await page.waitForSelector(`.grid-list [data-db=${name}]`);
      await page.click('#home-new');
      await page.keyboard.press('Escape');
      await page.click(`.grid-list [data-db=${name}]`);
      await page.click(`.grid-list [data-coll=${coll}]`);
      await page.waitForSelector('tr[data-i="0"]');
    });
    await t.test('a dialog can be scrolled in a short window', async () => {
      const page = await open();
      await page.setViewportSize({ width: 800, height: 200 });
      await page.fill('#q-filter', '{ a: 2 }');
      await page.dispatchEvent('#q-update', 'click');
      await page.waitForSelector('.scrim');
      const fits = (sel) => page.locator(sel).evaluate((el) => { el.scrollIntoView(); const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
      assert.equal(await fits('.scrim [data-a=yes]'), true);
      assert.equal(await fits('.scrim h3'), true);
    });
    await t.test('after a restart of the server, errors say what to do', async () => {
      const page = await open();
      await page.route('**/api/*', (route) => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Forbidden."}' }));
      await page.click('tr[data-i="0"]');
      await page.fill('#d-text', '{"a": 3}');
      await page.click('#d-save');
      await page.waitForFunction(() => document.querySelector('#d-error').textContent);
      assert.match(await page.textContent('#d-error'), /restarted.*[Cc]opy.*reload/);
    });
    await t.test('the Schema tab and suggestions follow changes to the documents', async () => {
      const changes = {
        insert: async (page) => { await page.click('#q-insert'); await page.click('#d-save'); },
        replace: async (page) => { await page.click('tr[data-i="0"]'); await page.click('#d-save'); },
        remove: async (page) => { await page.click('tr[data-i="0"]'); await page.click('#d-delete'); await page.click('.scrim [data-a=yes]'); },
        importDocs: async (page) => { await page.setInputFiles('#q-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('[]') }); await page.click('.scrim [data-a=yes]'); },
        aggregate: async (page) => { await page.click('[data-tab=agg]'); await page.click('[data-m=text]'); await page.fill('#a-pipe', '[{"$merge":"c"}]'); await page.click('#a-run'); await page.click('.scrim [data-a=yes]'); },
      };
      for (const [action, change] of Object.entries(changes)) {
        let field = 'before';
        const page = await open([], { schema: () => ({ sampled: 1, fields: [{ path: field, documents: 1, percent: 100, types: [] }] }), aggregate: { documents: [], count: 0, ms: 1 } });
        const shows = (name) => page.waitForFunction((n) => (document.querySelector('.schema tbody') || {}).textContent?.includes(n), name, { timeout: 2000 });
        await page.focus('#q-filter');
        await page.click('[data-tab=schema]');
        await shows('before');
        await page.click('[data-tab=docs]');
        const done = page.waitForResponse(`**/api/${action}`);
        await change(page);
        await done;
        await page.waitForTimeout(100);
        field = 'after';
        if (await page.locator('.drawer.open').count()) await page.click('#d-close');
        await page.click('[data-tab=schema]');
        await shows('after').catch(() => assert.fail(`the Schema tab is old after ${action}`));
        await page.click('[data-tab=docs]');
        await page.locator('#q-filter').focus();
        await page.waitForTimeout(100);
        await page.locator('#q-filter').pressSequentially('{ aft');
        assert.equal(await page.locator('.sugg:visible').count(), 1, `suggestions are old after ${action}`);
      }
    });
    await t.test('a bulk dialog that comes late does not cover another one', async () => {
      let release;
      const page = await open([], { find: (b) => (b.limit === 3 ? new Promise((r) => { release = () => r(REPLIES.find); }) : REPLIES.find) });
      await page.click('#q-delete');
      while (!release) await page.waitForTimeout(10);
      await page.click('#c-rename');
      release();
      await page.waitForTimeout(150);
      assert.deepEqual(await page.locator('.scrim h3').allTextContents(), ['Rename c']);
    });
    await t.test('stages keep the line breaks in their strings, and tell when some are dropped', async () => {
      const sent = [];
      const page = await open([], { aggregate: (b) => { sent.push(b.pipeline); return { documents: [], count: 0, ms: 1 }; } });
      await page.click('[data-tab=agg]');
      const ta = page.locator('.card textarea').first();
      const body = `{\n  a: "one\n two \\" \n    three",\n  b: 'x\n\ny'\n}`;
      await ta.fill(body);
      await page.click('#a-run');
      while (!sent.length) await page.waitForTimeout(10);
      for (const part of ['"one\n two \\" \n    three"', "'x\n\ny'", '\n    b: ']) assert.ok(sent[0].includes(part), sent[0]);
      await page.click('[data-m=text]');
      const text = await page.inputValue('#a-pipe');
      assert.equal(text, sent[0]);
      await page.fill('#a-pipe', `${text} `); // so that the text is read again
      await page.click('[data-m=cards]');
      assert.equal(await ta.inputValue(), body);

      const toast = () => page.evaluate(() => { const el = document.querySelector('#toast'), s = el.hidden ? '' : el.textContent; el.textContent = ''; return s; });
      await page.click('[data-do=add]');
      await page.uncheck('.card[data-i="1"] [data-do=on]');
      await page.click('[data-m=text]');
      await page.click('[data-m=cards]');
      assert.equal(await page.locator('.card').count(), 2);
      assert.equal(await toast(), '');
      await page.click('[data-m=text]');
      await page.fill('#a-pipe', '[{ $limit: 5 }');
      await page.click('[data-m=cards]');
      assert.match(await toast(), /can't be split/);
      await page.fill('#a-pipe', '[{ $limit: 5 }]');
      await page.click('[data-m=cards]');
      assert.match(await toast(), /switched off/);
      assert.equal(await page.locator('.card').count(), 1);
    });
    await t.test('selecting text in the results does not open the editor', async () => {
      const page = await open([], { find: { total: 1, skip: 0, limit: 20, documents: [{ _id: 1, name: 'some words to copy' }] } });
      for (const [view, sel] of [['table', '#results .t-str'], ['json', '#results .j-s']]) {
        await page.click(`[data-v=${view}]`);
        const box = await page.locator(sel).last().boundingBox();
        await page.mouse.move(box.x + 3, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 4 });
        await page.mouse.up();
        assert.ok(await page.evaluate(() => String(getSelection())), view);
        assert.equal(await page.locator('.drawer.open').count(), 0, view);
        await page.click(sel);
        assert.equal(await page.locator('.drawer.open').count(), 1, 'a click still does');
        await page.click('#d-close');
      }
    });
    await t.test('double-clicking a saved connection connects once', async () => {
      const calls = [], saved = [{ id: 's', name: 'mine', host: 'h' }];
      const page = await open(calls, { meta: { saved }, connect: async () => { await new Promise((r) => setTimeout(r, 200)); return { ...REPLIES.connect, saved }; } });
      await page.click('#disconnect');
      await page.dblclick('.use');
      await page.waitForSelector('.coll-row');
      await page.waitForTimeout(300);
      assert.equal(calls.filter((c) => c === 'connect').length, 2, 'one for each time');
    });
  } finally {
    await browser.close();
  }
});
