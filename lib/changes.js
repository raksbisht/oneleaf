'use strict';
// The change log: one JSON line for each write made through the CLI or the MCP server, in changes.log in
// the OneLeaf folder. It says what kind of change was made where, never the data: no documents, no values,
// no connection string, no error messages (they can quote data).
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { DIR, withLock, redact } = require('./store');

const FILE = path.join(DIR, 'changes.log');
const OLD = FILE + '.1';
const MAX_SIZE = 5 * 1024 * 1024; // then it becomes changes.log.1, in place of the one before
const COUNTS = ['matched', 'modified', 'deleted', 'inserted', 'failed'];

// Anything that isn't a clear no turns the log off, so that a value we don't know never logs by accident.
const isOff = () => !/^\s*(|0|false|no|off)\s*$/i.test(process.env.ONELEAF_NO_LOG || '');

// ---------- What is logged ----------

const isObject = (v) => !!v && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const operator = (k) => (/^\$[a-zA-Z]{1,30}$/.test(k) ? k : '$?');
const name = (s) => redact(String(s)).slice(0, 200);
const names = (list) => [...new Set(list)].slice(0, 50).map(name);

// {a: 1, b: {$gt: 2}, $or: [{c: 3}]} as ["a", "b $gt", "$or", "c"]. Objects that are values aren't looked into.
function filterFields(filter) {
  return Object.entries(filter).flatMap(([k, v]) => {
    if (k.startsWith('$')) return [operator(k), ...(['$and', '$or', '$nor'].includes(k) && Array.isArray(v) ? v.filter(isObject).flatMap(filterFields) : [])];
    const ops = isObject(v) ? Object.keys(v).filter((o) => o.startsWith('$')) : [];
    return ops.length ? ops.map((o) => `${k} ${operator(o)}`) : [k];
  });
}

// {$set: {a: 1}} as ["$set a"]. A stage of an update pipeline can also hold expressions: only $set has just fields.
function updateFields(update) {
  return [].concat(update).flatMap((part) => Object.entries(part).flatMap(([op, v]) => (
    isObject(v) && (!Array.isArray(update) || ['$set', '$addFields'].includes(op)) ? Object.keys(v).map((k) => `${operator(op)} ${k}`) : [operator(op)])));
}

// Where a pipeline with $out or $merge writes to.
function pipelineTarget(stages) {
  const [op, spec] = Object.entries(stages.find((s) => '$out' in s || '$merge' in s) || {})[0] || [];
  const to = op === '$merge' && isObject(spec) ? spec.into : spec;
  return isObject(to) ? { stage: op, toDb: to.db && name(to.db), to: to.coll && name(to.coll) } : { stage: op, to: to && name(to) };
}

// Only ObjectIds: any other _id can be personal data, like an email address.
const loggedId = (id) => (id && /^[0-9a-f]{24}$/i.test(id.$oid) ? String(id.$oid) : '(not logged)');

// The part of a line that comes from what was asked. Anything unreadable was refused, so it isn't a change.
function describe({ database, collection, filter, all, update, keys, index, to, pipeline }) {
  const out = { db: name(database), ...(collection === undefined ? {} : { collection: name(collection) }) };
  if (filter !== undefined) out.filter = names(filterFields(db.parseObject(filter, 'filter')));
  if (all) out.all = true;
  if (update !== undefined) out.update = names(updateFields(db.parseUpdate(update)));
  if (keys !== undefined) out.keys = names(Object.keys(db.parseObject(keys, 'index keys')));
  if (index !== undefined) out.index = name(index);
  if (to !== undefined) out.to = name(to);
  if (pipeline !== undefined) Object.assign(out, pipelineTarget(db.parsePipeline(pipeline)));
  return out;
}

// The server without user and password: from what the driver made of the connection string, not from its text.
function hostOf(client) {
  const { srvHost, hosts = [] } = client.options || {};
  return srvHost || hosts.map(String).join(',');
}

const code = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\w{1,60}$/.test(v)) ? v : undefined);

// Runs a write and logs it. note.id: the _id of the one document it was about, once known.
// What OneLeaf refuses itself (userError, exitCode) never reached the database, so it isn't logged.
async function track({ via, command, client, args, note, warn, resultOf = () => undefined }, run) {
  let result, error;
  try { result = await run(); } catch (e) { error = e; result = resultOf(e); }
  if (!(error && (error.userError || error.exitCode)) && !isOff()) {
    try {
      const counts = result || {};
      const id = command.startsWith('insert') ? counts.insertedId : note.id;
      append({
        time: new Date().toISOString(), via, command, host: hostOf(client), ...describe(args),
        ...(counts.name && args.keys !== undefined ? { index: name(counts.name) } : {}),
        ...(id === undefined ? {} : { id: loggedId(id) }),
        ok: !error && !counts.failed,
        ...Object.fromEntries(COUNTS.filter((k) => typeof counts[k] === 'number').map((k) => [k, counts[k]])),
        // An import where some documents failed has counts instead of an error.
        ...(error && !result ? { error: { type: code(error.name) || 'Error', code: code(error.code), codeName: code(error.codeName) } } : {}),
      });
    } catch (e) {
      warn(`This change could not be added to the change log ${FILE} (${e.code || e.name}). That says nothing about the change itself: see its own result.`);
    }
  }
  if (error) throw error;
  return result;
}

// ---------- The file ----------

function append(entry) {
  const line = JSON.stringify(entry) + '\n';
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  // One process at a time, so lines don't mix and only one of them starts a new file.
  withLock(FILE + '.lock', () => {
    const old = fs.statSync(FILE, { throwIfNoEntry: false });
    if (old && old.size + line.length > MAX_SIZE) fs.renameSync(FILE, OLD);
    const fd = fs.openSync(FILE, 'a+', 0o600);
    try {
      const { size } = fs.fstatSync(fd);
      const last = Buffer.alloc(1, '\n');
      if (size) fs.readSync(fd, last, 0, 1, size - 1);
      // Half a line, left by a full disk, must not spoil this one.
      fs.appendFileSync(fd, (last.toString() === '\n' ? '' : '\n') + line);
    } finally { fs.closeSync(fd); }
  });
}

// The latest changes, newest first. keep: which ones to look at.
function latest(limit = 20, keep = () => true) {
  const out = [], seen = new Set();
  for (const file of [FILE, OLD]) {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw new Error(`Could not read ${file}: ${e.code || e.message}`);
    }
    try {
      const { ino } = fs.fstatSync(fd, { bigint: true });
      if (seen.has(ino)) continue; // the first file was renamed in the meantime
      seen.add(ino);
      const lines = fs.readFileSync(fd, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        let entry;
        try { entry = JSON.parse(lines[i]); } catch (_) { continue; }
        if (entry && keep(entry)) out.push(entry);
      }
    } finally { fs.closeSync(fd); }
  }
  return out;
}

module.exports = { track, latest, hostOf, FILE, MAX_SIZE };
