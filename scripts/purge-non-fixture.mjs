import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeSpecText(markdown) {
  return markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

export function planPurge(rows, fixtureSpec) {
  const fixtures = (Array.isArray(fixtureSpec) ? fixtureSpec : [fixtureSpec]).map((spec) =>
    normalizeSpecText(spec),
  );
  const keep = [];
  const drop = [];
  for (const row of rows) {
    if (!UUID.test(row.id)) throw new Error(`refusing to touch a non-uuid id`);
    let raw = '';
    try {
      const state = JSON.parse(row.state_json);
      raw = typeof state?.spec?.raw === 'string' ? state.spec.raw : '';
    } catch {
      raw = '';
    }
    if (raw && fixtures.includes(normalizeSpecText(raw))) keep.push(row.id);
    else drop.push(row.id);
  }
  return { keep, drop };
}

export function purgeStatements(plan) {
  const lines = [];
  for (const id of plan.keep) lines.push(`UPDATE runs SET fixture = 1 WHERE id = '${id}';`);
  for (const id of plan.drop) lines.push(`DELETE FROM runs WHERE id = '${id}';`);
  return `${lines.join('\n')}\n`;
}

export function parsePurgeArgs(argv) {
  const allowed = new Set(['--local', '--remote', '--yes', '--dry-run']);
  if (argv.some((arg) => !allowed.has(arg)) || new Set(argv).size !== argv.length) {
    throw new Error('unknown or duplicate purge option');
  }
  const local = argv.includes('--local');
  const remote = argv.includes('--remote');
  if (local === remote) throw new Error('choose exactly one of --local or --remote');
  if (remote) {
    throw new Error(
      'remote cleanup requires separate owner and provider approval; this tool is local-only',
    );
  }
  const yes = argv.includes('--yes');
  if (yes && argv.includes('--dry-run')) throw new Error('choose --yes or --dry-run, not both');
  return { dryRun: !yes };
}

// Local artifact paths are not a sandbox against hostile concurrent filesystem
// changes. Use an isolated checkout; reject observed links and topology changes.
const previousArtifacts = [
  'purge-local-ids.json',
  'purge-local.sql',
  'purge-ids.json',
  'purge-non-fixture.sql',
];

function optionalStat(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function directoryIdentity(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) {
    throw new Error('purge artifact directory is not a real in-checkout directory');
  }
  return `${stat.dev}:${stat.ino}`;
}

function fileIdentity(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('purge output must be a regular, nonlinked file');
  }
  return `${stat.dev}:${stat.ino}`;
}

function checkPreviousArtifacts(directory) {
  for (const name of previousArtifacts) {
    const file = path.join(directory, name);
    const stat = optionalStat(file);
    if (stat) {
      fileIdentity(stat);
      if (realpathSync(file) !== file) throw new Error('purge output resolves outside checkout');
    }
  }
}

function captureArtifactScope(root, dryRun) {
  const rootIdentity = directoryIdentity(root);
  const directory = path.join(root, '.wrangler');
  if (!optionalStat(directory) && !dryRun) mkdirSync(directory, { mode: 0o700 });
  const identity = optionalStat(directory) ? directoryIdentity(directory) : null;
  const scope = { root, rootIdentity, directory, identity };
  checkArtifactScope(scope);
  return scope;
}

function checkArtifactScope(scope, allowCreated = false) {
  if (directoryIdentity(scope.root) !== scope.rootIdentity) {
    throw new Error('purge checkout changed during discovery');
  }
  const identity = optionalStat(scope.directory) ? directoryIdentity(scope.directory) : null;
  if (identity !== scope.identity) {
    // A genuinely local Wrangler dry run can create its state directory. It is
    // never used to publish purge files in this mode.
    if (!allowCreated || scope.identity !== null || identity === null) {
      throw new Error('purge artifact directory changed during discovery');
    }
    scope.identity = identity;
  }
  if (identity !== null) checkPreviousArtifacts(scope.directory);
}

