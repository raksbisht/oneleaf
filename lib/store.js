'use strict';
// Saved connections live in ~/.oneleaf/connections.json (not in the npx cache).
// Passwords are never written to disk: they're stripped from the URI and asked
// for again when you reconnect. That includes secrets in the URI's options.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.ONELEAF_HOME || path.join(os.homedir(), '.oneleaf');
const FILE = path.join(DIR, 'connections.json');
const LOCK = FILE + '.lock';
const STALE = 5000; // ms; saving takes a few

const usable = (c) => !!c && typeof c.uri === 'string';

// Throws when the file is there but can't be used, so that nobody writes over it.
function load() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8')).connections;
    if (!Array.isArray(saved)) throw new Error('No connections list.');
    // Files written before option secrets were stripped may still hold some: clean them up.
    const list = saved.map((c) => {
      if (!usable(c)) return c; // left in the file as it is, but not shown
      const s = stripSecrets(c.uri);
      return s.secrets.length ? { ...c, uri: s.uri, secrets: [...new Set([...(c.secrets || []), ...s.secrets])] } : c;
    });
    return { list, cleaned: list.some((c, i) => c !== saved[i]) };
  } catch (e) {
    if (e.code === 'ENOENT') return { list: [], cleaned: false };
    const err = new Error(`Your saved connections in ${FILE} can't be read${e.code ? ` (${e.code})` : ": it isn't a valid connections file"}. Fix that file, or move it somewhere else to start a new list.`);
    err.userError = true; // as in db.js
    throw err;
  }
}

function read() {
  const { list, cleaned } = load();
  if (cleaned) try { update((l) => l); } catch (_) { /* can't save: still show the list */ }
  return list;
}

// Saves what change makes of the list. Other OneLeaf processes wait, so none of their changes get lost.
function update(change) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  withLock(LOCK, () => write(change(load().list)));
}

function withLock(file, run) {
  lock(file);
  try { return run(); } finally { fs.rmSync(file, { force: true }); }
}

