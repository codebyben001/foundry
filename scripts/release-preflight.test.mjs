import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), '..');
const inputs = [
  'wrangler.jsonc',
  'pnpm-lock.yaml',
  'migrations/0001_init.sql',
  'migrations/0002_fixture.sql',
];

function isolated(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'foundry-release-preflight-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  for (const folder of ['scripts', 'migrations'])
    mkdirSync(join(repo, folder), { recursive: true });
  for (const file of [...inputs, 'scripts/release-preflight.mjs', 'scripts/setup-cloudflare.sh']) {
    copyFileSync(join(source, file), join(repo, file));
  }
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const marker = join(root, 'provider-command-called');
  for (const program of ['pnpm', 'npx', 'wrangler', 'curl', 'wget']) {
    const file = join(bin, program);
    writeFileSync(file, `#!/bin/sh\nprintf '%s' called > "${marker}"\nexit 99\n`);
    chmodSync(file, 0o755);
  }
  const env = {
    HOME: root,
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  function run(args = [], legacy = false) {
    const result = legacy
      ? spawnSync('/bin/bash', [join(repo, 'scripts/setup-cloudflare.sh'), ...args], {
          cwd: root,
          env,
          encoding: 'utf8',
        })
      : spawnSync(process.execPath, [join(repo, 'scripts/release-preflight.mjs'), ...args], {
          cwd: root,
          env,
          encoding: 'utf8',
        });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(existsSync(marker), false, 'no provider program may start');
    return result;
  }
  return { repo, root, run };
}

test('exact reviewed inputs pass offline through both entry points without modifying inputs', (t) => {
  const { repo, run } = isolated(t);
  for (const legacy of [false, true]) {
    const result = run([], legacy);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Offline check only/);
    for (const file of inputs) {
      assert.deepEqual(readFileSync(join(repo, file)), readFileSync(join(source, file)));
    }
  }
});

test('the production shortcut fails closed even when exact input review passes', (t) => {
  const { run } = isolated(t);
  const result = run(['--refuse-deploy']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires separate provider and owner approval/);
  assert.doesNotMatch(result.stdout, /Offline check only/);
});

for (const file of inputs) {
  test(`changed or missing ${file} is not approved by preflight`, (t) => {
    const { repo, run } = isolated(t);
    const path = join(repo, file);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from('\n-- changed\n')]));
    assert.equal(run().status, 1);
    unlinkSync(path);
    assert.equal(run().status, 1);
  });
}

test('new unchecked migration is refused', (t) => {
  const { repo, run } = isolated(t);
  writeFileSync(join(repo, 'migrations/0003_new.sql'), '-- synthetic migration');
  assert.equal(run().status, 1);
});

test('no absent D1 id fallback or database creation', (t) => {
  const { repo, run } = isolated(t);
  const path = join(repo, 'wrangler.jsonc');
  writeFileSync(path, '{ "name": "foundry", "d1_databases": [{ "database_name": "foundry" }] }');
  const before = readFileSync(path);
  assert.equal(run([], true).status, 1);
  assert.deepEqual(readFileSync(path), before);
});

test('a linked config is refused without modifying its outside target', (t) => {
  const { repo, root, run } = isolated(t);
  const path = join(repo, 'wrangler.jsonc');
  const outside = join(root, 'outside.jsonc');
  renameSync(path, outside);
  const before = readFileSync(outside);
  for (const createLink of [symlinkSync, linkSync]) {
    createLink(outside, path);
    assert.equal(run().status, 1);
    assert.deepEqual(readFileSync(outside), before);
    unlinkSync(path);
  }
});

test('a linked migrations directory is refused', (t) => {
  const { repo, root, run } = isolated(t);
  const path = join(repo, 'migrations');
  const outside = join(root, 'outside-migrations');
  renameSync(path, outside);
  symlinkSync(outside, path);
  assert.equal(run().status, 1);
  assert.deepEqual(
    readFileSync(join(outside, '0001_init.sql')),
    readFileSync(join(source, 'migrations/0001_init.sql')),
  );
});

test('remote or setup options cannot silently switch the offline check into a mutation', (t) => {
  const { run } = isolated(t);
  for (const args of [['--remote'], ['--setup'], ['--refuse-deploy', '--remote']]) {
    assert.equal(run(args, true).status, 1);
  }
});

test('explicit local development workflows are unchanged and production shortcut stays blocked', () => {
  const { scripts } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  assert.equal(
    scripts.dev,
    'pnpm build && wrangler d1 migrations apply foundry --local && wrangler dev',
  );
  assert.equal(scripts['db:migrate:local'], 'wrangler d1 migrations apply foundry --local');
  assert.equal(scripts['release:preflight'], 'node scripts/release-preflight.mjs');
  assert.equal(scripts.deploy, 'node scripts/release-preflight.mjs --refuse-deploy');
});
