'use strict';
// Agent-friendly CLI: every command prints one JSON value on stdout
// (except export without --out, which prints the JSON or CSV file itself).
// Errors go to stderr as {"error": "..."} with a meaningful exit code.
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { ObjectId } = require('mongodb');
const db = require('./db');
const dry = require('./dryrun');
const changes = require('./changes');
const { redact } = require('./store');
const { suggestIndex } = require('./suggest');
const { budget, checkFits, jsonSize, MIN_BYTES } = require('./limit');

const EXIT = { OK: 0, ERROR: 1, USAGE: 2, NOT_FOUND: 3 };

const CONN = '  --uri <uri>        MongoDB connection string (or set ONELEAF_URI)\n  --pretty           Indent the JSON output';
const DB = '  --db <name>        Database name';
const COLL = '  --coll <name>      Collection name (alias: --collection)';
const ID = '  --id <id>          _id: a 24-hex ObjectId, ObjectId("..."), a number, a string,\n                     or Extended JSON like {"$oid":"..."}';
const DOC = '  --doc <json>       The document as JSON / Extended JSON (use "-" to read stdin)';
const ALL = '  --all              Every document in the collection, instead of --filter';
const WRITES = '  --allow-writes     Required: writes are refused without it\n  --dry-run          Only show what would happen. Never writes, and needs no --allow-writes';
const MAX_BYTES = `  --max-bytes <n>    Leave out documents that would make the output larger than this (at least ${MIN_BYTES};\n                     default: no limit). See truncated and reason in the output`;
const DRY_BYTES = '  --max-bytes <n>    With --dry-run: the largest output, as for find';

const YES = '  --yes              Required too (not for --dry-run): confirms you mean it. This is permanent.';
const PIPELINE = '  --pipeline <json>  Aggregation pipeline, e.g. \'[{"$match":{"status":"paid"}},{"$group":{"_id":"$city","n":{"$sum":1}}}]\'';
const FORMAT = '  --format json|csv  File format';

