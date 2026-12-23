'use strict';
// Minimal MCP server over stdio: newline-delimited JSON-RPC 2.0.
// Only protocol messages go to stdout; logs go to stderr.
const pkg = require('../package.json');
const db = require('./db');
const dry = require('./dryrun');
const changes = require('./changes');
const { suggestIndex } = require('./suggest');
const { budget, collect, cutFields, checkFits, jsonSize, MIN_BYTES } = require('./limit');
const { resolveId, redact, showArg, boolValue, uriValue, wholeNumber, usageError, collectionExists } = require('./cli');

const LATEST = '2025-06-18';
// Echo any of these if the client asks for it; otherwise answer with LATEST.
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// The largest reply, in bytes, so that a few huge documents can't flood a client.
const MAX_BYTES = 1000000;

const S = {
  maxBytes: { type: 'integer', minimum: MIN_BYTES, description: `Largest reply in bytes (default ${MAX_BYTES}, unless the server was started with another --max-bytes). What doesn't fit is left out whole; then truncated is true and reason says how to go on` },
  dryRun: { type: 'boolean', default: false, description: 'true: change nothing, only return what would happen (dryRun: true). Use it before a change you are not sure about' },
  db: { type: 'string', description: 'Database name' },
  collection: { type: 'string', description: 'Collection name' },
  query: (what, example) => ({
    type: ['object', 'string'],
    description: `${what} as an object or a JSON string (Extended JSON, ObjectId("...") and ISODate("...") allowed), e.g. ${example}`,
  }),
  id: {
    type: ['string', 'number', 'object'],
    description: 'The document _id: a 24-hex ObjectId string, a number, any other string ("123" is the string, 123 the number), or Extended JSON like {"$oid":"..."}',
  },
  document: { type: ['object', 'string'], description: 'The document as an object or a JSON string (Extended JSON allowed)' },
  pipeline: {
    type: ['array', 'string'], items: { type: 'object' },
    description: 'Aggregation pipeline: an array of stages, or the same as a JSON string, e.g. [{"$match":{"status":"paid"}},{"$group":{"_id":"$city","n":{"$sum":1}}}]',
  },
};

