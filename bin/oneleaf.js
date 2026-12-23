#!/usr/bin/env node
'use strict';
const pkg = require('../package.json');

const argv = process.argv.slice(2);
const first = argv[0];

const AGENT_COMMANDS = new Set([
  'dbs', 'collections', 'find', 'count', 'stats', 'get', 'aggregate', 'preview', 'schema', 'explain', 'indexes', 'export',
  'insert', 'update', 'delete', 'update-many', 'delete-many', 'create-index', 'drop-index', 'create-collection', 'drop-collection',
  'rename-collection', 'drop-database', 'import', 'log',
]);

function help() {
  process.stdout.write(`OneLeaf ${pkg.version}: lightweight MongoDB admin in your browser

Usage
  oneleaf [serve] [--port 7171] [--host 127.0.0.1] [--no-open]
      Start the web interface and open it in your browser.

  oneleaf <command> [options]       Agent-friendly commands that print JSON
    Read
      dbs                                   List databases
      collections --db <db>                 List collections
      find --db <db> --coll <c> [--filter '{...}'] [--sort '{...}']
           [--projection '{...}'] [--limit 20] [--skip 0]
      count --db <db> --coll <c> [--filter '{...}']
      stats --db <db> --coll <c>
      get --db <db> --coll <c> --id <id>
      aggregate --db <db> --coll <c> --pipeline '[...]' [--limit 50]
      preview --db <db> --coll <c> --pipeline '[...]' [--limit 5]
      schema --db <db> --coll <c> [--filter '{...}'] [--sample 1000]
      explain --db <db> --coll <c> [--filter '{...}'] [--sort '{...}'] | [--pipeline '[...]'] [--raw]
      indexes --db <db> --coll <c>
      export --db <db> --coll <c> [--format json|csv] [--filter ...] [--out file]
    Write (need --allow-writes, or --dry-run to only see what would happen)
      insert|update|delete ...              One document
      update-many --filter '{...}' --update '{$set:{...}}'
      delete-many --filter '{...}'          All that match (permanent)
      create-index --keys '{...}' [--name] [--unique] [--sparse] [--ttl s]
      drop-index --name <index>
      create-collection | rename-collection --to <name>
      import --file <path|-> [--format json|csv]
      drop-collection | drop-database       Also need --yes (permanent)
    Change log
      log [--limit 20]                      Writes made with these commands or the MCP server

  oneleaf mcp [--allow-writes] [--max-bytes n]
                                    Run as an MCP server over stdio

Connection
  --uri <mongodb://...>  or set ONELEAF_URI

Run "oneleaf <command> --help" for details. Docs: https://github.com/raksbisht/oneleaf
`);
}

(async () => {
  if (first === '-h' || first === '--help' || first === 'help') return help();
  if (first === '-v' || first === '--version' || first === 'version') {
    process.stdout.write(pkg.version + '\n');
    return;
  }
  if (first === 'mcp') return require('../lib/mcp').start(argv.slice(1));
  if (AGENT_COMMANDS.has(first)) return require('../lib/cli').run(first, argv.slice(1));
  if (first && first !== 'serve' && !first.startsWith('-')) {
    const shown = require('../lib/cli').showArg(first);
    const hint = shown === '<redacted>' ? 'For a connection string, set ONELEAF_URI or pass --uri to a command, or run "oneleaf" and paste it in the browser. ' : '';
    process.stderr.write(`Unknown command "${shown}". ${hint}Run "oneleaf --help".\n`);
    process.exit(2);
  }
  const rest = first === 'serve' ? argv.slice(1) : argv;
  return require('../lib/web').start(rest);
})().catch((e) => {
  process.stderr.write((e && e.message ? e.message : String(e)) + '\n');
  process.exit((e && e.exitCode) || 1);
});