const COMMANDS = {
  dbs: { flags: [], req: [], summary: 'List databases (name, sizeOnDisk, empty).', usage: 'oneleaf dbs [--uri <uri>]', opts: [] },
  collections: { flags: ['db'], req: ['db'], summary: 'List collections in a database.', usage: 'oneleaf collections --db <db>', opts: [DB] },
  find: {
    flags: ['db', 'coll', 'filter', 'sort', 'projection', 'limit', 'skip', 'max-bytes'], req: ['db', 'coll'],
    summary: 'Find documents. Prints {total, skip, limit, documents, hasMore, nextSkip?}. For the next page pass --skip <nextSkip>, with a --sort that ends in a unique field like _id.',
    usage: "oneleaf find --db <db> --coll <c> [--filter '{...}'] [--sort '{...}'] [--projection '{...}'] [--limit 20] [--skip 0]",
    opts: [DB, COLL,
      '  --filter <json>    Query filter, e.g. \'{"status":"active","age":{"$gt":30}}\'',
      '  --sort <json>      Sort spec, e.g. \'{"createdAt":-1}\'',
      '  --projection <json> Fields to include/exclude, e.g. \'{"name":1}\'',
      '  --limit <n>        Max documents (default 20, max 500)',
      '  --skip <n>         Documents to skip (default 0)', MAX_BYTES],
  },
  count: { flags: ['db', 'coll', 'filter'], req: ['db', 'coll'], summary: 'Count documents. Prints {count}.', usage: "oneleaf count --db <db> --coll <c> [--filter '{...}']", opts: [DB, COLL, '  --filter <json>    Query filter (default: all documents)'] },
  stats: { flags: ['db', 'coll'], req: ['db', 'coll'], summary: 'Collection size, document count and indexes.', usage: 'oneleaf stats --db <db> --coll <c>', opts: [DB, COLL] },
  get: { flags: ['db', 'coll', 'id', 'max-bytes'], req: ['db', 'coll', 'id'], summary: 'Get one document by _id. Exit code 3 if not found.', usage: 'oneleaf get --db <db> --coll <c> --id <id>', opts: [DB, COLL, ID, '  --max-bytes <n>    Fail if the document is larger than this, and say how to read parts of it'] },
  aggregate: {
    flags: ['db', 'coll', 'pipeline', 'limit', 'max-bytes'], req: ['db', 'coll', 'pipeline'],
    summary: 'Run an aggregation pipeline. Prints {documents, count, truncated, limit, ms}. A pipeline with $out or $merge writes data and needs --allow-writes.',
    usage: "oneleaf aggregate --db <db> --coll <c> --pipeline '[...]' [--limit 50]",
    opts: [DB, COLL, PIPELINE, '  --limit <n>        Max result documents (default 50, max 1000)', MAX_BYTES,
      '  --allow-writes     Only needed for a pipeline with $out or $merge'],
  },
  preview: {
    flags: ['db', 'coll', 'pipeline', 'limit', 'max-bytes'], req: ['db', 'coll', 'pipeline'],
    summary: 'Show what comes out of each stage of a pipeline. Never writes: it stops before $out or $merge. Prints {stages: [{stage, definition, count, documents}], notRun?}; exit code 1 if a stage fails.',
    usage: "oneleaf preview --db <db> --coll <c> --pipeline '[...]' [--limit 5]",
    opts: [DB, COLL, PIPELINE, '  --limit <n>        Documents to show for each stage (default 5, max 20)', MAX_BYTES],
  },
  schema: {
    flags: ['db', 'coll', 'filter', 'sample', 'max-bytes'], req: ['db', 'coll'],
    summary: 'Describe the fields in a random sample of documents: types, how often each is present, ranges and common values. Prints {sampled, fields, truncated?}.',
    usage: "oneleaf schema --db <db> --coll <c> [--filter '{...}'] [--sample 1000]",
    opts: [DB, COLL, '  --filter <json>    Only look at documents that match', '  --sample <n>       Documents to look at (default 1000, max 10000)', '  --max-bytes <n>    Leave out fields that would make the output larger than this'],
  },
  explain: {
    flags: ['db', 'coll', 'filter', 'sort', 'limit', 'pipeline', 'raw'], req: ['db', 'coll'],
    summary: 'Explain how a find or a pipeline runs: index used, collection scan, docs examined, time. When an index would clearly help, it suggests one but never creates it. Prints {summary, suggestion?} (with --raw also raw).',
    usage: "oneleaf explain --db <db> --coll <c> [--filter '{...}'] [--sort '{...}'] [--limit n] | [--pipeline '[...]'] [--raw]",
    opts: [DB, COLL, '  --filter <json>    Query filter to explain', '  --sort <json>      Sort spec', '  --limit <n>        Limit',
      PIPELINE + ' (instead of --filter/--sort)', '  --raw              Also print the full plan from MongoDB'],
  },
  indexes: { flags: ['db', 'coll'], req: ['db', 'coll'], summary: 'List a collection\'s indexes: [{name, key, unique?, sparse?, expireAfterSeconds?, ...}].', usage: 'oneleaf indexes --db <db> --coll <c>', opts: [DB, COLL] },
  export: {
    flags: ['db', 'coll', 'format', 'filter', 'sort', 'projection', 'limit', 'out'], req: ['db', 'coll'],
    summary: 'Export documents as a JSON array (Extended JSON) or CSV. Prints the file itself on stdout, or with --out writes it and prints {exported, file, format}.',
    usage: "oneleaf export --db <db> --coll <c> [--format json|csv] [--filter '{...}'] [--sort '{...}'] [--projection '{...}'] [--limit n] [--out file]",
    opts: [DB, COLL, FORMAT + ' (default json)', '  --filter <json>    Query filter', '  --sort <json>      Sort spec',
      '  --projection <json> Fields to include/exclude', '  --limit <n>        Max documents (default: all)', '  --out <file>       Write to this file instead of stdout'],
    output: 'Output: the JSON or CSV file on stdout (not a wrapper), or {exported, file, format} with --out.',
  },
  insert: { flags: ['db', 'coll', 'doc'], req: ['db', 'coll', 'doc'], write: true, summary: 'Insert one document. Prints {insertedId}.', usage: "oneleaf insert --db <db> --coll <c> --doc '{...}' --allow-writes", opts: [DB, COLL, DOC, WRITES] },
  update: { flags: ['db', 'coll', 'id', 'doc', 'max-bytes'], req: ['db', 'coll', 'id', 'doc'], write: true, summary: 'Replace a whole document by _id (not a partial update). Prints {matched, modified}.', usage: "oneleaf update --db <db> --coll <c> --id <id> --doc '{...}' --allow-writes", opts: [DB, COLL, ID, DOC, WRITES, DRY_BYTES] },
  delete: { flags: ['db', 'coll', 'id', 'max-bytes'], req: ['db', 'coll', 'id'], write: true, summary: 'Delete one document by _id. Prints {deleted}. Exit code 3 if not found.', usage: 'oneleaf delete --db <db> --coll <c> --id <id> --allow-writes', opts: [DB, COLL, ID, WRITES, DRY_BYTES] },
  'update-many': {
    flags: ['db', 'coll', 'filter', 'update', 'all', 'max-bytes'], req: ['db', 'coll', 'update'], write: true,
    summary: 'Change every document that matches a filter, with update operators. Prints {matched, modified}. Check it with --dry-run first.',
    usage: "oneleaf update-many --db <db> --coll <c> --filter '{...}' --update '{\"$set\":{...}}' --allow-writes",
    opts: [DB, COLL, '  --filter <json>    Which documents to change', '  --update <json>    Update operators, e.g. \'{"$set":{"status":"paid"}}\', or an update pipeline', ALL, WRITES, DRY_BYTES],
  },
  'delete-many': {
    flags: ['db', 'coll', 'filter', 'all', 'max-bytes'], req: ['db', 'coll'], write: true,
    summary: 'Permanently delete every document that matches a filter. Prints {deleted}. Check it with --dry-run first.',
    usage: "oneleaf delete-many --db <db> --coll <c> --filter '{...}' --allow-writes",
    opts: [DB, COLL, '  --filter <json>    Which documents to delete', ALL, WRITES, DRY_BYTES],
  },
  'create-index': {
    flags: ['db', 'coll', 'keys', 'name', 'unique', 'sparse', 'ttl'], req: ['db', 'coll', 'keys'], write: true,
    summary: 'Create an index. Prints {name}.',
    usage: "oneleaf create-index --db <db> --coll <c> --keys '{\"email\":1}' [--name <n>] [--unique] [--sparse] [--ttl <seconds>] --allow-writes",
    opts: [DB, COLL, '  --keys <json>      Index keys, e.g. \'{"email":1}\', \'{"a":1,"b":-1}\' or \'{"title":"text"}\'',
      '  --name <name>      Index name (default: MongoDB picks one, like email_1)', '  --unique           Unique index', '  --sparse           Sparse index',
      '  --ttl <seconds>    TTL index: delete documents this many seconds after the indexed date', WRITES],
  },
  'drop-index': { flags: ['db', 'coll', 'name'], req: ['db', 'coll', 'name'], write: true, summary: 'Drop an index by name. Prints {dropped}. Exit code 3 if there is no such index.', usage: 'oneleaf drop-index --db <db> --coll <c> --name <index> --allow-writes', opts: [DB, COLL, '  --name <name>      Index name, as shown by "oneleaf indexes"', WRITES] },
  'create-collection': { flags: ['db', 'coll'], req: ['db', 'coll'], write: true, summary: 'Create an empty collection. Prints {created, database}.', usage: 'oneleaf create-collection --db <db> --coll <c> --allow-writes', opts: [DB, COLL, WRITES] },
  'drop-collection': { flags: ['db', 'coll', 'yes'], req: ['db', 'coll'], write: true, confirm: true, summary: 'Permanently drop a collection, its documents and its indexes. Prints {dropped}. Exit code 3 if it doesn\'t exist.', usage: 'oneleaf drop-collection --db <db> --coll <c> --allow-writes --yes', opts: [DB, COLL, WRITES, YES] },
  'rename-collection': { flags: ['db', 'coll', 'to'], req: ['db', 'coll', 'to'], write: true, summary: 'Rename a collection within its database. Prints {renamed, to}. Exit code 3 if it doesn\'t exist.', usage: 'oneleaf rename-collection --db <db> --coll <c> --to <new-name> --allow-writes', opts: [DB, COLL, '  --to <name>        New collection name (must not exist yet)', WRITES] },
  'drop-database': { flags: ['db', 'yes'], req: ['db'], write: true, confirm: true, summary: 'Permanently drop a whole database and every collection in it. Prints {dropped}. Exit code 3 if it doesn\'t exist.', usage: 'oneleaf drop-database --db <db> --allow-writes --yes', opts: [DB, WRITES, YES] },
  import: {
    flags: ['db', 'coll', 'file', 'format', 'max-bytes'], req: ['db', 'coll', 'file'], write: true,
    summary: 'Insert documents from a JSON array, newline-delimited JSON or CSV file. Prints {inserted, failed, firstError?}; exit code 1 if any failed.',
    usage: 'oneleaf import --db <db> --coll <c> --file <path|-> [--format json|csv] --allow-writes',
    opts: [DB, COLL, '  --file <path>      File to read ("-" for stdin)',
      FORMAT + ' (default: from the file extension, else from the content)', WRITES, DRY_BYTES],
  },
  log: {
    flags: ['limit'], req: [], local: true,
    summary: 'Show the latest writes made with the CLI and the MCP server on this computer, newest first. Needs no connection. Prints [{time, via, command, host, db, collection, ok, ...}].',
    usage: 'oneleaf log [--limit 20]',
    opts: ['  --limit <n>        Changes to show (default 20)', '', 'The log holds no documents, values or connection strings. To keep none, set ONELEAF_NO_LOG=1.', ''],
  },
};