// MCP arguments are typed, so a string id stays a string ("123" is not 123). Only the
// text forms of an ObjectId or another Extended JSON type, like '{"$oid":"..."}', are read.
async function mcpId(client, dbName, coll, id) {
  if (typeof id !== 'string') return id;
  if (/^(ObjectId\(.*\)|[0-9a-fA-F]{24})$/.test(id)) return resolveId(client, dbName, coll, id);
  if (/^\s*\{/.test(id)) {
    try {
      const raw = db.parseJson(id);
      const value = db.EJSON.deserialize({ v: raw }).v;
      if (Object.getPrototypeOf(value) !== Object.prototype) return raw;
    } catch (_) { /* just a string */ }
  }
  return JSON.stringify(id); // db.js parses string ids as JSON
}

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const READ = { readOnlyHint: true, openWorldHint: false };

const READ_TOOLS = [
  {
    name: 'list_databases', title: 'List databases',
    description: 'List all databases on the MongoDB server with their size on disk.',
    inputSchema: obj({}), annotations: READ,
    run: async (c) => ({ databases: await db.listDatabases(c) }),
  },
  {
    name: 'list_collections', title: 'List collections',
    description: 'List the collections in a database.',
    inputSchema: obj({ db: S.db }, ['db']), annotations: READ,
    run: async (c, a) => ({ collections: await db.listCollections(c, a.db) }),
  },
  {
    name: 'find', title: 'Find documents',
    description: 'Query documents in a collection with an optional filter, sort, projection, limit and skip. Returns {total, skip, limit, documents, hasMore, nextSkip?}. For the next page, call it again with skip set to nextSkip and the same filter and sort. Sort by a unique field, or end the sort with _id: without that, pages can overlap or miss documents. Documents too large for a reply are listed in tooLarge with their _id: read parts of them with a projection.',
    inputSchema: obj({
      db: S.db, collection: S.collection,
      filter: S.query('MongoDB query filter', '{"status":"active","age":{"$gt":30}}'),
      sort: S.query('Sort spec', '{"createdAt":-1}'),
      projection: S.query('Fields to include or exclude', '{"name":1,"email":1}'),
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 20, description: 'Max documents to return (default 20, max 500)' },
      skip: { type: 'integer', minimum: 0, default: 0, description: 'Documents to skip: the nextSkip of the page before' },
      max_bytes: S.maxBytes,
    }, ['db', 'collection']),
    annotations: READ,
    run: (c, a, ctx) => db.find(c, a.db, a.collection, { ...a, budget: ctx.room }),
  },
  {
    name: 'count', title: 'Count documents',
    description: 'Count the documents in a collection, optionally matching a filter.',
    inputSchema: obj({ db: S.db, collection: S.collection, filter: S.query('MongoDB query filter', '{"status":"active"}') }, ['db', 'collection']),
    annotations: READ,
    run: async (c, a) => ({ count: await db.count(c, a.db, a.collection, a.filter) }),
  },
  {
    name: 'collection_stats', title: 'Collection stats',
    description: 'Get a collection\'s document count, data and storage size, and its indexes.',
    inputSchema: obj({ db: S.db, collection: S.collection }, ['db', 'collection']), annotations: READ,
    run: (c, a) => db.stats(c, a.db, a.collection),
  },
  {
    name: 'get_document', title: 'Get a document',
    description: 'Fetch one document by its _id. One that is larger than max_bytes gives an error: then use find with a projection.',
    inputSchema: obj({ db: S.db, collection: S.collection, id: S.id, max_bytes: S.maxBytes }, ['db', 'collection', 'id']), annotations: READ,
    run: async (c, a, ctx) => {
      const document = await db.getDocument(c, a.db, a.collection, await mcpId(c, a.db, a.collection, a.id));
      if (!document) throw toolError('No document with that _id.');
      return { document: checkFits(document, ctx.room) };
    },
  },
  {
    name: 'aggregate', title: 'Run an aggregation',
    description: 'Run an aggregation pipeline on a collection. Returns {documents, count, truncated, limit, ms}. It has no dry_run: use preview_pipeline, which never writes. Pipelines with $out or $merge write data and are refused unless the server was started with --allow-writes.',
    inputSchema: obj({
      db: S.db, collection: S.collection, pipeline: S.pipeline,
      limit: { type: 'integer', minimum: 1, maximum: 1000, default: 50, description: 'Max result documents (default 50, max 1000)' },
      max_bytes: S.maxBytes,
    }, ['db', 'collection', 'pipeline']),
    annotations: READ,
    // With --allow-writes a $out stage can replace a whole collection, so say so.
    writeAnnotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: (c, a, ctx) => {
      if (!ctx.allowWrites && db.pipelineWrites(db.parsePipeline(a.pipeline))) {
        throw toolError('This pipeline writes data ($out or $merge). OneLeaf\'s MCP server only runs it when started with --allow-writes.');
      }
      return db.aggregate(c, a.db, a.collection, a.pipeline, { limit: a.limit, allowWrites: ctx.allowWrites, budget: ctx.room });
    },
  },
  {
    name: 'preview_pipeline', title: 'Preview a pipeline stage by stage',
    description: 'Show what comes out of each stage of an aggregation pipeline, to find the stage that goes wrong. Never writes: it stops before $out or $merge, and at a stage that fails (that stage has an error). Returns {stages: [{stage, definition, count, countMore?, documents}], notRun?}. Counts stop at 10000.',
    inputSchema: obj({
      db: S.db, collection: S.collection, pipeline: S.pipeline,
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: 'Documents to show for each stage (default 5, max 20)' },
      max_bytes: S.maxBytes,
    }, ['db', 'collection', 'pipeline']),
    annotations: READ,
    run: (c, a, ctx) => db.previewPipeline(c, a.db, a.collection, a.pipeline, { limit: a.limit, budget: ctx.room }),
  },
  {
    name: 'analyze_schema', title: 'Analyze the schema',
    description: 'Describe the fields of a collection from a random sample of documents: BSON types, the percentage of documents that have each field, number and date ranges, and the most common values. Nested fields are "a.b" and array items "a[]". Returns {sampled, fields, truncated?}. Useful before writing a query.',
    inputSchema: obj({
      db: S.db, collection: S.collection,
      filter: S.query('Only look at documents that match this filter', '{"status":"active"}'),
      sample: { type: 'integer', minimum: 1, maximum: 10000, default: 1000, description: 'Documents to look at (default 1000, max 10000)' },
      max_bytes: S.maxBytes,
    }, ['db', 'collection']),
    annotations: READ,
    run: (c, a, ctx) => db.analyzeSchema(c, a.db, a.collection, { filter: a.filter, sample: a.sample, budget: ctx.room }),
  },
  {
    name: 'explain_query', title: 'Explain a query',
    description: 'Show how MongoDB runs a find (filter, sort, limit) or an aggregation pipeline: whether it uses an index, which one, whether it scans the whole collection, and how many documents and keys it examined. Returns {summary, suggestion?}; set raw to also get the full plan. suggestion is an index that would clearly help, with the arguments for create_index. It is never created for you.',
    inputSchema: obj({
      db: S.db, collection: S.collection,
      filter: S.query('MongoDB query filter', '{"email":"ada@example.com"}'),
      sort: S.query('Sort spec', '{"createdAt":-1}'),
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Limit for the find' },
      pipeline: { ...S.pipeline, description: 'Explain this pipeline instead of a find (don\'t combine with filter, sort or limit)' },
      raw: { type: 'boolean', default: false, description: 'Also return the full explain output (large)' },
    }, ['db', 'collection']),
    annotations: READ,
    run: async (c, a) => {
      if (a.pipeline !== undefined && (a.filter !== undefined || a.sort !== undefined || a.limit !== undefined)) {
        throw toolError('Give either pipeline or filter/sort/limit, not both.');
      }
      const opts = a.pipeline !== undefined ? { pipeline: a.pipeline } : a;
      const { summary, raw } = await db.explain(c, a.db, a.collection, opts);
      const suggestion = await suggestIndex(c, a.db, a.collection, opts, summary);
      return { summary, ...(suggestion ? { suggestion } : {}), ...(a.raw ? { raw } : {}) };
    },
  },
  {
    name: 'list_indexes', title: 'List indexes',
    description: 'List a collection\'s indexes with their keys and options (unique, sparse, expireAfterSeconds, partialFilterExpression, hidden).',
    inputSchema: obj({ db: S.db, collection: S.collection }, ['db', 'collection']), annotations: READ,
    run: async (c, a) => ({ indexes: await db.listIndexes(c, a.db, a.collection) }),
  },
  {
    // One tool that can only preview. The write tools themselves stay out of a read-only server.
    name: 'preview_write', title: 'Preview a write (dry run)',
    description: 'Show what a write would do, without doing it. This tool never changes anything, with or without --allow-writes. '
      + 'tool is the name of a write tool and arguments are its arguments: db and collection, plus for insert_document: document; replace_document: id, document; delete_document: id; '
      + 'update_documents: filter, update, all?; delete_documents: filter, all?; create_index: keys, name?, unique?, sparse?, expireAfterSeconds?; drop_index: name; '
      + 'create_collection and drop_collection: nothing more; rename_collection: to; import_documents: data, format?. '
      + 'Returns {dryRun: true, ...} with counts, up to 3 examples, and notChecked: what could still make the real write fail.',
    inputSchema: obj({
      tool: { type: 'string', description: 'The write tool to preview, like update_documents' },
      arguments: { type: 'object', description: 'The arguments for that tool, like {"db":"shop","collection":"orders","filter":{"status":"open"},"update":{"$set":{"status":"paid"}}}' },
      max_bytes: S.maxBytes,
    }, ['tool', 'arguments']),
    annotations: READ,
    run: (c, a, ctx) => {
      const tool = WRITE_TOOLS.find((t) => t.name === a.tool);
      if (a.tool === 'aggregate') throw toolError(NO_DRY_AGGREGATE);
      if (!tool) throw toolError(`preview_write can't preview "${a.tool}". It takes one of: ${WRITE_TOOLS.map((t) => t.name).join(', ')}.`);
      const args = a.arguments;
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw toolError('"arguments" must be an object with the arguments of that tool.');
      if (args.dry_run === false) throw toolError('preview_write never writes, so dry_run can\'t be false.');
      checkArgs(tool, args);
      return tool.run(c, args, { ...ctx, write: dry });
    },
  },
  {
    name: 'list_changes', title: 'List recent changes',
    description: 'List the latest writes that were made to this server with OneLeaf\'s CLI and MCP server from this computer, newest first: when, which command, database and collection, how many documents, and whether it worked. Holds field names but never values or documents. Changes made in other ways are not in it.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 200, default: 20, description: 'Max changes to return (default 20, max 200)' } }),
    annotations: READ,
    run: async (c, a, { room }) => {
      const host = changes.hostOf(c); // not what was done on other servers
      const found = await collect(changes.latest(Math.min(Number(a.limit) || 20, 200), (e) => e.host === host), { room, idOf: () => undefined });
      return { changes: found.items, ...cutFields(found, room) };
    },
  },
];