// Wrangler 4.175.0 resolves --persist-to then appends v3; Miniflare's D1
// plugin appends d1 and exposes that directory as a writable disk service.
// Pin the default location explicitly so the existing local database is reused.
function configSnapshot(file) {
  const identity = fileIdentity(lstatSync(file));
  if (realpathSync(file) !== file) throw new Error('purge config resolves outside checkout');
  const descriptor = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (fileIdentity(fstatSync(descriptor)) !== identity) {
      throw new Error('purge config was replaced');
    }
    const digest = createHash('sha256').update(readFileSync(descriptor)).digest('hex');
    if (fileIdentity(lstatSync(file)) !== identity || realpathSync(file) !== file) {
      throw new Error('purge config changed during read');
    }
    return `${identity}:${digest}`;
  } finally {
    closeSync(descriptor);
  }
}

// Inspect only path metadata under the D1 storage root (never SQLite contents
// or other Wrangler products' state). A D1 storage directory is writable by
// workerd, so any symlink, hardlink or nonregular path is unsafe even on a read.
function databaseDirectories(database) {
  const directories = new Map();
  const prefixes = [database.persistTo, path.join(database.persistTo, 'v3'), database.d1];
  for (const prefix of prefixes) {
    if (!optionalStat(prefix)) return directories;
    directories.set(prefix, directoryIdentity(prefix));
  }
  let entries = 0;
  function scan(directory, depth) {
    if (depth > 32) throw new Error('D1 persistence path is too deeply nested');
    if (directoryIdentity(directory) !== directories.get(directory)) {
      throw new Error('D1 persistence directory was replaced during metadata scan');
    }
    for (const name of readdirSync(directory)) {
      if (++entries > 10000) throw new Error('D1 persistence path exceeds the metadata scan limit');
      const file = path.join(directory, name);
      const stat = lstatSync(file);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        directories.set(file, directoryIdentity(file));
        scan(file, depth + 1);
      } else {
        fileIdentity(stat);
        if (realpathSync(file) !== file)
          throw new Error('D1 persistence file resolves outside checkout');
      }
    }
    if (directoryIdentity(directory) !== directories.get(directory)) {
      throw new Error('D1 persistence directory was replaced during metadata scan');
    }
  }
  scan(database.d1, 0);
  return directories;
}

function captureDatabaseScope(scope) {
  checkArtifactScope(scope);
  const config = path.join(scope.root, 'wrangler.jsonc');
  const persistTo = path.join(scope.directory, 'state');
  const d1 = path.join(persistTo, 'v3', 'd1');
  const database = { config, configIdentity: configSnapshot(config), persistTo, d1 };
  database.directories = databaseDirectories(database);
  return database;
}

function checkDatabaseScope(scope, database, allowCreated = false) {
  checkArtifactScope(scope);
  if (configSnapshot(database.config) !== database.configIdentity) {
    throw new Error('purge config changed during discovery');
  }
  const current = databaseDirectories(database);
  for (const [directory, identity] of database.directories) {
    if (current.get(directory) !== identity)
      throw new Error('D1 persistence directory was replaced');
  }
  if (!allowCreated && current.size !== database.directories.size) {
    throw new Error('D1 persistence directories changed before execution');
  }
  // Wrangler may create ordinary D1 state directories and SQLite sidecars as it
  // opens its local database. Revalidate their containment, not their data.
  database.directories = current;
}

function createRunDirectory(scope) {
  checkArtifactScope(scope);
  const directory = mkdtempSync(path.join(scope.directory, 'purge-local-'));
  const run = { directory, identity: directoryIdentity(directory) };
  checkRunDirectory(scope, run);
  return run;
}

function checkRunDirectory(scope, run) {
  checkArtifactScope(scope);
  if (directoryIdentity(run.directory) !== run.identity) {
    throw new Error('purge run directory changed');
  }
}

function writeArtifact(scope, run, name, body) {
  checkRunDirectory(scope, run);
  const file = path.join(run.directory, name);
  // Dedicated per-run files, exclusive creation: an existing file is never overwritten.
  const descriptor = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let identity;
  try {
    identity = fileIdentity(fstatSync(descriptor));
    writeFileSync(descriptor, body);
  } finally {
    closeSync(descriptor);
  }
  const artifact = { file, identity, body };
  checkArtifact(scope, run, artifact);
  return artifact;
}

