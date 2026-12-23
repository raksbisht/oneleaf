'use strict';
// The local web server: serves the single-page UI and a small JSON API.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { MongoServerError } = require('mongodb');
const db = require('./db');
const store = require('./store');
const { showArg, boolValue, wholeNumber } = require('./cli');
const pkg = require('../package.json');

const UI_FILE = path.join(__dirname, '..', 'ui', 'index.html');
const DEFAULT_PORT = 7171;
const MAX_BODY = 64 * 1024 * 1024;

function parseArgs(args) {
  const o = { port: null, host: '127.0.0.1', open: true };
  for (let i = 0; i < args.length; i++) {
    let a = args[i], v;
    if (a.includes('=')) [a, v] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)];
    const next = () => (v !== undefined ? v : args[++i]);
    if (a === '--port' || a === '-p') o.port = wholeNumber(next() || '');
    else if (a === '--host') o.host = parseHost(next());
    else if (a === '--no-open') o.open = !boolValue('no-open', v);
    else if (a === '--help' || a === '-h') o.help = true;
    else {
      const shown = showArg(args[i]);
      const hint = shown === '<redacted>' || a === '--uri' ? 'Run "oneleaf" and paste the connection string in the browser. ' : '';
      throw new Error(`Unknown option "${shown}". ${hint}Run "oneleaf --help".`);
    }
  }
  if (o.port !== null && !(o.port > 0 && o.port < 65536)) throw new Error('--port must be a number between 1 and 65535.');
  return o;
}

