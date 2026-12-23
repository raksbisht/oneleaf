'use strict';
// Suggests an index for a query that reads far more documents than it needs, or sorts in memory.
// It says nothing when it can't be sure enough that the index would help.
const db = require('./db');
const { isPlainObject } = db;

const MIN_EXAMINED = 500; // fewer documents are read in no time
const MAX_KEYS = 5;
const MAX_IN = 200; // up to this many $in values, MongoDB can still merge the results in sort order
const SAMPLE = 1000;
const CAVEAT = 'Every index takes space and makes each insert, update and delete a little slower. Only create it if this query matters, and when the user wants it.';

// Which index would help: what the query compares for equality, what it sorts by, and one range.
// Null when there is no telling.
function wanted(filters, sort) {
  const equal = new Set(), oneOf = new Map(), range = new Set();
  // False when the filter needs a special kind of index.
  const read = (filter) => Object.entries(filter).every(([k, v]) => {
    if (k === '$text') return false;
    if (k === '$and' && Array.isArray(v)) return v.filter(isPlainObject).every(read);
    if (!canIndex(k)) return true; // $or, $expr, $where and so on: only the other conditions count
    if (!isPlainObject(v) || !Object.keys(v).some((o) => o.startsWith('$'))) {
      if (v && v._bsontype === 'BSONRegExp') { if (isPrefix(v)) range.add(k); } else if (!Array.isArray(v)) equal.add(k);
      return true;
    }
    if ('$near' in v || '$nearSphere' in v) return false;
    if ('$eq' in v) { if (!Array.isArray(v.$eq)) equal.add(k); }
    else if (Array.isArray(v.$in) && !v.$in.some((x) => Array.isArray(x) || (x && x._bsontype === 'BSONRegExp'))) {
      if (v.$in.length === 1) equal.add(k);
      else if (v.$in.length) oneOf.set(k, v.$in.length);
    } else if (['$gt', '$gte', '$lt', '$lte'].some((o) => o in v)) range.add(k);
    else if ('$regex' in v && isPrefix(v.$regex, v.$options)) range.add(k);
    return true;
  });
  if (!filters.every(read)) return null;
  const order = Object.entries(sort).map(([k, v]) => [k, Number(v)]);
  if (!order.every(([k, v]) => canIndex(k) && (v === 1 || v === -1))) return null;
  // One document at most, or almost all of them: _id has its index already.
  if (equal.has('_id')) return null;
  let scans = 1;
  for (const [k, n] of oneOf) {
    if (equal.has(k)) continue;
    if (scans * n <= MAX_IN && !order.some(([s]) => s === k)) { scans *= n; equal.add(k); } else range.add(k);
  }
  return { equal: [...equal], sort: order.filter(([k]) => !equal.has(k)), range: [...range].filter((k) => !equal.has(k)) };
}

// A field an index can be on. A number can mean a place in an array, and an object would list it first.
const canIndex = (field) => field.split('.').every((p) => p && !p.startsWith('$') && !/^\d+$/.test(p) && p !== '__proto__');