const BOOL_FLAGS = new Set(['pretty', 'allow-writes', 'help', 'unique', 'sparse', 'raw', 'yes', 'all', 'dry-run']);
const ALIASES = { __proto__: null, collection: 'coll', c: 'coll', h: 'help' };

function usageError(message) {
  const e = new Error(message);
  e.exitCode = EXIT.USAGE;
  return e;
}

// The value of an on/off flag: on when it is given alone, and never guessed from anything unclear.
function boolValue(name, value) {
  if (value === undefined || /^(true|1|yes|on)$/i.test(value)) return true;
  if (/^(false|0|no|off)$/i.test(value)) return false;
  throw usageError(`--${name} can only be true or false (or given without a value, for true).`);
}

function parseFlags(args) {
  const flags = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-') || a === '-') throw unexpected(a);
    let name = a.replace(/^--?/, '');
    let value;
    const eq = name.indexOf('=');
    if (eq !== -1) { value = name.slice(eq + 1); name = name.slice(0, eq); }
    if (!/^[\w-]+$/.test(name)) throw unexpected(a);
    name = ALIASES[name] || name;
    if (BOOL_FLAGS.has(name)) {
      const on = boolValue(name, value);
      if (name === 'dry-run' && flags[name] === !on) throw usageError('--dry-run is given both on and off.');
      flags[name] = on;
      continue;
    }
    if (value === undefined) {
      const next = args[i + 1];
      if (next === undefined || (next.startsWith('--') && next.length > 2)) throw usageError(`--${name} needs a value.`);
      value = next;
      i++;
    }
    flags[name] = value;
  }
  return flags;
}