// An empty host, and other spellings of 0.0.0.0 such as "0", would open the server to the whole network.
function parseHost(value) {
  const host = (value || '').trim();
  if (!host || host.startsWith('-')) throw new Error('--host needs an address, like 127.0.0.1.');
  const bare = host.replace(/^\[(.*)\]$/, '$1');
  const [, addr, zone] = bare.match(/^([^%]*)([^]*)$/); // fe80::1%eth0
  // Use the form browsers send: 0:0:0:0:0:0:0:1 becomes ::1.
  let name = '';
  try {
    if (!/[\s/?#@\\]/.test(addr)) name = new URL(`http://${addr.includes(':') ? `[${addr}]` : addr}`).hostname.replace(/^\[|\]$/g, '');
  } catch (_) { /* refused below */ }
  if (!name) throw new Error(`"${showArg(host)}" isn't a valid --host. Use an address like 127.0.0.1, without a port.`);
  if (['0.0.0.0', '::', '::ffff:0:0'].includes(name) && bare !== '0.0.0.0' && bare !== '::') {
    throw new Error(`--host "${host}" means every network address. If you want that, write 0.0.0.0 or ::.`);
  }
  return name + zone;
}

function listen(server, port, host, tries) {
  return new Promise((resolve, reject) => {
    const attempt = (p, left) => {
      const onErr = (e) => {
        server.removeListener('listening', onOk);
        if (e.code === 'EADDRINUSE' && left > 0) attempt(p + 1, left - 1);
        else reject(e.code === 'EADDRINUSE' ? new Error(`Port ${p} is already in use. Try --port <number>.`) : e);
      };
      const onOk = () => { server.removeListener('error', onErr); resolve(p); };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(p, host);
    };
    attempt(port, tries);
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '""', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch (_) { /* the URL is printed anyway */ }
}

async function start(args) {
  const opts = parseArgs(args);
  if (opts.help) {
    process.stdout.write('Usage: oneleaf [serve] [--port 7171] [--host 127.0.0.1] [--no-open]\n');
    return;
  }
  const token = crypto.randomBytes(16).toString('hex');
  const sessions = new Map(); // connId -> { uri, label }
  let html = null;

  // How many sessions and running requests need the client of each URI. The last one closes it.
  const users = new Map();
  const hold = (uri) => users.set(uri, (users.get(uri) || 0) + 1);
  const release = async (uri) => {
    const left = users.get(uri) - 1;
    if (left) return void users.set(uri, left);
    users.delete(uri);
    await db.disconnect(uri);
  };

  const api = {
    async meta() {
      return { version: pkg.version, saved: store.list() };
    },
    async connect(b) {
      let uri = b.uri;
      if (b.savedId) {
        uri = store.resolve(b.savedId, b.password, b.secrets);
        if (!uri) throw db.userError('That saved connection was removed.');
      }
      uri = (uri || '').trim();
      hold(uri); // for the session
      let databases, info;
      try {
        const client = await db.connect(uri);
        [databases, info] = await Promise.all([db.listDatabases(client), db.serverInfo(client)]);
      } catch (e) {
        await release(uri);
        throw e;
      }
      let saveError; // the connection itself works, so keep it
      if (b.save && !b.savedId) try { store.add(b.name, uri); } catch (e) { saveError = `Connected, but not saved. ${cleanError(e)}`; }
      const connId = crypto.randomBytes(8).toString('hex');
      const label = store.hostLabel(uri);
      sessions.set(connId, { uri, label });
      return { connId, label, version: info.version, databases, saved: store.list(), saveError };
    },
    async disconnect(b) {
      const s = sessions.get(b.connId);
      if (sessions.delete(b.connId)) await release(s.uri);
      return { ok: true };
    },
    async databases(b, c) { return { databases: await db.listDatabases(c) }; },
    async collections(b, c) { return { collections: await db.listCollections(c, b.db) }; },
    async find(b, c) { return db.find(c, b.db, b.coll, b); },
    async stats(b, c) { return db.stats(c, b.db, b.coll); },
    async get(b, c) { return { document: await db.getDocument(c, b.db, b.coll, idArg(b.id)) }; },
    async insert(b, c) { return db.insertDocument(c, b.db, b.coll, b.doc, { like: idArg(b.like) }); },
    async replace(b, c) { return db.replaceDocument(c, b.db, b.coll, idArg(b.id), b.doc, { expected: b.expected }); },
    async remove(b, c) { return db.deleteDocument(c, b.db, b.coll, idArg(b.id)); },
    async updateMany(b, c) { return db.updateMany(c, b.db, b.coll, b.filter, b.update, { all: b.all }); },
    async deleteMany(b, c) { return db.deleteMany(c, b.db, b.coll, b.filter, { all: b.all }); },
    async savedRemove(b) { store.remove(b.id); return { saved: store.list() }; },
    async aggregate(b, c) { return db.aggregate(c, b.db, b.coll, b.pipeline, { limit: b.limit, allowWrites: b.allowWrites === true }); },
    async preview(b, c) { return b.stages ? db.previewStages(c, b.db, b.coll, b.stages, { limit: b.limit }) : db.previewPipeline(c, b.db, b.coll, b.pipeline, { limit: b.limit }); },
    async schema(b, c) { return db.analyzeSchema(c, b.db, b.coll, { filter: b.filter, sample: b.sample }); },
    async explain(b, c) { return db.explain(c, b.db, b.coll, b.pipeline ? { pipeline: b.pipeline } : { filter: b.filter, sort: b.sort }); },
    async indexes(b, c) { return { indexes: await db.listIndexes(c, b.db, b.coll) }; },
    async createIndex(b, c) { return db.createIndex(c, b.db, b.coll, b.keys, b.options || {}); },
    async dropIndex(b, c) { return db.dropIndex(c, b.db, b.coll, b.name); },
    async createCollection(b, c) { return db.createCollection(c, b.db, b.coll); },
    async dropCollection(b, c) { return db.dropCollection(c, b.db, b.coll); },
    async renameCollection(b, c) { return db.renameCollection(c, b.db, b.coll, b.to); },
    async dropDatabase(b, c) { return db.dropDatabase(c, b.db); },
    async exportDocs(b, c) {
      const r = await db.exportDocs(c, b.db, b.coll, { format: b.format, filter: b.filter, sort: b.sort });
      return { filename: `${b.coll}.${r.ext}`, contentType: r.contentType, count: r.count, body: r.body };
    },
    async importDocs(b, c) { return db.importDocs(c, b.db, b.coll, b.text, b.format); },
  };
  const NEEDS_CONN = new Set(['databases', 'collections', 'find', 'stats', 'get', 'insert', 'replace', 'remove', 'updateMany', 'deleteMany',
    'aggregate', 'preview', 'schema', 'explain', 'indexes', 'createIndex', 'dropIndex', 'createCollection', 'dropCollection',
    'renameCollection', 'dropDatabase', 'exportDocs', 'importDocs']);

  // String _ids are passed as JSON strings so "123" stays a string.
  function idArg(id) { return typeof id === 'string' ? JSON.stringify(id) : id; }

  function send(res, status, body, type = 'application/json') {
    // First, because this throws when the text gets too long.
    const text = type === 'application/json' ? JSON.stringify(body) : body;
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    });
    res.end(text);
  }

  const allowedHosts = new Set();
  const server = http.createServer(async (req, res) => {
    // Block DNS-rebinding: only answer to the address we printed.
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) return send(res, 421, { error: 'Wrong host.' });
    let url;
    try { url = new URL(req.url, 'http://x'); } catch (_) { return send(res, 400, { error: 'Bad request.' }); }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      if (!html || process.env.ONELEAF_DEV) html = fs.readFileSync(UI_FILE, 'utf8');
      return send(res, 200, html.replace('__ONELEAF_TOKEN__', token), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/favicon.svg') {
      return send(res, 200, FAVICON, 'image/svg+xml');
    }
    const m = url.pathname.match(/^\/api\/([a-zA-Z]+)$/);
    if (!m || req.method !== 'POST') return send(res, 404, { error: 'Not found.' });
    // A custom header forces a CORS preflight, which we never approve, so other sites can't call the API.
    if (req.headers['x-oneleaf-token'] !== token) return send(res, 403, { error: 'Forbidden.' });
    const fn = Object.hasOwn(api, m[1]) && api[m[1]];
    if (!fn) return send(res, 404, { error: 'Unknown action.' });
    let uri; // held while the request runs
    try {
      const body = await readJson(req);
      let client;
      if (NEEDS_CONN.has(m[1])) {
        const s = sessions.get(body.connId);
        if (!s) return send(res, 401, { error: 'Not connected. Please connect again.' });
        hold(uri = s.uri);
        client = await db.connect(uri);
      }
      send(res, 200, await fn(body, client));
    } catch (e) {
      if (res.headersSent) return res.destroy();
      send(res, e.userError ? 400 : 500, { error: cleanError(e), changed: e.changed });
    } finally {
      if (uri) await release(uri);
    }
  });

  const port = await listen(server, opts.port || DEFAULT_PORT, opts.host, opts.port ? 0 : 20);
  const everywhere = opts.host === '0.0.0.0' || opts.host === '::';
  const shownHost = everywhere ? '127.0.0.1' : opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  // Bound to every address: also answer to this computer's own IPs. Host names
  // stay refused, because those are what DNS rebinding relies on.
  const ownIps = !everywhere ? [] : Object.values(os.networkInterfaces()).flat()
    .filter((i) => !i.internal && (i.family === 'IPv4' || (opts.host === '::' && !i.address.startsWith('fe80'))))
    .map((i) => (i.family === 'IPv6' ? `[${i.address}]` : i.address));
  for (const h of ['127.0.0.1', 'localhost', '[::1]', shownHost, ...ownIps]) {
    allowedHosts.add(`${h}:${port}`.toLowerCase());
    if (port === 80) allowedHosts.add(h.toLowerCase()); // browsers leave out the default port
  }
  const url = `http://${shownHost}:${port}/`;
  process.stdout.write(`\n  OneLeaf ${pkg.version} is running at ${url}\n  Made for local development and test databases, not production.\n  Press Ctrl+C to stop.\n\n`);
  if (opts.host !== '127.0.0.1' && opts.host !== 'localhost') {
    if (ownIps.length) process.stdout.write(`  From other computers: ${ownIps.map((h) => `http://${h}:${port}/`).join('  ')}\n`);
    process.stdout.write('  Note: you bound to a non-local address. Anyone who can reach it and load the page can use your connections.\n\n');
  }
  if (opts.open) openBrowser(url);

  const stop = async () => {
    server.close();
    await db.closeAll();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return { server, port, url };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      // Read the rest without keeping it, so the browser gets the message instead of a dropped connection.
      if (size > MAX_BODY) { chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(db.userError('That is too large to send from the browser (64 MB at most). For big files, use "oneleaf import" in a terminal.'));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(db.userError('Bad request.')); }
    });
    req.on('error', reject);
  });
}