const NO_DRY_AGGREGATE = 'aggregate has no dry_run, so nothing was run. Use preview_pipeline with the same pipeline: it never writes, and stops before $out or $merge.';

const ALL_DOCS = { type: 'boolean', default: false, description: 'Must be true when the filter is empty ({}), to change every document. Only when the user asked for exactly that' };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

async function mustExist(c, dbName, coll) {
  if (!(await collectionExists(c, dbName, coll))) throw toolError(`No collection "${coll}" in database "${dbName}".`);
}

const WRITE_TOOLS = [
  {
    name: 'insert_document', title: 'Insert a document',
    description: 'Insert one new document into a collection. Returns its insertedId.',
    inputSchema: obj({ db: S.db, collection: S.collection, document: S.document }, ['db', 'collection', 'document']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (c, a, ctx) => ctx.write.insertDocument(c, a.db, a.collection, a.document),
  },
  {
    name: 'replace_document', title: 'Replace a document',
    description: 'Replace a whole document by _id with a new one (fields not in the new document are removed).',
    inputSchema: obj({ db: S.db, collection: S.collection, id: S.id, document: S.document }, ['db', 'collection', 'id', 'document']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (c, a, ctx) => {
      ctx.note.id = await mcpId(c, a.db, a.collection, a.id);
      return ctx.write.replaceDocument(c, a.db, a.collection, ctx.note.id, a.document, { budget: ctx.room });
    },
  },
  {
    name: 'delete_document', title: 'Delete a document',
    description: 'Permanently delete one document by _id.',
    inputSchema: obj({ db: S.db, collection: S.collection, id: S.id }, ['db', 'collection', 'id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (c, a, ctx) => {
      ctx.note.id = await mcpId(c, a.db, a.collection, a.id);
      const res = await ctx.write.deleteDocument(c, a.db, a.collection, ctx.note.id, { budget: ctx.room });
      if (!(res.deleted ?? res.wouldDelete)) throw toolError('No document with that _id.');
      return res;
    },
  },
  {
    name: 'update_documents', title: 'Update many documents',
    description: 'Change every document that matches a filter, with update operators. Returns {matched, modified}. Run it with dry_run: true first. There is no undo.',
    inputSchema: obj({
      db: S.db, collection: S.collection,
      filter: S.query('Which documents to change', '{"status":"open"}'),
      update: { type: ['object', 'array', 'string'], items: { type: 'object' }, description: 'Update operators, e.g. {"$set":{"status":"paid"}}, or an update pipeline. An object, an array or a JSON string' },
      all: ALL_DOCS,
    }, ['db', 'collection', 'filter', 'update']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: (c, a, ctx) => ctx.write.updateMany(c, a.db, a.collection, a.filter, a.update, { all: a.all, budget: ctx.room }),
  },
  {
    name: 'delete_documents', title: 'Delete many documents',
    description: 'Permanently delete every document that matches a filter. Returns {deleted}. Run it with dry_run: true first. There is no undo.',
    inputSchema: obj({
      db: S.db, collection: S.collection, filter: S.query('Which documents to delete', '{"status":"spam"}'), all: ALL_DOCS,
    }, ['db', 'collection', 'filter']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (c, a, ctx) => ctx.write.deleteMany(c, a.db, a.collection, a.filter, { all: a.all, budget: ctx.room }),
  },
  {
    name: 'create_index', title: 'Create an index',
    description: 'Create an index on a collection. Returns its {name}.',
    inputSchema: obj({
      db: S.db, collection: S.collection,
      keys: S.query('Index keys', '{"email":1}, {"a":1,"b":-1} or {"title":"text"}'),
      name: { type: 'string', description: 'Index name (default: MongoDB picks one, like email_1)' },
      unique: { type: 'boolean', default: false, description: 'Reject documents with a duplicate key' },
      sparse: { type: 'boolean', default: false, description: 'Only index documents that have the field' },
      expireAfterSeconds: { type: 'integer', minimum: 0, description: 'TTL index: MongoDB deletes documents this many seconds after the indexed date' },
    }, ['db', 'collection', 'keys']),
    annotations: { ...WRITE, idempotentHint: true },
    run: (c, a, ctx) => ctx.write.createIndex(c, a.db, a.collection, a.keys, a),
  },
  {
    name: 'drop_index', title: 'Drop an index',
    description: 'Drop one index by name (see list_indexes). The _id index can\'t be dropped.',
    inputSchema: obj({ db: S.db, collection: S.collection, name: { type: 'string', description: 'Index name' } }, ['db', 'collection', 'name']),
    annotations: DESTRUCTIVE,
    run: async (c, a, ctx) => {
      await mustExist(c, a.db, a.collection);
      try {
        return await ctx.write.dropIndex(c, a.db, a.collection, a.name);
      } catch (e) {
        if (e.codeName === 'IndexNotFound' || e.code === 27) throw toolError(`No index named "${a.name}" on ${a.collection}.`);
        throw e;
      }
    },
  },
  {
    name: 'create_collection', title: 'Create a collection',
    description: 'Create an empty collection (the database is created with it if needed).',
    inputSchema: obj({ db: S.db, collection: S.collection }, ['db', 'collection']),
    annotations: WRITE,
    run: (c, a, ctx) => ctx.write.createCollection(c, a.db, a.collection),
  },
  {
    name: 'drop_collection', title: 'Drop a collection',
    description: 'Permanently delete a collection with all its documents and indexes. This can\'t be undone.',
    inputSchema: obj({ db: S.db, collection: S.collection }, ['db', 'collection']),
    annotations: DESTRUCTIVE,
    run: async (c, a, ctx) => {
      await mustExist(c, a.db, a.collection);
      return ctx.write.dropCollection(c, a.db, a.collection);
    },
  },
  {
    name: 'rename_collection', title: 'Rename a collection',
    description: 'Rename a collection within its database. Fails if a collection with the new name exists.',
    inputSchema: obj({ db: S.db, collection: S.collection, to: { type: 'string', description: 'New collection name' } }, ['db', 'collection', 'to']),
    annotations: { ...DESTRUCTIVE, idempotentHint: false },
    run: async (c, a, ctx) => {
      await mustExist(c, a.db, a.collection);
      try {
        return await ctx.write.renameCollection(c, a.db, a.collection, a.to);
      } catch (e) {
        if (e.codeName === 'NamespaceExists' || e.code === 48) throw toolError(`A collection named "${a.to}" already exists in "${a.db}".`);
        throw e;
      }
    },
  },
  {
    name: 'import_documents', title: 'Import documents',
    description: 'Insert many documents from text: a JSON array, newline-delimited JSON (one document per line) or CSV with a header row. Extended JSON is allowed. Returns {inserted, failed, firstError?}; documents that fail (e.g. duplicate _id) are skipped, the rest are inserted.',
    inputSchema: obj({
      db: S.db, collection: S.collection,
      data: { type: 'string', description: 'The file contents: a JSON array, NDJSON or CSV' },
      format: { type: 'string', enum: ['json', 'csv'], description: 'Format of data (default: detected from the content)' },
    }, ['db', 'collection', 'data']),
    annotations: WRITE,
    run: (c, a, ctx) => ctx.write.importDocs(c, a.db, a.collection, a.data, a.format, { budget: ctx.room }),
  },
];
for (const t of WRITE_TOOLS) t.inputSchema.properties.dry_run = S.dryRun;

function toolError(message) {
  const e = new Error(message);
  e.userError = true;
  return e;
}

function parseArgs(args) {
  const out = { allowWrites: false, uri: '', maxBytes: MAX_BYTES };
  const bytes = (v) => {
    const n = wholeNumber(v);
    if (!(n >= MIN_BYTES)) throw usageError(`--max-bytes must be a whole number, at least ${MIN_BYTES}.`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--allow-writes') {
      // "--allow-writes false" must not turn writes on.
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) throw usageError('--allow-writes takes no separate value: give it alone, or as --allow-writes=false.');
      out.allowWrites = true;
    } else if (a.startsWith('--allow-writes=')) out.allowWrites = boolValue('allow-writes', a.slice(15));
    else if (a === '--uri') {
      if (args[i + 1] === undefined || args[i + 1].startsWith('--')) throw usageError('--uri needs a value.');
      out.uri = uriValue(args[++i]);
    } else if (a.startsWith('--uri=')) out.uri = uriValue(a.slice(6));
    else if (a === '--max-bytes') out.maxBytes = bytes(args[++i] || '');
    else if (a.startsWith('--max-bytes=')) out.maxBytes = bytes(a.slice(12));
    else if (a === '-h' || a === '--help') out.help = true;
    else {
      const shown = showArg(a);
      const hint = shown === '<redacted>' ? ' (for a connection string, set ONELEAF_URI or pass --uri)' : '';
      process.stderr.write(`oneleaf mcp: ignoring unknown option ${shown}${hint}\n`);
    }
  }
  return out;
}

const HELP = `oneleaf mcp: run OneLeaf as an MCP server over stdio.

Usage
  oneleaf mcp [--uri <mongodb://...>] [--allow-writes] [--max-bytes <n>]

  --uri <uri>      MongoDB connection string (or set ONELEAF_URI)
  --allow-writes   Also expose the write tools, and let aggregate run $out/$merge
  --max-bytes <n>  Largest reply in bytes (default ${MAX_BYTES}); a call can ask for another with max_bytes

Read tools: list_databases, list_collections, find, count, collection_stats, get_document,
  aggregate, preview_pipeline, analyze_schema, explain_query, list_indexes,
  preview_write (a dry run of any write tool, never changes anything), list_changes.
Write tools: insert_document, replace_document, delete_document, update_documents, delete_documents,
  create_index, drop_index, create_collection, drop_collection, rename_collection, import_documents.
Each of them takes dry_run: true to only show what would happen.
Writes are logged in changes.log in the OneLeaf folder, without any values. ONELEAF_NO_LOG=1 turns that off.
Dropping a whole database is not offered over MCP (use the CLI's drop-database).
Example client command: npx -y @raksbisht/oneleaf mcp (with ONELEAF_URI set in its environment)
`;

function checkArgs(tool, a) {
  const props = tool.inputSchema.properties;
  for (const r of tool.inputSchema.required) {
    if (a[r] === undefined || a[r] === null || a[r] === '') throw toolError(`Missing required argument "${r}".`);
  }
  if (a.dry_run !== undefined && !Object.hasOwn(props, 'dry_run')) throw toolError(tool.name === 'aggregate' ? NO_DRY_AGGREGATE : `${tool.name} has no dry_run: it changes nothing.`);
  for (const k of Object.keys(a)) if (!Object.hasOwn(props, k)) throw toolError(`Unknown argument "${k}". Allowed: ${Object.keys(props).join(', ') || 'none'}.`);
  for (const [k, v] of Object.entries(a)) {
    if (v === null) delete a[k]; // some clients send null for what they leave out
    if (v === undefined || v === null) continue;
    const p = props[k];
    // Integers may arrive as numeric strings; accept those.
    if (p.type === 'integer' && !(typeof v === 'string' ? wholeNumber(v) !== undefined : Number.isInteger(v) && v >= 0)) throw toolError(`"${k}" must be a whole number.`);
    if (k === 'max_bytes' && Number(v) < MIN_BYTES) throw toolError(`"max_bytes" must be at least ${MIN_BYTES}.`);
    if (p.type === 'string' && typeof v !== 'string') throw toolError(`"${k}" must be a string.`);
    if (p.type === 'boolean' && typeof v !== 'boolean') throw toolError(`"${k}" must be true or false.`);
    if (p.enum && !p.enum.includes(v)) throw toolError(`"${k}" must be one of: ${p.enum.join(', ')}.`);
  }
}

function start(args = []) {
  const opts = parseArgs(args);
  if (opts.help) { process.stdout.write(HELP); return; }
  const uri = opts.uri || process.env.ONELEAF_URI || '';
  const reads = READ_TOOLS.map(({ writeAnnotations, ...t }) => (opts.allowWrites && writeAnnotations ? { ...t, annotations: writeAnnotations } : t));
  const tools = opts.allowWrites ? [...reads, ...WRITE_TOOLS] : reads;
  const byName = new Map(tools.map((t) => [t.name, t]));
  const writeNames = new Set(WRITE_TOOLS.map((t) => t.name));
  let protocolVersion = LATEST;

  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const log = (m) => process.stderr.write(`[oneleaf mcp] ${m}\n`);
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  function toolResult(data, isError) {
    const text = isError ? data : JSON.stringify(data);
    const res = { content: [{ type: 'text', text }] };
    if (isError) res.isError = true;
    else if (protocolVersion >= '2025-06-18') res.structuredContent = data; // older clients ignore it anyway
    return res;
  }

  // The bytes a value takes in a reply: as text inside a JSON string, and once more as structured content.
  const replySize = (v) => {
    const text = JSON.stringify(v);
    return jsonSize(text) + (protocolVersion >= '2025-06-18' ? Buffer.byteLength(text) : 0);
  };

  async function callTool(params) {
    const name = params && params.name;
    const a = (params && params.arguments) || {};
    const tool = byName.get(name);
    if (!tool) {
      if (writeNames.has(name)) {
        return toolResult(`"${name}" is disabled: OneLeaf's MCP server is read-only unless started with --allow-writes. To see what it would do, use preview_write.`, true);
      }
      return null;
    }
    if (!uri) {
      return toolResult('No MongoDB connection string. Set the ONELEAF_URI environment variable (or pass --uri) in the MCP server config, then restart it.', true);
    }
    try {
      if (typeof a !== 'object' || Array.isArray(a)) throw toolError('Arguments must be an object.');
      checkArgs(tool, a);
      const client = await db.connect(uri);
      // Only exactly true is a dry run. Anything else but true and false was refused above.
      const ctx = { allowWrites: opts.allowWrites, write: a.dry_run === true ? dry : db, note: {}, room: budget(Number(a.max_bytes) || opts.maxBytes, replySize) };
      const run = () => tool.run(client, a, ctx);
      const writes = opts.allowWrites && (writeNames.has(name) ? a.dry_run !== true : name === 'aggregate' && db.pipelineWrites(db.parsePipeline(a.pipeline)));
      return toolResult(await (writes ? changes.track({
        via: 'mcp', command: name, client, note: ctx.note, warn: log,
        args: { database: a.db, collection: a.collection, filter: a.filter, all: a.all, update: a.update, keys: a.keys, index: a.name, to: a.to, pipeline: a.pipeline },
      }, run) : run()), false);
    } catch (e) {
      return toolResult(redact(e && e.message ? e.message : String(e), uri), true);
    }
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      // A response from the client (we never send requests) or garbage.
      if (msg && (msg.result !== undefined || msg.error !== undefined)) return null;
      return fail(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request');
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined; // never answered, whatever the method
    if (isNotification && method !== 'tools/call') return null;
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        protocolVersion = SUPPORTED.includes(asked) ? asked : LATEST;
        return ok(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'oneleaf', title: 'OneLeaf', version: pkg.version },
          instructions: `OneLeaf lets you explore a MongoDB server (${opts.allowWrites ? 'writes enabled: the document, index, collection and import tools change data, and drop_collection, drop_index and replace/delete are permanent' : 'read-only; preview_write shows what a write would do'}). Start with list_databases, then list_collections, then find or count. Use analyze_schema to see which fields a collection has. Use aggregate for grouping and joins, and explain_query with list_indexes to check whether a query uses an index. Queries are MongoDB filters as JSON or Extended JSON.`,
        });
      }
      case 'ping': return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: tools.map(({ run, ...t }) => t) });
      case 'tools/call': {
        const res = await callTool(params);
        if (isNotification) return null;
        return res ? ok(id, res) : fail(id, -32602, `Unknown tool "${params && params.name}".`);
      }
      default:
        return fail(id, -32601, `Method not found: ${method}`);
    }
  }

  async function onLine(line) {
    line = line.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
      // Tool arguments keep large integers exact; the rest of the message stays plain JSON.
      const exact = db.parseJson(line);
      [].concat(msg).forEach((m, i) => { if (m && m.params && m.params.arguments) m.params.arguments = [].concat(exact)[i].params.arguments; });
    } catch (_) { return send(fail(null, -32700, 'Parse error')); }
    try {
      if (Array.isArray(msg) && msg.length) {
        const out = (await Promise.all(msg.map(handle))).filter(Boolean);
        if (out.length) send(out);
      } else {
        const out = await handle(msg);
        if (out) send(out);
      }
    } catch (e) {
      log(`internal error: ${redact(e.message, uri)}`);
      if (msg && msg.id !== undefined) send(fail(msg.id, -32603, 'Internal error'));
    }
  }

  const pending = new Set();
  const receive = (line) => {
    const p = onLine(line).finally(() => pending.delete(p));
    pending.add(p);
  };
  // Not readline: it also ends lines at U+2028 and U+2029, which JSON strings may contain.
  let rest = '';
  process.stdin.setEncoding('utf8'); // decodes with a StringDecoder, so characters split between chunks stay whole
  process.stdin.on('data', (chunk) => {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    lines.forEach(receive);
  });
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    process.stdin.pause();
    await Promise.allSettled([...pending]);
    await new Promise((resolve) => { process.stdout.write('', resolve); }); // once all replies are written, or can't be
    await db.closeAll();
    process.exit(0);
  };
  process.stdin.on('end', () => { receive(rest); close(); });
  process.stdin.on('error', close);
  process.stdout.on('error', close); // nobody reads the replies any more
  log(`ready (${opts.allowWrites ? 'writes enabled' : 'read-only'}${uri ? '' : ', no ONELEAF_URI set'})`);
}

module.exports = { start };