function commandHelp(name) {
  const c = COMMANDS[name];
  const lines = [`oneleaf ${name}: ${c.summary}`, '', 'Usage', `  ${c.usage}`, '', 'Options', ...c.opts, CONN, '',
    c.output || 'Output: one JSON value on stdout.', 'Errors: {"error":"..."} on stderr.',
    'Exit codes: 0 ok, 1 runtime/MongoDB error, 2 usage error, 3 not found.', ''];
  return lines.join('\n');
}

// An argument we don't understand, as it can be printed: without any =value, and no connection string.
function showArg(arg) {
  const name = arg.match(/^([\w-]+)(=|$)/);
  if (name) return name[1];
  return /mongodb(\+srv)?:|@/i.test(arg) ? '<redacted>' : arg;
}

function unexpected(arg) {
  const shown = showArg(arg);
  return usageError(`Unexpected argument "${shown}". ${shown === '<redacted>' ? 'For a connection string, set ONELEAF_URI or pass --uri.' : 'Flags look like --name value.'}`);
}

function getUri(flags) {
  return uriValue(flags.uri) || process.env.ONELEAF_URI || '';
}

// A --uri that is given but empty (say, from an unset variable) must not mean another server.
function uriValue(value) {
  if (value !== undefined && !value.trim()) throw usageError('--uri needs a connection string. To use ONELEAF_URI, leave out --uri.');
  return value;
}

function readStdin() {
  let data;
  try { data = fs.readFileSync(0); } catch (e) { throw usageError('Could not read from stdin.'); }
  return decodeText(data, 'stdin');
}