function lock(file) {
  for (;;) {
    try { return fs.closeSync(fs.openSync(file, 'wx', 0o600)); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (isStale(file)) {
      // One process at a time looks again and removes it, so nobody removes a lock that was just taken.
      lock(file + '.lock');
      try { if (isStale(file)) fs.rmSync(file, { force: true }); } finally { fs.rmSync(file + '.lock', { force: true }); }
    } else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // sleeps 5 ms
  }
}

// Left behind by a process that was killed. A time in the future (another clock) doesn't count either.
function isStale(file) {
  const s = fs.statSync(file, { throwIfNoEntry: false });
  return !!s && Math.abs(Date.now() - s.mtimeMs) > STALE;
}

function write(list) {
  const tmp = `${FILE}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ connections: list }, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, FILE);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// Split "mongodb://user:pass@host/db" into a password-free URI and the password.
function stripPassword(uri) {
  const m = uri.match(/^(mongodb(?:\+srv)?:\/\/)([^@/]*)@(.*)$/);
  if (!m) return { uri, user: null, hasPassword: false };
  const [, scheme, auth, rest] = m;
  const i = auth.indexOf(':');
  const user = i === -1 ? auth : auth.slice(0, i);
  return { uri: `${scheme}${user}@${rest}`, user: decodeURIComponent(user), hasPassword: i !== -1 };
}

// Options that hold a secret, e.g. ?tlsCertificateKeyFilePassword=... The AWS
// session token sits inside authMechanismProperties=NAME:value,NAME:value.
// The driver also takes Node's TLS options: a private key (key, pfx) and its passphrase.
const SECRET_OPTIONS = ['tlsCertificateKeyFilePassword', 'proxyPassword', 'passphrase', 'key', 'pfx'];
const AWS_TOKEN = 'AWS_SESSION_TOKEN';

function decode(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

// Remove secret options from a URI. Returns the clean URI and the names removed.
function stripSecrets(uri) {
  const q = uri.indexOf('?');
  if (q === -1) return { uri, secrets: [] };
  const secrets = [];
  const kept = uri.slice(q + 1).split('&').map((pair) => {
    const eq = pair.indexOf('=');
    const key = decode(eq === -1 ? pair : pair.slice(0, eq)).toLowerCase();
    const secret = SECRET_OPTIONS.find((o) => o.toLowerCase() === key);
    if (secret) { secrets.push(secret); return null; }
    if (key === 'authmechanismproperties') {
      const props = decode(pair.slice(eq + 1)).split(',');
      const rest = props.filter((p) => !p.trim().toUpperCase().startsWith(AWS_TOKEN + ':'));
      if (rest.length === props.length) return pair;
      secrets.push(AWS_TOKEN);
      return rest.length ? `authMechanismProperties=${encodeURIComponent(rest.join(','))}` : null;
    }
    return pair;
  }).filter(Boolean);
  if (!secrets.length) return { uri, secrets };
  return { uri: uri.slice(0, q) + (kept.length ? '?' + kept.join('&') : ''), secrets };
}

// Put the secrets typed at reconnect back into the URI.
function withSecrets(uri, names, values) {
  for (const name of names || []) {
    const value = values && values[name];
    if (!value) continue;
    if (name === AWS_TOKEN) {
      const prop = encodeURIComponent(`${AWS_TOKEN}:${value}`);
      if (/[?&]authMechanismProperties=/i.test(uri)) {
        uri = uri.replace(/([?&]authMechanismProperties=[^&]*)/i, (m) => `${m}${encodeURIComponent(',')}${prop}`);
        continue;
      }
      uri = appendOption(uri, `authMechanismProperties=${prop}`);
    } else uri = appendOption(uri, `${name}=${encodeURIComponent(value)}`);
  }
  return uri;
}

function appendOption(uri, option) {
  if (uri.includes('?')) return uri + (/[?&]$/.test(uri) ? '' : '&') + option;
  // Options come after a slash: mongodb://host/?a=b
  const hasPath = uri.replace(/^mongodb(?:\+srv)?:\/\//, '').includes('/');
  return `${uri}${hasPath ? '' : '/'}?${option}`;
}

function withPassword(uri, password) {
  if (!password) return uri;
  return uri.replace(/^(mongodb(?:\+srv)?:\/\/)([^@/:]*)@/, (_, s, u) => `${s}${u}:${encodeURIComponent(password)}@`);
}

function hostLabel(uri) {
  const m = uri.match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/);
  return m ? m[1] : uri;
}

// Never let a connection string (which may hold a password) reach the output, also when it was given
// as something else. One slash: in a file path, mongodb://h is mongodb:/h.
function redact(message, uri) {
  let m = String(message);
  if (uri) m = m.split(uri).join('<uri>');
  return m.replace(/mongodb(\+srv)?:\/+(?=[^\s/])(?:[^]*@)?[^\s"'<>]*/gi, 'mongodb$1://<redacted>')
    .replace(/(?<![^\s"'<>])[^\s"'<>:]{2,}:[^\s"'<>]*@[^\s"'<>]*/g, '<redacted>'); // user:password@host, but not C:\@x
}

function list() {
  let all;
  try { all = read(); } catch (_) { return []; } // the connect screen still has to load
  return all.filter(usable).map(({ id, name, uri, user, needsPassword, secrets }) => ({ id, name, host: hostLabel(uri), user, needsPassword, secrets: secrets || [] }));
}

function add(name, uri) {
  const { uri: clean, secrets } = stripSecrets(uri);
  const s = stripPassword(clean);
  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    name: (name || '').trim() || hostLabel(uri),
    uri: s.uri,
    user: s.user,
    needsPassword: s.hasPassword,
    secrets,
  };
  update((all) => [entry, ...all.filter((c) => !usable(c) || c.uri !== entry.uri)]);
  return { id: entry.id, name: entry.name, host: hostLabel(entry.uri), user: entry.user, needsPassword: entry.needsPassword, secrets };
}

function remove(id) {
  update((all) => all.filter((c) => !usable(c) || c.id !== id));
}

function resolve(id, password, secrets) {
  const c = read().find((x) => usable(x) && x.id === id);
  if (!c) return null;
  return withSecrets(withPassword(c.uri, password), c.secrets, secrets);
}

module.exports = { list, add, remove, resolve, hostLabel, redact, withLock, DIR, FILE, SECRET_OPTIONS };
