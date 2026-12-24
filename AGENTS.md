# OneLeaf for AI agents

OneLeaf is a small MongoDB admin tool. Besides the web UI (`oneleaf`), it has a
JSON-only CLI and an MCP server, so agents can explore and (when allowed) edit
a MongoDB database. npm package: `@raksbisht/oneleaf`, command: `oneleaf`.

OneLeaf is a development tool: use it with local and test databases, not production data.
It needs Node.js 20.19 or newer.

Run it with `npx @raksbisht/oneleaf ...`, or `npm install -g @raksbisht/oneleaf` for the `oneleaf` command.
From a checkout: `npm install`, then use
`node bin/oneleaf.js ...` or run `npm link` once to get `oneleaf` on your PATH.

## Connection

Set `ONELEAF_URI` (preferred) or pass `--uri`. The URI can hold a password:
never print it, echo it or write it into files or logs.

```sh
export ONELEAF_URI="mongodb://127.0.0.1:27017"
```

## CLI

Every command prints one JSON value on stdout (add `--pretty` to indent).
Errors print `{"error":"..."}` on stderr. `oneleaf <command> --help` shows usage.

```sh
oneleaf dbs                                       # [{name, sizeOnDisk, empty}]
oneleaf collections --db shop                     # [{name, type}]
oneleaf find  --db shop --coll orders --filter '{status:"paid"}' \
              --sort '{createdAt:-1}' --projection '{total:1}' --limit 20 --skip 0
                                                  # {total, skip, limit, documents, hasMore, nextSkip?}
oneleaf count --db shop --coll orders --filter '{total:{$gt:100}}'   # {count}
oneleaf stats --db shop --coll orders             # sizes, count, indexes (a view: count, view: true)
oneleaf get   --db shop --coll orders --id 650000000000000000000001
oneleaf aggregate --db shop --coll orders --limit 50 \
              --pipeline '[{$match:{status:"paid"}},{$group:{_id:"$city",n:{$sum:1}}}]'
                                                  # {documents, count, truncated, limit, ms}
oneleaf preview --db shop --coll orders --pipeline '[...]' --limit 5
                                                  # {stages: [{stage, definition, count, countMore?,
                                                  #  documents} or {stage, definition, error}], notRun?}
oneleaf schema --db shop --coll orders --sample 1000 [--filter '{...}']
                                                  # {sampled, fields: [{path, documents, percent, types,
                                                  #  numbers?, dates?, length?, distinct?, values?}]}
oneleaf explain --db shop --coll orders --filter '{email:"a@b.co"}' --sort '{createdAt:-1}'
oneleaf explain --db shop --coll orders --pipeline '[...]' [--raw]
                                                  # {summary:{usesIndex, indexes, collectionScan,
                                                  #  stages, nReturned, docsExamined, ...}, suggestion?}
oneleaf indexes --db shop --coll orders           # [{name, key, unique?, sparse?, expireAfterSeconds?}]
oneleaf export  --db shop --coll orders --format csv --filter '{...}' --out orders.csv
                                                  # {exported, file, format}
oneleaf log --limit 20                            # [{time, via, command, host, db, collection, ok, ...}], see Change log
```

`export` without `--out` prints the JSON array (Extended JSON) or CSV itself on
stdout, not a wrapper: it is the one command whose stdout isn't a single JSON
result. Add `--sort`, `--projection`, `--limit` as for `find` (default: all documents).
So that `import` restores the same types, a JSON export writes every 64-bit integer as
`{"$numberLong": "5"}` and every whole double as `{"$numberDouble": "1.0"}`; other numbers,
and all numbers in `find`, `get` and CSV exports, stay plain.
Exports of any size are written as they are read. If one fails, `--out` leaves an existing file
as it was, but stdout may already hold part of the output: check the exit code.
A CSV export fails if a document has both a field named `a.b` and a field `b` inside `a`, which would share a column.
A CSV export writes text as it is stored. Text that starts with `=`, `+`, `-` or `@` can run as a formula in Excel and other spreadsheets,
so don't open a CSV with data from people you don't trust there, or import its columns as text.

### Paging and large replies