// Other encodings would lose characters without anyone noticing.
function decodeText(data, what) {
  // UTF-16 without a byte order mark can be valid UTF-8, with a null byte in every character.
  const utf8 = data[0] !== 0 && data[1] !== 0;
  try { if (utf8) return new TextDecoder('utf-8', { fatal: true }).decode(data); } catch (e) {
    if (e.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw usageError(`Could not read ${what}: ${e.code || e.message}`);
  }
  throw usageError(`${what} isn't UTF-8. Save the file as UTF-8, then try again.`);
}

function isObjectIdHex(s) { return typeof s === 'string' && /^[0-9a-fA-F]{24}$/.test(s); }

// Turn an id given by a person or an agent into what db.js expects. A bare
// 24-hex string is tried as an ObjectId first, then as a plain string.
async function resolveId(client, dbName, coll, id) {
  if (typeof id !== 'string') return id;
  let s = id.trim();
  const m = s.match(/^ObjectId\(\s*["']([0-9a-fA-F]{24})["']\s*\)$/);
  if (m) return { $oid: m[1] };
  if (isObjectIdHex(s)) {
    const hit = await client.db(dbName).collection(coll)
      .findOne({ _id: new ObjectId(s) }, { projection: { _id: 1 } });
    return hit ? { $oid: s } : JSON.stringify(s);
  }
  return s;
}

function intFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  const n = wholeNumber(flags[name]);
  if (n === undefined) throw usageError(`--${name} must be a whole number.`);
  return n;
}

// The number that some text of digits stands for. Number() alone reads blank text as 0.
function wholeNumber(text) {
  const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return Number.isInteger(n) ? n : undefined;
}

function need(flags, name) {
  const v = flags[name];
  if (v === undefined || v === '') throw usageError(`Missing --${name}.`);
  return v;
}

// note.id gets the _id that a single-document write is about, for the change log.
async function execute(command, flags, client, note = {}) {
  const write = flags['dry-run'] ? dry : db; // the same functions, but these never write
  const room = budget(intFlag(flags, 'max-bytes'), flags.pretty ? prettySize : jsonSize);
  switch (command) {
    case 'dbs': return db.listDatabases(client);
    case 'collections': return db.listCollections(client, need(flags, 'db'));
    case 'find': return db.find(client, need(flags, 'db'), need(flags, 'coll'), {
      filter: flags.filter, sort: flags.sort, projection: flags.projection,
      limit: intFlag(flags, 'limit'), skip: intFlag(flags, 'skip'), budget: room,
    });
    case 'count': return { count: await db.count(client, need(flags, 'db'), need(flags, 'coll'), flags.filter) };
    case 'stats': return db.stats(client, need(flags, 'db'), need(flags, 'coll'));
    case 'get': {
      const [d, c] = [need(flags, 'db'), need(flags, 'coll')];
      const doc = await db.getDocument(client, d, c, await resolveId(client, d, c, need(flags, 'id')));
      if (!doc) throw notFound('No document with that _id.');
      return checkFits(doc, room);
    }
    case 'insert': return write.insertDocument(client, need(flags, 'db'), need(flags, 'coll'), flags.doc);
    case 'update': {
      const [d, c] = [need(flags, 'db'), need(flags, 'coll')];
      const id = need(flags, 'id');
      try {
        note.id = await resolveId(client, d, c, id);
        return await write.replaceDocument(client, d, c, note.id, flags.doc, { budget: room });
      } catch (e) {
        if (e.userError && /no longer exists/.test(e.message)) throw notFound('No document with that _id.');
        throw e;
      }
    }
    case 'update-many': return write.updateMany(client, need(flags, 'db'), need(flags, 'coll'), flags.filter, flags.update, { all: !!flags.all, budget: room });
    case 'delete-many': return write.deleteMany(client, need(flags, 'db'), need(flags, 'coll'), flags.filter, { all: !!flags.all, budget: room });
    case 'delete': {
      const [d, c] = [need(flags, 'db'), need(flags, 'coll')];
      note.id = await resolveId(client, d, c, need(flags, 'id'));
      const res = await write.deleteDocument(client, d, c, note.id, { budget: room });
      if (!(res.deleted ?? res.wouldDelete)) throw notFound('No document with that _id.');
      return res;
    }
    case 'aggregate': return db.aggregate(client, need(flags, 'db'), need(flags, 'coll'), flags.pipeline, {
      limit: intFlag(flags, 'limit'), allowWrites: !!flags['allow-writes'], budget: room,
    });
    case 'preview': {
      const res = await db.previewPipeline(client, need(flags, 'db'), need(flags, 'coll'), flags.pipeline, { limit: intFlag(flags, 'limit'), budget: room });
      const last = res.stages[res.stages.length - 1];
      if (last.error) {
        const e = new Error(`Stage ${res.stages.length} (${last.stage}) failed: ${last.error}`);
        e.exitCode = EXIT.ERROR;
        e[RESULT] = res;
        throw e;
      }
      return res;
    }
    case 'schema': return db.analyzeSchema(client, need(flags, 'db'), need(flags, 'coll'), { filter: flags.filter, sample: intFlag(flags, 'sample'), budget: room });
    case 'explain': {
      const opts = flags.pipeline !== undefined
        ? { pipeline: flags.pipeline }
        : { filter: flags.filter, sort: flags.sort, limit: intFlag(flags, 'limit') };
      const [d, c] = [need(flags, 'db'), need(flags, 'coll')];
      const { summary, raw } = await db.explain(client, d, c, opts);
      const suggestion = await suggestIndex(client, d, c, opts, summary);
      return { summary, ...(suggestion ? { suggestion } : {}), ...(flags.raw ? { raw } : {}) };
    }
    case 'indexes': return db.listIndexes(client, need(flags, 'db'), need(flags, 'coll'));
    case 'export': {
      const format = formatFlag(flags) || 'json';
      const res = db.exportStream(client, need(flags, 'db'), need(flags, 'coll'), {
        format, filter: flags.filter, sort: flags.sort, projection: flags.projection, limit: intFlag(flags, 'limit'),
      });
      if (flags.out === undefined) return { [RAW]: res.chunks };
      const file = path.resolve(flags.out);
      await writeOut(file, res.chunks);
      return { exported: res.count, file, format };
    }
    case 'create-index': return write.createIndex(client, need(flags, 'db'), need(flags, 'coll'), flags.keys, {
      name: flags.name, unique: !!flags.unique, sparse: !!flags.sparse, expireAfterSeconds: intFlag(flags, 'ttl'),
    });
    case 'drop-index': {
      const [d, c, name] = [need(flags, 'db'), need(flags, 'coll'), need(flags, 'name')];
      if (!(await collectionExists(client, d, c))) throw notFound(`No collection "${c}" in database "${d}".`);
      try {
        return await write.dropIndex(client, d, c, name);
      } catch (e) {
        if (e.codeName === 'IndexNotFound' || e.code === 27) throw notFound(`No index named "${name}" on ${c}. Run "oneleaf indexes" to see them.`);
        throw e;
      }
    }
    case 'create-collection': return write.createCollection(client, need(flags, 'db'), need(flags, 'coll'));
    case 'drop-collection': {
      const [d, c] = [need(flags, 'db'), need(flags, 'coll')];
      if (!(await collectionExists(client, d, c))) throw notFound(`No collection "${c}" in database "${d}".`);
      return write.dropCollection(client, d, c);
    }
    case 'rename-collection': {
      const [d, c] = [need(flags, 'db'), need(flags, 'coll')];
      if (!(await collectionExists(client, d, c))) throw notFound(`No collection "${c}" in database "${d}".`);
      try {
        return await write.renameCollection(client, d, c, need(flags, 'to'));
      } catch (e) {
        if (e.codeName === 'NamespaceExists' || e.code === 48 || (e.userError && /already exists/.test(e.message))) {
          throw Object.assign(new Error(`A collection named "${flags.to}" already exists in "${d}".`), { exitCode: EXIT.ERROR });
        }
        throw e;
      }
    }
    case 'drop-database': {
      const d = need(flags, 'db');
      if (!(await databaseExists(client, d))) throw notFound(`No database named "${d}".`);
      return write.dropDatabase(client, d);
    }
    case 'import': {
      const res = await write.importDocs(client, need(flags, 'db'), need(flags, 'coll'), importText(flags), importFormat(flags), { budget: room });
      if (res.wouldFail) {
        const e = new Error(`${res.wouldFail} of ${res.parsed} documents would fail to import: ${res.firstError}`);
        e[RESULT] = res;
        throw e;
      }
      if (res.failed) {
        const e = new Error(`${res.failed} of ${res.inserted + res.failed} documents failed to import${res.firstError ? `: ${res.firstError}` : '.'}`);
        e[RESULT] = res;
        throw e;
      }
      return res;
    }
    default: throw usageError(`Unknown command "${command}".`);
  }
}

// The size of a value in --pretty output: it can be nested in the reply up to four levels deep.
const prettySize = (v) => Buffer.byteLength(JSON.stringify([[[[v]]]], null, 2));

// Whether the command changes data, so that it belongs in the change log.
function isWrite(command, flags) {
  if (flags['dry-run']) return false;
  return !!COMMANDS[command].write || (command === 'aggregate' && db.pipelineWrites(db.parsePipeline(flags.pipeline)));
}

// Marks a result that is printed as-is (the chunks of export's JSON or CSV).
const RAW = Symbol('raw');
// The result that goes with an error, to print as well. Some MongoDB errors have a "result" too: the server's raw reply.
const RESULT = Symbol('result');

// Resolves once stdout has taken the text, so a slow reader holds up the export instead of
// filling memory. False when nobody reads it any more, as in "oneleaf export ... | head".
function print(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (e) => {
      if (!e) resolve(true);
      else if (e.code === 'EPIPE') resolve(false);
      else reject(new Error(`Could not write to stdout: ${e.code || e.message}`));
    });
  });
}