function cleanError(e) {
  let msg = (e && e.message) || String(e);
  msg = msg.replace(/(mongodb(?:\+srv)?:\/\/[^:@/\s]+):[^@\s]+@/g, '$1:****@');
  msg = msg.replace(new RegExp(`(\\b(?:${store.SECRET_OPTIONS.join('|')})=)[^&\\s]+`, 'gi'), '$1****')
    .replace(/(AWS_SESSION_TOKEN(?::|%3A))[^&,\s]+/gi, '$1****');
  // An error from the server can quote any data, so its text says little.
  const fromServer = e instanceof MongoServerError;
  if (!fromServer && /ECONNREFUSED|Server selection timed out|getaddrinfo/.test(msg)) msg = "Couldn't reach the server. Check the host and port, and that MongoDB is running.";
  else if (/Authentication failed/i.test(msg) && (!fromServer || [18, 8000].includes(e.code))) msg = 'Authentication failed. Check the username and password.';
  else if (msg === 'Invalid string length') msg = 'That is too large to send to the browser. Use a filter to get less, or "oneleaf export" in a terminal.';
  return msg;
}

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120" role="img" aria-label="OneLeaf"> <rect width="120" height="120" rx="28" fill="#0E7C66"/> <g transform="rotate(-28 60 60)"> <path d="M60 16 C90 30 96 70 60 106 C24 70 30 30 60 16Z" fill="#E8F7EF"/> <line x1="60" y1="34" x2="60" y2="90" stroke="#0E7C66" stroke-width="7" stroke-linecap="round"/> <line x1="60" y1="34" x2="50" y2="44" stroke="#0E7C66" stroke-width="7" stroke-linecap="round"/> </g> </svg>`;

module.exports = { start };