`find` tells whether there is more: `hasMore: true` comes with `nextSkip`, the `--skip` for the next page.
Pages only fit together with a stable order, so sort by a unique field, or end the sort with `_id`, like
`{createdAt: -1, _id: 1}`. Without that, or when documents are added or removed in between, pages can overlap or miss some.

`--max-bytes <n>` (at least 2000) limits the size of the output of `find`, `get`, `aggregate`, `preview`, `schema` and dry runs.
The CLI has no limit unless you give one. The MCP server always has one: 1000000 bytes for the whole reply, in which
each document is sent twice (as text and as structured content), so about 400 KB of documents. That stays below the 1 MB at which
some clients refuse a result, but it is still a lot to read: ask for less with `max_bytes`, `limit` or a projection. Set another
default with `oneleaf mcp --max-bytes <n>`; a call can go above it with its own `max_bytes`.
The lists of databases, collections and indexes and `explain_query` with `raw: true` are never cut.

- Documents are left out whole, so the JSON is always complete. Then `truncated: true` and `reason` say so.
  `find` goes on at `nextSkip`, and `total` still counts every match.
- A document that is too large for any reply is listed in `tooLarge` as `{_id, skip, bytes, needsMaxBytes}`, and paging goes on after it.
  To read parts of it, use `find` with `{_id: ...}` as filter and a projection (`{"items": {"$slice": 10}}` for a long list).
  `get` gives an error for such a document.

### Index suggestions