// Writes an export to a file. It goes to a temporary file first, which then takes the
// place of the old one, so an export that fails leaves things as they were.
async function writeOut(file, chunks) {
  const attempt = async (promise) => {
    try { return await promise; } catch (e) { throw new Error(`Could not write ${file}: ${e.code || e.message}`); }
  };
  const writeAll = async (to) => {
    try {
      for await (const chunk of chunks) await attempt(to.appendFile(chunk));
    } finally { await to.close(); }
  };
  const old = await attempt(fsp.stat(file).catch((e) => { if (e.code !== 'ENOENT') throw e; }));
  // What stdout or stderr already goes to: continue there. Opening it again would write over what else goes there.
  const fd = old && old.isFile() && [1, 2].find((n) => sameFile(n, old));
  if (fd) return writeAll({ appendFile: async (chunk) => fs.appendFileSync(fd, chunk), close() {} });
  // Only an ordinary file can be replaced: not a pipe or a device.
  if (old && !old.isFile()) return writeAll(await attempt(fsp.open(file, 'w')));
  if (old) await attempt(fsp.access(file, fs.constants.W_OK));

  const target = followLinks(file);
  let temp = path.join(path.dirname(target), `.oneleaf-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let tempDir;
  const remove = () => fs.rmSync(tempDir || temp, { recursive: true, force: true });
  const stop = (signal) => { remove(); process.kill(process.pid, signal); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of signals) process.once(s, stop);
  try {
    let to;
    try { to = await fsp.open(temp, 'wx', old ? 0o600 : 0o666); } catch (e) {
      if (!old) await attempt(Promise.reject(e));
      // The file can be written, but its folder can't.
      tempDir = await attempt(fsp.mkdtemp(path.join(os.tmpdir(), 'oneleaf-')));
      temp = path.join(tempDir, 'export');
      to = await attempt(fsp.open(temp, 'wx', 0o600));
    }
    const made = await to.stat();
    await writeAll(to);
    if (!old) return await attempt(fsp.rename(temp, target));
    // Replacing the file must not change its owner or permissions, or break hard links.
    if (!tempDir && old.nlink === 1 && old.uid === made.uid && old.gid === made.gid) {
      try {
        await fsp.chmod(temp, old.mode & 0o7777);
        return await fsp.rename(temp, target);
      } catch (_) { /* e.g. a file mounted into a container: copy into it instead */ }
    }
    await attempt(pipeline(fs.createReadStream(temp), fs.createWriteStream(target)));
  } finally {
    for (const s of signals) process.off(s, stop);
    remove();
  }
}

function sameFile(fd, stat) {
  try {
    const s = fs.fstatSync(fd);
    return s.dev === stat.dev && s.ino === stat.ino;
  } catch (_) { return false; }
}

// Where writing to the file would end up, also when a link points to a file that doesn't exist yet.
function followLinks(file) {
  try { return fs.realpathSync(file); } catch (_) { /* doesn't exist yet */ }
  let to;
  try { to = fs.readlinkSync(file); } catch (_) { return file; }
  return followLinks(path.resolve(fs.realpathSync(path.dirname(file)), to));
}

async function collectionExists(client, dbName, coll) {
  const hits = await client.db(dbName).listCollections({ name: coll }, { nameOnly: true }).toArray();
  return hits.length > 0;
}

// A database exists in MongoDB once it holds at least one collection.
async function databaseExists(client, dbName) {
  const hits = await client.db(dbName).listCollections({}, { nameOnly: true }).toArray();
  return hits.length > 0;
}

function formatFlag(flags) {
  if (flags.format === undefined) return undefined;
  const f = String(flags.format).toLowerCase();
  if (f !== 'json' && f !== 'csv') throw usageError('--format must be json or csv.');
  return f;
}

function importFormat(flags) {
  const f = formatFlag(flags);
  if (f) return f;
  const ext = path.extname(flags.file).toLowerCase();
  if (ext === '.csv') return 'csv';
  if (['.json', '.ndjson', '.jsonl'].includes(ext)) return 'json';
  return undefined; // db.importDocs looks at the content
}

function importText(flags) {
  if (flags.file === '-') return readStdin();
  let data;
  try { data = fs.readFileSync(flags.file); } catch (e) {
    throw usageError(e.code === 'ENOENT' ? `No file at ${flags.file}.` : `Could not read ${flags.file}: ${e.code || e.message}`);
  }
  return decodeText(data, flags.file);
}

// Parse JSON flags before connecting, so bad input is a usage error (exit 2).
function validate(command, flags) {
  for (const f of ['filter', 'sort', 'projection']) if (flags[f] !== undefined) db.parseObject(flags[f], f);
  for (const f of ['limit', 'skip', 'ttl', 'sample', 'max-bytes']) intFlag(flags, f);
  if (intFlag(flags, 'max-bytes') < MIN_BYTES) throw usageError(`--max-bytes must be at least ${MIN_BYTES}.`);
  if (flags['max-bytes'] !== undefined && COMMANDS[command].write && !flags['dry-run']) throw usageError(`For "${command}", --max-bytes only goes with --dry-run.`);
  formatFlag(flags);
  if (command === 'insert' || command === 'update') flags.doc = docFlag(flags);
  if (command === 'aggregate') {
    if (db.pipelineWrites(db.parsePipeline(flags.pipeline)) && !flags['allow-writes']) {
      throw usageError('This pipeline writes data ($out or $merge), so it needs --allow-writes. Add the flag only if you mean to write.');
    }
  }
  if (command === 'update-many' || command === 'delete-many') {
    const empty = !Object.keys(db.parseObject(flags.filter, 'filter')).length;
    if (empty && !flags.all) throw usageError(`"${command}" needs a --filter. To change every document in the collection, pass --all instead.`);
    if (!empty && flags.all) throw usageError('Give either --filter or --all, not both.');
    if (command === 'update-many') db.parseUpdate(flags.update);
  }
  if (command === 'preview') db.parsePipeline(flags.pipeline);
  if (command === 'explain' && flags.pipeline !== undefined) {
    if (flags.filter !== undefined || flags.sort !== undefined || flags.limit !== undefined) {
      throw usageError('Give either --pipeline or --filter/--sort/--limit, not both.');
    }
    db.parsePipeline(flags.pipeline);
  }
  if (command === 'create-index') {
    const keys = db.parseQuery(flags.keys, 'index keys');
    if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) {
      throw usageError('--keys looks like \'{"email":1}\' or \'{"name":"text"}\'.');
    }
  }
  if (command === 'drop-database' && ['admin', 'local', 'config'].includes(flags.db)) {
    throw usageError(`OneLeaf won't drop the ${flags.db} database.`);
  }
}