// Only a pattern for how a text starts can use an index well.
function isPrefix(re, options) {
  const pattern = typeof re === 'string' ? re : re && re.pattern;
  const flags = options ?? (re && re.options) ?? '';
  return typeof pattern === 'string' && /^\^[\w @:/-]+(?![\w @:/-]*[*?{])/.test(pattern) && !pattern.includes('|') && !/[^s]/.test(flags);
}

// The filters and the sort a pipeline starts with. simple: what comes out is what was found.
function leading(stages) {
  const filters = [];
  let i = 0;
  while (i < stages.length && isPlainObject(stages[i].$match)) filters.push(stages[i++].$match);
  const sort = i < stages.length && isPlainObject(stages[i].$sort) ? stages[i].$sort : {};
  return { filters, sort, simple: stages.every((s) => ['$match', '$sort', '$limit', '$skip', '$project', '$set', '$addFields', '$unset'].includes(Object.keys(s)[0])) };
}

// Whether an index starts with these fields: the equal ones in any order, then the sort in either direction, then the range.
function startsWith(index, { equal, sort, range }) {
  const keys = Object.entries(index.key);
  const first = keys.slice(0, equal.length).map(([k]) => k);
  if (keys.length < equal.length + sort.length + range.length || !equal.every((k) => first.includes(k))) return false;
  const next = keys.slice(equal.length, equal.length + sort.length);
  const [after] = keys.slice(equal.length + sort.length);
  return [1, -1].some((d) => next.every(([k, v], i) => k === sort[i][0] && Number(v) === d * sort[i][1])) && (!range.length || after[0] === range[0]);
}

// The arrays a field goes through in this document: "a.b" in {a: [{b: [1]}]} gives a and a.b.
function arraysOn(doc, field) {
  const found = [];
  const walk = (v, parts, at) => {
    if (Array.isArray(v)) { found.push(at); v.forEach((x) => { if (!Array.isArray(x)) walk(x, parts, at); }); return; }
    if (parts.length && isPlainObject(v) && Object.hasOwn(v, parts[0])) walk(v[parts[0]], parts.slice(1), at ? `${at}.${parts[0]}` : parts[0]);
  };
  walk(doc, field.split('.'), '');
  return found;
}

// opts: what was explained, as for db.explain. Returns null when there's nothing to suggest.
async function suggestIndex(client, dbName, coll, opts, summary) {
  try { return await suggest(client, dbName, coll, opts, summary); } catch (e) {
    // The explain itself worked. A user may not be allowed to look at the indexes, or a sample may take too long.
    if (e.name === 'MongoServerError' || e.name === 'MongoOperationTimeoutError') return null;
    throw e;
  }
}

async function suggest(client, dbName, coll, opts, { collectionScan, stages, docsExamined, nReturned }) {
  const { filters, sort, simple } = opts.pipeline !== undefined ? leading(db.parsePipeline(opts.pipeline))
    : { filters: [db.parseObject(opts.filter, 'filter')], sort: db.parseObject(opts.sort, 'sort'), simple: true };
  const sorts = Object.keys(sort).length > 0 && stages.includes('SORT');
  const wasteful = simple && docsExamined > 10 * nReturned;
  if (!(docsExamined >= MIN_EXAMINED) || !(collectionScan || sorts || wasteful)) return null;
  const want = wanted(filters, sort);
  if (!want) return null;

  const c = client.db(dbName).collection(coll);
  const [info] = await client.db(dbName).listCollections({ name: coll }).toArray();
  if (!info || info.type !== 'collection' || coll.startsWith('system.')) return null;

  // One index can't hold two different arrays, and can't sort by one that has other conditions.
  const fields = [...want.equal, ...want.sort.map(([k]) => k), ...want.range];
  if (!fields.length) return null;
  const arrays = new Map(fields.map((k) => [k, new Set()]));
  const project = Object.fromEntries(fields.filter((k) => !fields.some((o) => k.startsWith(`${o}.`))).map((k) => [k, 1]));
  for await (const doc of c.aggregate([{ $sample: { size: SAMPLE } }, { $project: project }], { maxTimeMS: 15000, allowDiskUse: true })) {
    for (const k of fields) for (const at of arraysOn(doc, k)) arrays.get(k).add(at);
  }
  if (want.sort.some(([k]) => arrays.get(k).size)) want.sort = [];
  let path = '';
  const fits = (k) => [...arrays.get(k)].sort((a, b) => a.length - b.length).every((at) => {
    if (at === path || path.startsWith(`${at}.`)) return true;
    if (path && !at.startsWith(`${path}.`)) return false;
    path = at;
    return true;
  });
  want.sort = want.sort.length <= MAX_KEYS ? want.sort : [];
  want.equal = want.equal.filter(fits).slice(0, want.sort.length ? Math.max(1, MAX_KEYS - want.sort.length) : MAX_KEYS);
  const inSort = (k) => want.sort.some(([s]) => s === k);
  want.range = want.range.filter((k) => !inSort(k) && fits(k)).slice(0, want.equal.length + want.sort.length < MAX_KEYS ? 1 : 0);

  const keys = Object.fromEntries([...want.equal.map((k) => [k, 1]), ...want.sort, ...want.range.map((k) => [k, 1])]);
  const names = Object.keys(keys);
  if (!names.length || names[0] === '_id') return null;
  if ((await db.listIndexes(client, dbName, coll)).some((i) => startsWith(i, want))) return null;
  const helpsSort = sorts && want.sort.length > 0;
  if (!helpsSort) {
    if (!want.equal.length && !want.range.length) return null;
    // Reading most of a collection through an index is slower than reading it all.
    const most = Math.floor(docsExamined * 0.3);
    const found = simple && !opts.limit ? nReturned : await c.countDocuments({ $and: filters }, { limit: most + 1, maxTimeMS: 15000 });
    if (found > most) return null;
  }

  const read = `MongoDB read ${docsExamined} documents${simple ? ` to return ${nReturned}` : ''}.`; // a $group returns something else
  const why = [
    collectionScan ? `No index was used, so ${read}` : wasteful ? `The index in use is not specific enough: ${read}` : '',
    helpsSort ? 'It also had to sort them in memory.' : '',
    `The keys are in the order that suits this query: ${[want.equal.length && 'fields compared for equality', want.sort.length && 'the sort', want.range.length && 'a range'].filter(Boolean).join(', then ')}.`,
  ];
  return {
    keys, reason: why.filter(Boolean).join(' '),
    command: ['oneleaf create-index', flag('db', dbName), flag('coll', coll), flag('keys', JSON.stringify(keys)), '--allow-writes'].join(' '),
    mcp: { tool: 'create_index', arguments: { db: dbName, collection: coll, keys } },
    caveat: CAVEAT,
  };
}

// For a POSIX shell. A value that starts with a dash would be taken for the next flag.
const quote = (s) => (/^[\w.,:/=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
const flag = (name, value) => (value.startsWith('-') ? quote(`--${name}=${value}`) : `--${name} ${quote(value)}`);

module.exports = { suggestIndex, wanted, isPrefix };