`explain` adds `suggestion` when an index would clearly help: the query scans the collection, sorts in memory, or reads far more documents
than it returns. It has `keys` (fields compared for equality first, then the sort, then a range), `reason`, `command`
(for a POSIX shell), `mcp` (the tool and its arguments) and a `caveat`. For a pipeline it looks at the `$match` and `$sort` it starts with.
OneLeaf never creates the index itself: every index makes writes slower, so ask the user first.
No suggestion doesn't mean the query is fine. There is none below 500 documents read, for views, when an index with those keys exists,
when most documents match, or for conditions an index can't serve well or that OneLeaf can't judge (`$or`, `$where`, `$expr`, `$ne`, `$text`,
`$near`, `$elemMatch`, a pattern that doesn't start with `^` and text).

### Writes

Writes are refused unless you pass `--allow-writes` (on/off flags also take `=true` or `=false`; an unclear
value is a usage error, for `oneleaf mcp` too):

```sh
oneleaf insert --db shop --coll orders --doc '{total: 12.5}' --allow-writes      # {insertedId}
oneleaf update --db shop --coll orders --id <id> --doc '{...}' --allow-writes    # full replacement
oneleaf delete --db shop --coll orders --id <id> --allow-writes                  # {deleted}
echo '{"total": 3}' | oneleaf insert --db shop --coll orders --doc - --allow-writes
oneleaf update-many --db shop --coll orders --filter '{status:"open"}' --update '{$set:{status:"paid"}}' --allow-writes  # {matched, modified}
oneleaf delete-many --db shop --coll orders --filter '{status:"spam"}' --allow-writes   # {deleted}, permanent
oneleaf create-index --db shop --coll users --keys '{email:1}' --unique [--name n] [--sparse] [--ttl 3600] --allow-writes
oneleaf drop-index   --db shop --coll users --name email_1 --allow-writes
oneleaf create-collection --db shop --coll logs --allow-writes
oneleaf rename-collection --db shop --coll logs --to events --allow-writes
oneleaf import --db shop --coll orders --file orders.csv --allow-writes   # {inserted, failed, firstError?}
oneleaf drop-collection --db shop --coll events --allow-writes --yes      # permanent
oneleaf drop-database   --db scratch --allow-writes --yes                 # permanent
```

**Dry runs.** Add `--dry-run` to any of these to see what it would do. It never writes, and needs neither `--allow-writes` nor `--yes`.
Bad input, a missing `_id`, an empty filter and so on give the same errors and exit codes as the real command.

```sh
oneleaf update-many --db shop --coll orders --filter '{status:"open"}' --update '{$set:{status:"paid"}}' --dry-run
# {"dryRun":true,"matched":2,"examples":[{"before":{"_id":1,"status":"open"},"after":{"_id":1,"status":"paid"}}, ...],"notChecked":[...]}
```

- The output always has `dryRun: true`. Single documents and bulk changes: `matched`, `wouldInsert` or `wouldDelete`, and up to 3 `examples`.
  `update` adds `changes`: whether the document would be any different. Drops: `wouldDrop`, `documents` and `indexes` (or `collections`).
  `create-index`: `wouldCreate`, and with `--ttl` `wouldExpireNow`, the documents MongoDB would delete right away.
- `import`: `parsed`, `wouldInsert`, `wouldFail` and `firstError`, looking at `_id`s that are taken or repeated and at documents
  MongoDB can't store. If any would fail it exits 1, as the import would.
- `update-many`: MongoDB tries the update on every match without saving it, so one that would fail gives its error.
  An example has `after` only when that is certain: for `$set`, `$unset` and `$inc` outside arrays, and for update pipelines.
- `notChecked` lists what can still go wrong, such as unique indexes. Data can also change between a dry run and the real thing.
- `aggregate` has none: use `preview`, which stops before `$out` or `$merge`.

- `schema` looks at a random sample (1000 documents by default, at most 10000), so rare fields
  can be missed. Nested fields are `a.b`, array items `a[]`. `values` are the 5 most common ones;
  `distinctMore: true` means there are more different values than `distinct` says.
- `preview` runs the pipeline up to each stage in turn, so it is slower than `aggregate`. It never
  writes (it stops before `$out`/`$merge`) and stops at a stage that fails, then exits 1.
  Counts stop at 10000 (`countMore: true`).
- `aggregate` with `$out` or `$merge` writes data, so it also needs `--allow-writes`.
- `$changeStream` never ends, so `aggregate`, `preview` and `explain` refuse it.
- `update-many` and `delete-many` change every match and can't be undone: try them with `--dry-run` first. An empty filter, or one without a condition like `{$and: [{}]}`, is refused;
  `--all` (MCP: `all: true`) means every document, so only pass it when the user has asked for that. If `update-many` fails partway, earlier documents stay changed.
- `import` reads a JSON array, newline-delimited JSON or CSV (`--file -` for stdin);
  the format comes from `--format`, else the extension, else the content. The text must be
  UTF-8 (also for `--doc -`): anything else is refused before inserting. Documents
  that fail (e.g. duplicate `_id`) are skipped; then it still prints the result and exits 1.
  If the connection is lost it stops: the rest counts as failed and `firstError` says so.
  A CSV that would lose data is refused before anything is inserted: two columns with the same name,
  a value in a column without a name, or a row with values in both `b` and `b.c`.
- `drop-collection` and `drop-database` need `--yes` as well. Only pass it when
  the user has asked for that exact drop. `admin`, `local` and `config` are never dropped.

`update` replaces the whole document (fields you leave out are removed), so
`get` it first and send back the full edited document. The `_id` can't be changed.
On a sharded collection several documents can share an `_id`; `update` and `delete` then refuse and change nothing.

Exit codes: `0` ok, `1` runtime or MongoDB error, `2` usage error (missing or
unknown flag, bad JSON, writes without `--allow-writes`, drops without `--yes`, no URI),
`3` not found (an `_id`, index, collection or database that doesn't exist).

### Change log

Every write made with the CLI or the MCP server adds one JSON line to `~/.oneleaf/changes.log` (or in `ONELEAF_HOME`), readable only by you.
`oneleaf log` prints the latest ones, newest first, and needs no connection:

```json
{"time":"2026-01-31T10:00:00.000Z","via":"cli","command":"update-many","host":"127.0.0.1:27017","db":"shop","collection":"orders","filter":["status","total $gt"],"update":["$set status"],"ok":true,"matched":2,"modified":2}
```

- It holds names of databases, collections, indexes and fields, operators and counts. It never holds documents, values from filters or updates,
  the connection string or its user. `id` is only logged when it is an ObjectId, as any other `_id` can be personal data.
- A write that failed has `ok: false` and the type and code of the error, not its message. It may still have changed some documents.
  What OneLeaf refuses itself, and dry runs, aren't logged. `$out` and `$merge` are, with `to`, the collection they write to.
- Changes made in the web interface or with other tools aren't in it, and a write that is interrupted may be missing: it helps to look back, but it's no audit log.
- At 5 MB the file becomes `changes.log.1`, replacing the one before.
- If the log can't be written, the write itself still counts, with a warning on stderr: `{"warning":"..."}`.
- To turn it off, set `ONELEAF_NO_LOG=1`.

## Query syntax

Filters, sorts, projections and documents are JSON or MongoDB Extended JSON.
Shell-style shortcuts also work: unquoted keys, single quotes,
`ObjectId("...")`, `ISODate("...")`.

```text
{"status": "active", "age": {"$gte": 18}}
{status: 'active', _id: ObjectId("650000000000000000000001")}
{createdAt: {$gte: ISODate("2025-01-01")}}
```

Dates (`ISODate("...")` and `{"$date": "..."}`) are in ISO form, like `2025-01-31` or `2025-01-31T10:00:00+01:00`, and UTC
without a zone. A day that doesn't exist, like `2025-02-30`, is refused; in a CSV import such a cell stays text.
Fields next to an Extended JSON type, like `{"$date": "...", "note": "hi"}`, are refused too, as they would be lost.

Output documents are relaxed Extended JSON: `{"$oid": "..."}`, `{"$date": "..."}`.
Integers too large for a JSON number (beyond 2^53) come back as `{"$numberLong": "..."}`; send them back the same way.
`update` keeps each existing field's number type (double, 32- or 64-bit); to set one yourself, use `{"$numberDouble": "1.0"}`, `{"$numberLong": "5"}` or `{"$numberInt": "5"}`.
`--id` takes a 24-hex ObjectId (also tried as a plain string), `ObjectId("...")`,
a number, a string, or Extended JSON. Use `'"123"'` for a string that looks like a number.

## MCP server

`oneleaf mcp` speaks MCP over stdio. Read-only tools: `list_databases`,
`list_collections`, `find`, `count`, `collection_stats`, `get_document`,
`aggregate` (pipeline as an array or JSON string, `limit`), `preview_pipeline`
(what comes out of each stage; `limit` documents per stage), `analyze_schema`
(optional `filter` and `sample`), `explain_query`
(filter/sort/limit or pipeline; `raw: true` for the full plan; may add a `suggestion`), `list_indexes`,
`list_changes` (the change log, for this server only) and `preview_write`.

`preview_write` is a dry run of any write tool: `{"tool": "update_documents", "arguments": {"db": "shop", "collection": "orders", "filter": {...}, "update": {...}}}`.
It can only preview, also on a read-only server, where the write tools themselves aren't listed.

With `--allow-writes` it adds `insert_document`, `replace_document`,
`delete_document`, `update_documents`, `delete_documents` (every match of a
`filter`), `create_index`, `drop_index`, `create_collection`,
`drop_collection`, `rename_collection` and `import_documents` (`data` is the
file text: JSON array, NDJSON or CSV; optional `format`), and lets `aggregate`
run `$out`/`$merge`. Each write tool takes `dry_run: true`, which changes nothing; anything but `true` or `false` is refused. Unlike `--id`, an `id` keeps its JSON type: `"123"` is a string, `123` a number.
Dropping a database is CLI-only. Only add the flag when
the user wants the agent to change data.

Add it to your MCP client's `mcpServers` config:

```json
{
  "mcpServers": {
    "oneleaf": {
      "command": "npx",
      "args": ["-y", "@raksbisht/oneleaf", "mcp"],
      "env": { "ONELEAF_URI": "mongodb://127.0.0.1:27017" }
    }
  }
}
```

From a checkout, use `"command": "node", "args": ["/path/to/oneleaf/bin/oneleaf.js", "mcp"]`.

## Safety

- Read-only by default; writes need `--allow-writes` on both the CLI and MCP server.
- Never print or store the connection string. OneLeaf itself redacts it from errors.
- Before a change you aren't sure about, do a dry run: `--dry-run`, or `preview_write` / `dry_run: true` over MCP.
- Writes are noted in a change log on this computer, without values. See `oneleaf log`.
- `find` returns at most 500 documents per call; page with `nextSkip` and a stable sort, and prefer `count` for totals.
- Before adding an index for a slow query, run `explain` and check `collectionScan`/`docsExamined` and its `suggestion`.