function docFlag(flags) {
  const raw = need(flags, 'doc');
  const text = raw === '-' ? readStdin() : raw;
  // Parse here so a bad document is a usage error before anything touches the server.
  db.parseDocument(text);
  return text;
}

function notFound(message) {
  const e = new Error(message);
  e.exitCode = EXIT.NOT_FOUND;
  return e;
}

async function run(command, args) {
  let flags = {};
  let uri = '';
  let code = EXIT.OK;
  process.stdout.on('error', () => {}); // print() handles them
  try {
    flags = parseFlags(args);
    const spec = COMMANDS[command];
    if (!spec) throw usageError(`Unknown command "${command}".`);
    if (flags.help) {
      await print(commandHelp(command));
      return;
    }
    const allowed = new Set([...spec.flags, 'uri', 'pretty', 'allow-writes', 'help', ...(spec.write ? ['dry-run'] : [])]);
    if (command === 'aggregate' && flags['dry-run'] !== undefined) {
      throw usageError('"aggregate" has no --dry-run, so nothing was run. Use "oneleaf preview" with the same pipeline: it never writes, and stops before $out or $merge.');
    }
    const unknown = Object.keys(flags).filter((f) => !allowed.has(f));
    if (unknown.length) throw usageError(`Unknown option --${unknown[0]} for "${command}". Run "oneleaf ${command} --help".`);
    if (spec.write && !flags['dry-run'] && !flags['allow-writes']) {
      throw usageError(`"${command}" changes data, so it needs --allow-writes. Add the flag only if you mean to write, or --dry-run to see what would happen.`);
    }
    if (spec.confirm && !flags['dry-run'] && !flags.yes) {
      throw usageError(`"${command}" permanently deletes data and can't be undone, so it also needs --yes.`);
    }
    for (const f of spec.req) need(flags, f);
    validate(command, flags);
    if (spec.local) {
      await print(JSON.stringify(changes.latest(intFlag(flags, 'limit') || 20), null, flags.pretty ? 2 : 0) + '\n');
      return;
    }
    uri = getUri(flags);
    if (!uri) throw usageError('No connection string. Pass --uri <connection-string> or set the ONELEAF_URI environment variable.');
    const client = await db.connect(uri);
    const note = {};
    const run = () => execute(command, flags, client, note);
    const result = await (isWrite(command, flags) ? changes.track({
      via: 'cli', command, client, note, resultOf: (e) => e[RESULT],
      args: { database: flags.db, collection: flags.coll, filter: flags.filter, all: flags.all, update: flags.update, keys: flags.keys, index: flags.name, to: flags.to, pipeline: flags.pipeline },
      warn: (warning) => process.stderr.write(JSON.stringify({ warning }) + '\n'),
    }, run) : run());
    if (result && result[RAW]) {
      for await (const chunk of result[RAW]) if (!(await print(chunk))) break;
    } else await print(JSON.stringify(result, null, flags.pretty ? 2 : 0) + '\n');
  } catch (e) {
    if (e && e[RESULT]) await print(JSON.stringify(e[RESULT], null, flags.pretty ? 2 : 0) + '\n');
    // 26 is NamespaceNotFound: there is no such collection.
    code = e.exitCode || (e.userError ? EXIT.USAGE : e.code === 26 ? EXIT.NOT_FOUND : EXIT.ERROR);
    // A connection string given to the wrong flag is hidden whole, even with a space or quote in it.
    const misplaced = Object.values(flags).find((v) => /^mongodb(\+srv)?:/i.test(v));
    const message = redact(redact(e && e.message ? e.message : String(e), misplaced), uri);
    const hint = code === EXIT.USAGE && COMMANDS[command] ? `oneleaf ${command} --help` : undefined;
    process.stderr.write(JSON.stringify(hint ? { error: message, help: hint } : { error: message }) + '\n');
  } finally {
    await db.closeAll();
  }
  process.exitCode = code;
}

module.exports = { run, resolveId, redact, showArg, boolValue, uriValue, wholeNumber, usageError, collectionExists, COMMANDS, EXIT };
