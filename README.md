<p align="center">
  <img src="assets/logo.svg" alt="OneLeaf" width="380">
</p>

<p align="center">
  <b>A lightweight MongoDB admin that runs in your browser.</b><br>
  One command, one small package, one dependency. Built for people and for AI agents.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-0E7C66"></a>
  <img alt="Node.js 20.19 or newer" src="https://img.shields.io/badge/node-%E2%89%A520.19-0E7C66">
  <img alt="Tested on MongoDB 7 and 8" src="https://img.shields.io/badge/tested%20on-MongoDB%207%20%7C%208-0E7C66">
  <img alt="One runtime dependency" src="https://img.shields.io/badge/dependencies-1-0E7C66">
</p>

<p align="center">
  <img alt="OneLeaf demo: connecting to MongoDB, filtering orders, editing a document and building an aggregation pipeline" src="assets/demo.gif" width="900">
</p>

OneLeaf is what Adminer and phpMyAdmin are for SQL, made for MongoDB. Start it, paste a connection string, and you're browsing, querying and editing your data in a calm, fast interface. There's no account, no desktop app and no build step. It runs on your computer and talks only to your database.

> [!NOTE]
> **OneLeaf is a development tool.** It's built for local and test databases on your own computer. Please don't point it at production data or expose it on a network.

## Quick start

```bash
npx @raksbisht/oneleaf
```

That starts OneLeaf on `http://127.0.0.1:7171/` and opens it in your browser. Paste a connection string like `mongodb://localhost:27017` and press Connect.

<p align="center">
  <img alt="The OneLeaf connect screen with a connection string field and two saved connections" src="assets/screenshots/connect-light.png" width="760">
  <br><sub>Paste a connection string or pick a saved one. Saved connections never store passwords.</sub>
</p>

Prefer a permanent command?

```bash
npm install -g @raksbisht/oneleaf
oneleaf
```

Or run it from a clone:

```bash
git clone https://github.com/raksbisht/oneleaf && cd oneleaf
npm install
node bin/oneleaf.js          # or run `npm link` once, then `oneleaf`
```

Useful options:

```bash
oneleaf --port 8080          # pick a port (by default 7171, or the next free one)
oneleaf --no-open            # don't open the browser, just print the address
oneleaf --host 0.0.0.0       # let other computers connect (read the FAQ below first)
oneleaf --help               # every option and command
```

## What it does

**Connect**
- Paste a connection string, or save connections by name and pick one next time; passwords are never saved

**Browse and edit**
- Databases and collections in a sidebar with a quick filter
- Documents as a dense table or as syntax-highlighted JSON, 20 to 200 per page
- Choose which fields to show, nested ones too; each collection remembers its own
- Insert, edit, duplicate and delete documents; copy a document or its `_id`
- Update or delete every document that matches a filter, after seeing how many there are. This can't be undone, and with no filter you have to type the collection's name first

**Query and aggregate**
- Filter and sort with JSON or shell-style shortcuts: `{ status: "active", _id: ObjectId("…") }`, with field names suggested as you type
- Build aggregation pipelines from stage cards: pick an operator, see what comes out of each stage right beside it, and switch stages off or drag them around
- Field names and operators are suggested as you type; prefer plain text? Switch to it at any time
- See results as a table or JSON
- See a collection's schema: its fields, their types, how often each appears, and common values
- Recent queries and pipelines for each collection, one click to run again

**Indexes and performance**
- List, create (unique, sparse, TTL) and drop indexes
- Explain any query or pipeline: which index it uses, documents and keys examined, time taken
- Collection stats: document count, data size, storage and index size