function checkArtifact(scope, run, artifact) {
  checkRunDirectory(scope, run);
  if (
    fileIdentity(lstatSync(artifact.file)) !== artifact.identity ||
    realpathSync(artifact.file) !== artifact.file
  ) {
    throw new Error('purge artifact was replaced');
  }
  const descriptor = openSync(
    artifact.file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (
      fileIdentity(fstatSync(descriptor)) !== artifact.identity ||
      readFileSync(descriptor, 'utf8') !== artifact.body
    ) {
      throw new Error('purge artifact changed before SQL consumption');
    }
  } finally {
    closeSync(descriptor);
  }
  checkRunDirectory(scope, run);
  if (fileIdentity(lstatSync(artifact.file)) !== artifact.identity) {
    throw new Error('purge artifact was replaced');
  }
}

function wrangler(root, database, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'pnpm',
      [
        'exec',
        'wrangler',
        '--config',
        database.config,
        ...args,
        '--persist-to',
        database.persistTo,
      ],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `wrangler exited ${code}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function rowsFromWranglerJson(stdout) {
  const start = stdout.search(/[[{]/);
  if (start < 0) throw new Error('wrangler did not return JSON');
  const parsed = JSON.parse(stdout.slice(start));
  const sets = Array.isArray(parsed) ? parsed : [parsed];
  const rows = [];
  for (const set of sets) {
    const list = Array.isArray(set?.results) ? set.results : [];
    for (const row of list) {
      if (row && typeof row.id === 'string' && typeof row.state_json === 'string') {
        rows.push({ id: row.id, state_json: row.state_json });
      }
    }
  }
  return rows;
}

async function main() {
  const args = parsePurgeArgs(process.argv.slice(2));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scope = captureArtifactScope(root, args.dryRun);
  const database = captureDatabaseScope(scope);
  const fixtureSpec = await Promise.all([
    readFile(path.join(root, 'examples', 'greeting', 'SPEC.md'), 'utf8'),
    readFile(path.join(root, 'examples', 'rejected', 'SPEC.md'), 'utf8'),
  ]);
  checkDatabaseScope(scope, database);
  const selected = await wrangler(root, database, [
    'd1',
    'execute',
    'foundry',
    '--local',
    '--json',
    '--command',
    'SELECT id, state_json FROM runs',
  ]);
  checkArtifactScope(scope, args.dryRun);
  checkDatabaseScope(scope, database, true);
  const rows = rowsFromWranglerJson(selected.stdout);
  const plan = planPurge(rows, fixtureSpec);
  console.log(`fixture rows to keep: ${plan.keep.length}`);
  console.log(`non-fixture rows to delete: ${plan.drop.length}`);
  if (args.dryRun) {
    console.log('Local dry run. Pass --local --yes to apply a new plan to local D1 only.');
    return;
  }
  const sql = purgeStatements(plan);
  if (sql.trim().length === 0) {
    console.log('nothing to change');
    return;
  }
  const run = createRunDirectory(scope);
  const ids = writeArtifact(scope, run, 'purge-local-ids.json', JSON.stringify({ ids: plan.drop }));
  const statements = writeArtifact(scope, run, 'purge-local.sql', sql);
  checkDatabaseScope(scope, database);
  checkArtifact(scope, run, ids);
  checkArtifact(scope, run, statements);
  await wrangler(root, database, [
    'd1',
    'execute',
    'foundry',
    '--local',
    '--file',
    statements.file,
    '--yes',
  ]);
  checkDatabaseScope(scope, database, true);
  checkArtifact(scope, run, ids);
  checkArtifact(scope, run, statements);
  console.log(`wrote local-only IDs to ${ids.file}; never use this file for production cleanup`);
  console.log(
    'Applied to local D1 only. Durable Objects were not erased; no cleanup schedule is configured.',
  );
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'purge failed');
    process.exit(1);
  });
}
