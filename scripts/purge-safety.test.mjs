import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), '..');
const keep = '11111111-1111-4111-8111-111111111111';
const drop = '22222222-2222-4222-8222-222222222222';

function isolated(t, scenario = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'foundry-purge-safety-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  for (const folder of ['scripts', 'examples/greeting', 'examples/rejected', '.wrangler']) {
    mkdirSync(join(repo, folder), { recursive: true });
  }
  for (const file of [
    'scripts/purge-non-fixture.mjs',
    'scripts/purge-non-fixture.sh',
    'examples/greeting/SPEC.md',
    'examples/rejected/SPEC.md',
    'wrangler.jsonc',
  ]) {
    copyFileSync(join(source, file), join(repo, file));
  }
  const artifactDir = join(repo, '.wrangler');
  const outside = join(root, 'outside');
  const parked = join(root, 'parked-wrangler');
  mkdirSync(outside);
  for (const [file, body] of [
    ['purge-local-ids.json', 'outside IDs marker'],
    ['purge-local.sql', 'outside SQL marker'],
    ['purge-ids.json', 'existing marker never modified'],
  ])
    writeFileSync(join(outside, file), body);
  const oldArtifact = join(artifactDir, 'purge-ids.json');
  writeFileSync(oldArtifact, 'existing marker never modified');
  if (scenario.initial === 'directory-symlink') {
    renameSync(artifactDir, parked);
    symlinkSync(outside, artifactDir);
  }
  if (scenario.initial === 'ids-symlink')
    symlinkSync(join(outside, 'purge-local-ids.json'), join(artifactDir, 'purge-local-ids.json'));
  if (scenario.initial === 'sql-symlink')
    symlinkSync(join(outside, 'purge-local.sql'), join(artifactDir, 'purge-local.sql'));
  if (scenario.initial === 'ids-hardlink')
    linkSync(join(outside, 'purge-local-ids.json'), join(artifactDir, 'purge-local-ids.json'));
  if (scenario.initial === 'sql-directory') mkdirSync(join(artifactDir, 'purge-local.sql'));
  if (scenario.initial === 'absent') {
    unlinkSync(oldArtifact);
    rmdirSync(artifactDir);
  }
  const config = join(repo, 'wrangler.jsonc');
  const state = join(artifactDir, 'state');
  const version = join(state, 'v3');
  const d1 = join(version, 'd1');
  const object = join(d1, 'miniflare-D1DatabaseObject');
  const db = join(object, 'synthetic.sqlite');
  const outsideState = join(outside, 'database-state');
  const outsideVersion = join(outsideState, 'v3');
  const outsideD1 = join(outsideVersion, 'd1');
  const outsideObject = join(outsideD1, 'miniflare-D1DatabaseObject');
  const outsideDb = join(outsideObject, 'synthetic.sqlite');
  mkdirSync(outsideObject, { recursive: true });
  writeFileSync(outsideDb, 'outside synthetic database marker');
  const outsideConfig = join(outside, 'wrangler.jsonc');
  copyFileSync(config, outsideConfig);
  const configBytes = readFileSync(outsideConfig);
  const stateInitial = scenario.stateInitial;
  if (stateInitial === 'state-symlink') symlinkSync(outsideState, state);
  if (stateInitial === 'state-not-directory') writeFileSync(state, 'not a directory');
  if (stateInitial === 'v3-symlink') {
    mkdirSync(state);
    symlinkSync(outsideVersion, version);
  }
  if (stateInitial === 'd1-symlink') {
    mkdirSync(version, { recursive: true });
    symlinkSync(outsideD1, d1);
  }
  if (stateInitial === 'nested-symlink') {
    mkdirSync(d1, { recursive: true });
    symlinkSync(outsideObject, object);
  }
  if (
    stateInitial === 'db-symlink' ||
    stateInitial === 'db-hardlink' ||
    stateInitial === 'db-fifo' ||
    stateInitial === 'ordinary' ||
    stateInitial === 'unrelated-sibling'
  ) {
    mkdirSync(object, { recursive: true });
    if (stateInitial === 'db-symlink') symlinkSync(outsideDb, db);
    else if (stateInitial === 'db-hardlink') linkSync(outsideDb, db);
    else if (stateInitial === 'db-fifo') {
      const created = spawnSync('/usr/bin/mkfifo', [db]);
      assert.ifError(created.error);
      assert.equal(created.status, 0);
    } else {
      writeFileSync(db, 'ordinary synthetic database marker');
      writeFileSync(`${db}-wal`, 'ordinary synthetic SQLite sidecar');
      if (stateInitial === 'unrelated-sibling') symlinkSync(outside, join(version, 'kv'));
    }
  }
  if (stateInitial === 'config-symlink' || stateInitial === 'config-hardlink') {
    unlinkSync(config);
    (stateInitial === 'config-symlink' ? symlinkSync : linkSync)(outsideConfig, config);
  }
  const fixture = readFileSync(join(repo, 'examples/greeting/SPEC.md'), 'utf8');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'calls.jsonl');
  const stub = join(bin, 'pnpm');
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.cwd() !== ${JSON.stringify(repo)}) process.exit(97);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (JSON.stringify(args.slice(0, 7)) !== JSON.stringify(['exec', 'wrangler', '--config', ${JSON.stringify(config)}, 'd1', 'execute', 'foundry']) || JSON.stringify(args.slice(-2)) !== JSON.stringify(['--persist-to', ${JSON.stringify(state)}]) || !args.includes('--local') || args.includes('--remote')) process.exit(99);
if (args.includes('--command')) {
 const dir=${JSON.stringify(artifactDir)}, outside=${JSON.stringify(outside)}, parked=${JSON.stringify(parked)}, action=${JSON.stringify(scenario.during ?? '')};
 if (action === 'directory-symlink') {fs.renameSync(dir,parked);fs.symlinkSync(outside,dir);}
 if (action === 'directory-replacement') {fs.renameSync(dir,parked);fs.mkdirSync(dir);fs.writeFileSync(dir+'/purge-ids.json','new real dir marker');}
 if (action === 'ids-symlink') fs.symlinkSync(outside+'/purge-local-ids.json',dir+'/purge-local-ids.json');
 if (action === 'sql-hardlink') fs.linkSync(outside+'/purge-local.sql',dir+'/purge-local.sql');
 if (action === 'dry-run-real-dir') fs.mkdirSync(dir);
 const state=${JSON.stringify(state)}, d1=${JSON.stringify(d1)}, object=${JSON.stringify(object)}, db=${JSON.stringify(db)}, outsideState=${JSON.stringify(outsideState)}, outsideDb=${JSON.stringify(outsideDb)};
 if (action === 'state-symlink-during') fs.symlinkSync(outsideState,state);
 if (action === 'd1-replacement-during') {fs.renameSync(d1,d1+'.parked');fs.mkdirSync(d1);}
 if (action === 'db-hardlink-during') fs.linkSync(outsideDb,object+'/new.sqlite');
 if (action === 'config-changed-during') fs.appendFileSync(${JSON.stringify(config)},' // changed during discovery');
 if (action === 'state-created-during') {fs.mkdirSync(object,{recursive:true});fs.writeFileSync(db,'ordinary synthetic database marker');}

 process.stdout.write(${JSON.stringify(
   JSON.stringify([
     {
       success: true,
       results: [
         { id: keep, state_json: JSON.stringify({ spec: { raw: fixture } }) },
         { id: drop, state_json: JSON.stringify({ spec: { raw: '# synthetic nonfixture' } }) },
       ],
     },
   ]),
 )});
} else if (!args.includes('--file') || !args.includes('--yes')) process.exit(98);
else if (${JSON.stringify(scenario.during ?? '')} === 'sql-replaced-during-apply') {
 const file=args[args.indexOf('--file')+1];fs.renameSync(file,file+'.parked');fs.symlinkSync(${JSON.stringify(join(outside, 'purge-local.sql'))},file);
}
`,
  );
  chmodSync(stub, 0o755);
  const env = { HOME: root, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  function run(args, direct = false) {
    if (existsSync(log)) unlinkSync(log);
    const executable = direct ? process.execPath : '/bin/bash';
    const entry = join(
      repo,
      direct ? 'scripts/purge-non-fixture.mjs' : 'scripts/purge-non-fixture.sh',
    );
    const result = spawnSync(executable, [entry, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(readFileSync(join(outside, 'purge-local-ids.json'), 'utf8'), 'outside IDs marker');
    assert.equal(readFileSync(join(outside, 'purge-local.sql'), 'utf8'), 'outside SQL marker');
    assert.equal(
      readFileSync(join(outside, 'purge-ids.json'), 'utf8'),
      'existing marker never modified',
    );
    assert.equal(readFileSync(outsideDb, 'utf8'), 'outside synthetic database marker');
    assert.deepEqual(readFileSync(outsideConfig), configBytes);
    const calls = existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
    return { ...result, calls };
  }
  return { run, repo, artifactDir, outside, parked, oldArtifact, state, d1, db, config };
}

for (const args of [
  [],
  ['--yes'],
  ['--dry-run'],
  ['--remote'],
  ['--remote', '--yes'],
  ['--remote', '--dry-run'],
  ['--local', '--remote'],
  ['--local', '--local'],
  ['--local', '--yes', '--dry-run'],
  ['--local', '--unknown'],
]) {
  test(`purge refuses ${args.join(' ') || 'implicit scope'} before any Wrangler invocation`, (t) => {
    const { run, repo } = isolated(t);
    const result = run(args);
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
    assert.equal(existsSync(join(repo, '.wrangler/purge-local-ids.json')), false);
    assert.equal(existsSync(join(repo, '.wrangler/purge-local.sql')), false);
  });
}

for (const args of [['--local'], ['--local', '--dry-run']]) {
  test(`${args.join(' ')} only reads synthetic local rows`, (t) => {
    const { run, repo } = isolated(t);
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [
      [
        'exec',
        'wrangler',
        '--config',
        join(repo, 'wrangler.jsonc'),
        'd1',
        'execute',
        'foundry',
        '--local',
        '--json',
        '--command',
        'SELECT id, state_json FROM runs',
        '--persist-to',
        join(repo, '.wrangler/state'),
      ],
    ]);
    assert.match(result.stdout, /Local dry run/);
    assert.match(result.stdout, /fixture rows to keep: 1/);
    assert.match(result.stdout, /non-fixture rows to delete: 1/);
    assert.equal(existsSync(join(repo, '.wrangler/purge-local-ids.json')), false);
  });
}

test('explicit local apply retains local behavior without any production or scheduled-cleanup claim', (t) => {
  const { run, repo } = isolated(t);
  const result = run(['--local', '--yes']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 2);
  assert.ok(result.calls.every((args) => args.includes('--local') && !args.includes('--remote')));
  const sql = result.calls[1][result.calls[1].indexOf('--file') + 1];
  assert.ok(sql.startsWith(join(repo, '.wrangler/purge-local-')));
  assert.equal(lstatSync(dirname(sql)).mode & 0o777, 0o700);
  assert.equal(lstatSync(sql).mode & 0o777, 0o600);
  assert.deepEqual(result.calls[1], [
    'exec',
    'wrangler',
    '--config',
    join(repo, 'wrangler.jsonc'),
    'd1',
    'execute',
    'foundry',
    '--local',
    '--file',
    sql,
    '--yes',
    '--persist-to',
    join(repo, '.wrangler/state'),
  ]);
  assert.deepEqual(JSON.parse(readFileSync(join(dirname(sql), 'purge-local-ids.json'), 'utf8')), {
    ids: [drop],
  });
  assert.equal(
    readFileSync(sql, 'utf8'),
    `UPDATE runs SET fixture = 1 WHERE id = '${keep}';\nDELETE FROM runs WHERE id = '${drop}';\n`,
  );
  assert.equal(lstatSync(join(dirname(sql), 'purge-local-ids.json')).mode & 0o777, 0o600);
  assert.equal(
    readFileSync(join(repo, '.wrangler/purge-ids.json'), 'utf8'),
    'existing marker never modified',
  );
  assert.match(result.stdout, /local D1 only/);
  assert.match(result.stdout, /Durable Objects were not erased; no cleanup schedule is configured/);
  assert.doesNotMatch(result.stdout, /hourly retention job|after you deploy/);
});

test('direct Node invocation from another directory still selects only the checkout local D1', (t) => {
  const { run } = isolated(t);
  const result = run(['--local'], true);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.ok(result.calls[0].includes('--local'));
});

for (const initial of [
  'directory-symlink',
  'ids-symlink',
  'sql-symlink',
  'ids-hardlink',
  'sql-directory',
]) {
  for (const flags of [['--local'], ['--local', '--yes']]) {
    test(`rejects initial ${initial} before ${flags.join(' ')} discovery`, (t) => {
      const { run, parked } = isolated(t, { initial });
      const result = run(flags);
      assert.equal(result.status, 1);
      assert.deepEqual(result.calls, []);
      if (initial === 'directory-symlink')
        assert.equal(
          readFileSync(join(parked, 'purge-ids.json'), 'utf8'),
          'existing marker never modified',
        );
    });
  }
}

for (const during of [
  'directory-symlink',
  'directory-replacement',
  'ids-symlink',
  'sql-hardlink',
]) {
  test(`rejects ${during} introduced during local discovery before SQL apply`, (t) => {
    const { run, artifactDir } = isolated(t, { during });
    const result = run(['--local', '--yes']);
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, 1);
    assert.ok(result.calls[0].includes('--command'));
    assert.ok(
      !readdirSync(artifactDir).some(
        (name) => name.startsWith('purge-local-') && name !== 'purge-local-ids.json',
      ),
    );
    if (during === 'directory-replacement')
      assert.equal(
        readFileSync(join(artifactDir, 'purge-ids.json'), 'utf8'),
        'new real dir marker',
      );
  });
}

test('dedicated run directories preserve previous regular artifacts and repeated local applies never clobber', (t) => {
  const { run, artifactDir } = isolated(t);
  const oldIds = join(artifactDir, 'purge-local-ids.json');
  const oldSql = join(artifactDir, 'purge-local.sql');
  writeFileSync(oldIds, 'previous local IDs');
  writeFileSync(oldSql, 'previous local SQL');
  const first = run(['--local', '--yes']);
  assert.equal(first.status, 0, first.stderr);
  const firstSql = first.calls[1][first.calls[1].indexOf('--file') + 1];
  const firstBytes = readFileSync(firstSql);
  const second = run(['--local', '--yes']);
  assert.equal(second.status, 0, second.stderr);
  const secondSql = second.calls[1][second.calls[1].indexOf('--file') + 1];
  assert.notEqual(firstSql, secondSql);
  assert.deepEqual(readFileSync(firstSql), firstBytes);
  assert.equal(readFileSync(oldIds, 'utf8'), 'previous local IDs');
  assert.equal(readFileSync(oldSql, 'utf8'), 'previous local SQL');
});

test('a dry run with no existing .wrangler directory does not create artifact output', (t) => {
  const { run, artifactDir } = isolated(t, { initial: 'absent' });
  const result = run(['--local']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.equal(existsSync(artifactDir), false);
});

test('a genuine local state directory created by Wrangler dry run is accepted without publishing artifacts', (t) => {
  const { run, artifactDir } = isolated(t, { initial: 'absent', during: 'dry-run-real-dir' });
  const result = run(['--local']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.deepEqual(readdirSync(artifactDir), []);
});

test('local apply creates a safe artifact directory when one is absent', (t) => {
  const { run, artifactDir } = isolated(t, { initial: 'absent' });
  const result = run(['--local', '--yes']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 2);
  assert.equal(lstatSync(artifactDir).mode & 0o777, 0o700);
});

test('an observed SQL-file replacement during synthetic consumption cannot report success', (t) => {
  const { run } = isolated(t, { during: 'sql-replaced-during-apply' });
  const result = run(['--local', '--yes']);
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 2);
  assert.doesNotMatch(result.stdout, /Applied to local D1 only/);
});

for (const stateInitial of [
  'state-symlink',
  'state-not-directory',
  'v3-symlink',
  'd1-symlink',
  'nested-symlink',
  'db-symlink',
  'db-hardlink',
  'db-fifo',
  'config-symlink',
  'config-hardlink',
]) {
  for (const flags of [['--local'], ['--local', '--yes']]) {
    test(`rejects ${stateInitial} before ${flags.join(' ')} fake D1 invocation`, (t) => {
      const { run } = isolated(t, { stateInitial });
      const result = run(flags);
      assert.equal(result.status, 1);
      assert.deepEqual(result.calls, []);
    });
  }
}

for (const stateInitial of ['ordinary', 'unrelated-sibling']) {
  test(`valid ${stateInitial} state is reused and unrelated products are not scanned`, (t) => {
    const { run, db, state, config } = isolated(t, { stateInitial });
    const initial = lstatSync(db);
    const body = readFileSync(db);
    const result = run(['--local', '--yes']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.calls.length, 2);
    for (const args of result.calls) {
      assert.equal(args[args.indexOf('--config') + 1], config);
      assert.equal(args[args.indexOf('--persist-to') + 1], state);
    }
    assert.equal(lstatSync(db).ino, initial.ino);
    assert.deepEqual(readFileSync(db), body);
  });
}

test('genuine first-read real D1 storage creation is accepted without changing the existing default root', (t) => {
  const { run, state, db } = isolated(t, { during: 'state-created-during' });
  assert.equal(existsSync(state), false);
  const result = run(['--local', '--yes']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 2);
  assert.equal(readFileSync(db, 'utf8'), 'ordinary synthetic database marker');
});

for (const during of [
  'state-symlink-during',
  'd1-replacement-during',
  'db-hardlink-during',
  'config-changed-during',
]) {
  test(`detects ${during} after discovery and before synthetic SQL consumption`, (t) => {
    const stateInitial = ['d1-replacement-during', 'db-hardlink-during'].includes(during)
      ? 'ordinary'
      : undefined;
    const { run } = isolated(t, { during, stateInitial });
    const result = run(['--local', '--yes']);
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, 1);
    assert.ok(result.calls[0].includes('--command'));
  });
}