**Import and export**
- Export a whole collection, or just what matches your filter, as JSON or CSV
  (CSV text that starts with `=`, `+`, `-` or `@` can run as a formula in Excel, so take care with data you don't trust)
- Import JSON (an array or one document per line) or CSV

**Collections and databases**
- Create, rename and drop collections; create and drop databases

**Comfort**
- Light and dark themes that follow your system until you pick one
- Keyboard: `/` jumps to the filter, `Enter` runs it, `⌘/Ctrl+Enter` runs a pipeline, `⌘/Ctrl+S` saves, `Esc` closes

## Screenshots

<table>
  <tr>
    <td width="50%"><img alt="Aggregation pipeline built from stage cards, each with a preview beside it" src="assets/screenshots/aggregate-light.png"><br><sub>Aggregation pipelines</sub></td>
    <td width="50%"><img alt="Editing a document in the dark theme" src="assets/screenshots/editor-dark.png"><br><sub>Document editor</sub></td>
  </tr>
  <tr>
    <td><img alt="Schema tab with each field's types, how often it appears and common values" src="assets/screenshots/schema-light.png"><br><sub>Schema analysis</sub></td>
    <td><img alt="Choosing JSON or CSV to export matching documents" src="assets/screenshots/export-dark.png"><br><sub>Export</sub></td>
  </tr>
  <tr>
    <td><img alt="Explain showing the email index is used" src="assets/screenshots/explain-dark.png"><br><sub>Explain a query</sub></td>
    <td><img alt="Index list and new index form" src="assets/screenshots/indexes-light.png"><br><sub>Index management</sub></td>
  </tr>
  <tr>
    <td><img alt="Recent queries menu" src="assets/screenshots/history-light.png"><br><sub>Query history</sub></td>
    <td><img alt="Typed-name confirmation before dropping a collection" src="assets/screenshots/drop-confirm-dark.png"><br><sub>Safe drops</sub></td>
  </tr>
</table>

## For AI agents

OneLeaf gives agents two ways in, both read-only unless you say otherwise. The full guide is in [AGENTS.md](AGENTS.md).

**A JSON command line.** Every command prints JSON and uses clear exit codes (`0` ok, `1` error, `2` usage, `3` not found).

```bash
export ONELEAF_URI="mongodb://127.0.0.1:27017"

oneleaf dbs
oneleaf collections --db shop
oneleaf find --db shop --coll orders --filter '{status:"paid"}' --sort '{total:-1}' --limit 5
oneleaf aggregate --db shop --coll orders --pipeline '[{$group:{_id:"$status",n:{$sum:1}}}]'
oneleaf preview --db shop --coll orders --pipeline '[{$match:{status:"paid"}},{$count:"n"}]'
oneleaf schema --db shop --coll orders
oneleaf explain --db shop --coll orders --filter '{status:"paid"}'
oneleaf export --db shop --coll orders --format csv --out orders.csv
```

**An MCP server.** Run `oneleaf mcp` over stdio. Add this to your MCP client's config:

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

From a clone, use `"command": "node"` with `"args": ["/path/to/oneleaf/bin/oneleaf.js", "mcp"]`.

**Writes are opt-in.** Inserts, updates, deletes, imports and index or collection changes need `--allow-writes`, for both the CLI and `oneleaf mcp`. Dropping a collection or database from the CLI also needs `--yes`, and the MCP server never offers to drop a database.

```bash
oneleaf insert --db shop --coll orders --doc '{status:"open", total:12.5}' --allow-writes
oneleaf update-many --db shop --coll orders --filter '{status:"open"}' --update '{$set:{status:"paid"}}' --allow-writes
```

**Try it first.** `--dry-run` shows what any of these would do, with examples, and never writes. Over MCP that is `preview_write`, also on a read-only server. `update-many` and `delete-many` change every match and can't be undone, so start there. They refuse an empty filter; `--all` is how you say you mean every document.

**Made for agents' limits.** `find` says how to get the next page, and MCP replies stay under a size limit without ever cutting a document in half. `oneleaf explain` suggests an index when one would clearly help, but never creates it.

**A change log.** Writes from the CLI and the MCP server are noted in `~/.oneleaf/changes.log`: what was changed where and how many documents, never the values. `oneleaf log` shows it, and `ONELEAF_NO_LOG=1` turns it off.

To let an MCP client make changes, add the flag to its config: `"args": ["-y", "@raksbisht/oneleaf", "mcp", "--allow-writes"]`.

## Safety

- **For development.** OneLeaf is made for local and test databases. For production data, use tools built for that, with proper access control and auditing.
- **Local only by default.** The server listens on `127.0.0.1`. Each run creates a random token the page must send, and requests for any other host name are refused, so other websites you have open can't use it.
- **No stored passwords.** Saved connections live in `~/.oneleaf/connections.json`, readable only by you, with the password removed, along with any secrets in its options (key file password, proxy password, AWS session token). You type them again when you reconnect.
- **Careful with many documents.** Bulk updates and deletes show how many documents match before anything changes, and ask for the collection's name when there's no filter.
- **Careful drops.** Dropping a collection or database asks you to type its name. OneLeaf won't drop `admin`, `local` or `config`, and pipelines with `$out` or `$merge` ask before they run.
- **Quiet about secrets.** Connection strings are never printed in errors or logs.

## Requirements

- Node.js 20.19 or newer (22 or 24 recommended)
- MongoDB: tested on MongoDB 7 and 8. Older versions that the official Node.js driver supports should work too.

## FAQ

**Can I use it on a production database?**
It isn't meant for that. OneLeaf is a development tool: it has no user accounts, roles or real audit log (the change log only covers the CLI and MCP server), and edits happen straight away. Use it with local and test databases.

**Does it work with MongoDB Atlas?**
Yes. Use your `mongodb+srv://` connection string, and make sure your IP address is allowed in Atlas.

**Where does my data go?**
Nowhere else. Your browser talks to the local OneLeaf server, and the server talks to your database. There's no telemetry.

**Can my team use one copy over the network?**
You can bind to another address with `--host`, or to all of them with `--host 0.0.0.0`, and open it by IP address (host names are refused). But then anyone who can reach it can use your connections. OneLeaf is built to run on your own computer.

**Where are saved connections kept?**
In `~/.oneleaf/connections.json`. Set `ONELEAF_HOME` to keep them, and the change log, somewhere else.

## Contributing

Issues and pull requests are welcome. To work on OneLeaf:

```bash
npm install
ONELEAF_DEV=1 node bin/oneleaf.js                       # reloads the interface file on each page load
ONELEAF_TEST_URI="mongodb://127.0.0.1:27017" npm test   # tests create and drop their own scratch databases
```

The code is small on purpose: `lib/db.js` holds the MongoDB operations, `lib/web.js` the local server, `lib/cli.js` and `lib/mcp.js` the agent interfaces (with `lib/dryrun.js`, `lib/limit.js`, `lib/changes.js` and `lib/suggest.js` for dry runs, reply sizes, the change log and index suggestions), and `ui/index.html` the whole interface.

## License

[MIT](LICENSE) © 2026 Rakesh Bisht
