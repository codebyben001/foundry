import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DiskWorkspace } from '../src/disk.js';
import { main, type CliIo } from '../src/main.js';

const exec = promisify(execFile);

function io(cwd: string): CliIo & { out: string; err: string } {
  const sink = { out: '', err: '' };
  return {
    cwd,
    env: {},
    stdout: (text) => {
      sink.out += text;
    },
    stderr: (text) => {
      sink.err += text;
    },
    get out() {
      return sink.out;
    },
    get err() {
      return sink.err;
    },
  };
}

describe('foundry cli', () => {
  it('prints help and rejects unknown commands', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-cli-'));
    const help = io(cwd);
    expect(await main(['help'], help)).toBe(0);
    expect(help.out).toContain('foundry run');
    expect(help.out).toContain('foundry pr');
    expect(help.out).toContain('foundry providers');
    const bad = io(cwd);
    expect(await main(['explode'], bad)).toBe(2);
    expect(bad.err).toContain('unknown command');
    await writeFile(
      path.join(cwd, 'spec.md'),
      '---\nprovider: openai\n---\n# Hi\n\n## Requirements\n\n- Say hello.\n',
    );
    const missingKey = io(cwd);
    expect(await main(['run', 'spec.md'], missingKey)).toBe(2);
    expect(missingKey.err).toContain('OPENAI_API_KEY');
    expect(missingKey.err).not.toContain('sk-');
  });

  it('prints the greeting plan without a provider key', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-plan-'));
    const spec = fileURLToPath(new URL('../../../examples/greeting/SPEC.md', import.meta.url));
    const stream = io(cwd);
    expect(await main(['plan', spec], stream)).toBe(0);
    expect(stream.out).toContain('greet-impl');
    expect(stream.out).toContain('greet-test');
  });

  it('dry-run skips command gates and still writes the patch', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-dry-'));
    const spec = fileURLToPath(new URL('../../../examples/greeting/SPEC.md', import.meta.url));
    const stream = io(cwd);
    expect(await main(['run', spec, '--dry-run', '--out', 'out'], stream)).toBe(0);
    expect(stream.out).toContain('skipped');
    const patch = await readFile(path.join(cwd, 'out', 'patch.diff'), 'utf8');
    expect(patch).toContain('src/greet.mjs');
    await expect(
      readFile(path.join(cwd, 'out', 'workspace', 'src', 'greet.mjs'), 'utf8'),
    ).rejects.toThrow();
  });

  it('runs the greeting demo and passes node --test', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-demo-'));
    const stream = io(cwd);
    const code = await main(['demo', '--out', 'out'], stream);
    expect(code).toBe(0);
    expect(stream.out).toContain('succeeded');
    const source = await readFile(path.join(cwd, 'out', 'workspace', 'src', 'greet.mjs'), 'utf8');
    expect(source).toContain('export function greet');
    const patch = await readFile(path.join(cwd, 'out', 'patch.diff'), 'utf8');
    expect(patch).toContain('src/greet.mjs');
    expect(stream.out).not.toMatch(/sk-|api[_-]?key/i);
  });

  it('refuses shell syntax in a command gate', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-shell-'));
    const stream = io(cwd);
    const code = await main(['demo', '--out', 'out', '--command', 'node --test; rm -rf /'], stream);
    expect(code).toBe(1);
    expect(`${stream.out}\n${stream.err}`).toContain('shell');
  });

  it('does not write through a symlink or a parent path', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-link-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'foundry-out-'));
    const root = path.join(cwd, 'workspace');
    await mkdir(root);
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    const workspace = new DiskWorkspace(root);
    await expect(workspace.write('link.txt', 'owned')).rejects.toThrow(/symlink/);
    await expect(readFile(path.join(outside, 'secret.txt'), 'utf8')).rejects.toThrow();
    await expect(workspace.write('../secret.txt', 'owned')).rejects.toThrow(/path/);
  });

  it('lists built-in providers without printing keys', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-providers-'));
    const stream = io(cwd);
    stream.env.GROQ_API_KEY = 'gsk_secretvalue';
    expect(await main(['providers'], stream)).toBe(0);
    expect(stream.out).toContain('mock');
    expect(stream.out).toContain('groq');
    expect(stream.out).toContain('ollama');
    expect(stream.out).not.toContain('gsk_secretvalue');
    expect(stream.out).toMatch(/groq\s+ready/);
  });

  it('loads a custom OpenAI-compatible provider from foundry.config.json', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-custom-'));
    await writeFile(
      path.join(cwd, 'foundry.config.json'),
      JSON.stringify({
        providers: {
          'my-gateway': {
            kind: 'openai',
            baseUrl: 'https://llm.example.com/v1',
            apiKeyEnv: 'MY_GATEWAY_KEY',
            model: 'custom-model',
          },
        },
      }),
    );
    const listed = io(cwd);
    expect(await main(['providers'], listed)).toBe(0);
    expect(listed.out).toContain('my-gateway');
    await writeFile(
      path.join(cwd, 'spec.md'),
      '---\nprovider: my-gateway\n---\n# Hi\n\n## Requirements\n\n- Say hello.\n',
    );
    const missing = io(cwd);
    expect(await main(['run', 'spec.md'], missing)).toBe(2);
    expect(missing.err).toContain('MY_GATEWAY_KEY');
  });

  it('commits a successful patch on a local branch', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await writeFile(path.join(cwd, 'README.md'), 'base\n');
    await exec('git', ['add', 'README.md'], { cwd });
    await exec('git', ['commit', '-m', 'init'], { cwd });
    const demo = io(cwd);
    expect(await main(['demo', '--out', 'out'], demo)).toBe(0);
    const pr = io(cwd);
    expect(await main(['pr', '--out', 'out', '--local'], pr)).toBe(0);
    expect(pr.out).toContain('committed foundry/');
    const branch = (await exec('git', ['branch', '--show-current'], { cwd })).stdout.trim();
    expect(branch.startsWith('foundry/')).toBe(true);
    const greet = await readFile(path.join(cwd, 'src', 'greet.mjs'), 'utf8');
    expect(greet).toContain('export function greet');
    const committed = (
      await exec('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { cwd })
    ).stdout
      .trim()
      .split('\n');
    expect(committed).toEqual(['src/greet.mjs', 'test/greet.test.mjs']);
    expect(await readFile(path.join(cwd, 'out', 'report.md'), 'utf8')).toContain('Greeting module');
    expect((await exec('git', ['status', '--porcelain'], { cwd })).stdout).toContain('?? out/');
  });

  it('only commits patch paths with --force and leaves unrelated staged, unstaged, and untracked work intact', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-force-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await writeFile(path.join(cwd, 'staged.txt'), 'base\n');
    await writeFile(path.join(cwd, 'unstaged.txt'), 'base\n');
    await exec('git', ['add', '.'], { cwd });
    await exec('git', ['commit', '-m', 'init'], { cwd });
    expect(await main(['demo', '--out', 'out'], io(cwd))).toBe(0);
    await writeFile(path.join(cwd, 'staged.txt'), 'staged work\n');
    await exec('git', ['add', 'staged.txt'], { cwd });
    await writeFile(path.join(cwd, 'unstaged.txt'), 'unstaged work\n');
    await writeFile(path.join(cwd, 'draft.txt'), 'draft work\n');
    expect(await main(['pr', '--out', 'out', '--local', '--force'], io(cwd))).toBe(0);
    const committed = (
      await exec('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { cwd })
    ).stdout
      .trim()
      .split('\n');
    expect(committed).toEqual(['src/greet.mjs', 'test/greet.test.mjs']);
    expect((await exec('git', ['diff', '--cached', '--name-only'], { cwd })).stdout.trim()).toBe(
      'staged.txt',
    );
    const status = (await exec('git', ['status', '--porcelain'], { cwd })).stdout;
    expect(status).toContain('M  staged.txt');
    expect(status).toContain(' M unstaged.txt');
    expect(status).toContain('?? draft.txt');
    expect(status).toContain('?? out/');
    expect(await readFile(path.join(cwd, 'staged.txt'), 'utf8')).toBe('staged work\n');
    expect(await readFile(path.join(cwd, 'unstaged.txt'), 'utf8')).toBe('unstaged work\n');
    expect(await readFile(path.join(cwd, 'draft.txt'), 'utf8')).toBe('draft work\n');
  });

  it('refuses to merge preexisting work on a patch path even with --force', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-overlap-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await mkdir(path.join(cwd, 'src'));
    await writeFile(
      path.join(cwd, 'src', 'greet.mjs'),
      'export function greet() { return "base"; }\n',
    );
    await exec('git', ['add', '.'], { cwd });
    await exec('git', ['commit', '-m', 'init'], { cwd });
    expect(await main(['demo', '--base', '.', '--out', 'out'], io(cwd))).toBe(0);
    const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    const branch = (await exec('git', ['branch', '--show-current'], { cwd })).stdout.trim();
    await writeFile(
      path.join(cwd, 'src', 'greet.mjs'),
      'export function greet() { return "unrelated work"; }\n',
    );
    await exec('git', ['add', 'src/greet.mjs'], { cwd });
    const output = io(cwd);
    expect(await main(['pr', '--out', 'out', '--local', '--force'], output)).toBe(2);
    expect(output.err).toContain('patch paths have local changes');
    expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()).toBe(base);
    expect((await exec('git', ['branch', '--show-current'], { cwd })).stdout.trim()).toBe(branch);
    expect((await exec('git', ['diff', '--cached', '--name-only'], { cwd })).stdout.trim()).toBe(
      'src/greet.mjs',
    );
    expect(await readFile(path.join(cwd, 'src', 'greet.mjs'), 'utf8')).toContain('unrelated work');
  });

  it.each([
    [
      'rename',
      'diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n',
      false,
    ],
    [
      'dirty rename source',
      'diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n',
      true,
    ],
    [
      'copy',
      'diff --git a/old.txt b/new.txt\nsimilarity index 100%\ncopy from old.txt\ncopy to new.txt\n',
      false,
    ],
    [
      'dirty copy source',
      'diff --git a/old.txt b/new.txt\nsimilarity index 100%\ncopy from old.txt\ncopy to new.txt\n',
      true,
    ],
    [
      'different old and new headers',
      'diff --git a/old.txt b/new.txt\n--- a/old.txt\n+++ b/new.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n',
      false,
    ],
    [
      'quoted rename',
      'diff --git "a/old name.txt" "b/new name.txt"\nsimilarity index 100%\nrename from old name.txt\nrename to new name.txt\n',
      false,
    ],
    [
      'magic rename target',
      'diff --git a/old.txt b/:(glob)new.txt\nsimilarity index 100%\nrename from old.txt\nrename to :(glob)new.txt\n',
      false,
    ],
  ] as const)(
    'refuses unsupported %s before touching the branch or index',
    async (_label, patch, dirtySource) => {
      const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-rename-'));
      await exec('git', ['init'], { cwd });
      await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
      await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
      await writeFile(path.join(cwd, 'old.txt'), 'old\n');
      await writeFile(path.join(cwd, 'old name.txt'), 'old\n');
      await exec('git', ['add', '.'], { cwd });
      await exec('git', ['commit', '-m', 'init'], { cwd });
      const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();
      const branch = (await exec('git', ['branch', '--show-current'], { cwd })).stdout.trim();
      const branches = (await exec('git', ['branch', '--list'], { cwd })).stdout;
      await mkdir(path.join(cwd, 'out'));
      await writeFile(
        path.join(cwd, 'out', 'run.json'),
        JSON.stringify({
          id: 'synthetic',
          status: 'succeeded',
          title: 'Synthetic format control',
          patch: 'patch.diff',
        }),
      );
      await writeFile(path.join(cwd, 'out', 'patch.diff'), patch);
      if (dirtySource) {
        await writeFile(path.join(cwd, 'old.txt'), 'unrelated staged work\n');
        await exec('git', ['add', 'old.txt'], { cwd });
      }
      const before = (await exec('git', ['status', '--porcelain'], { cwd })).stdout;
      const stagedBefore = (await exec('git', ['diff', '--cached'], { cwd })).stdout;
      const output = io(cwd);
      expect(await main(['pr', '--out', 'out', '--local', '--force'], output)).toBe(2);
      expect(output.err).toContain('rename or copy');
      expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()).toBe(base);
      expect((await exec('git', ['branch', '--show-current'], { cwd })).stdout.trim()).toBe(branch);
      expect((await exec('git', ['branch', '--list'], { cwd })).stdout).toBe(branches);
      expect((await exec('git', ['status', '--porcelain'], { cwd })).stdout).toBe(before);
      expect((await exec('git', ['diff', '--cached'], { cwd })).stdout).toBe(stagedBefore);
      expect(await readFile(path.join(cwd, 'old.txt'), 'utf8')).toBe(
        dirtySource ? 'unrelated staged work\n' : 'old\n',
      );
    },
  );

  it.each([
    ['ignored existing target', '--- /dev/null\n+++ b/ignored.txt\n@@ -0,0 +1,1 @@\n+generated\n'],
    [
      'nonmatching base',
      '--- a/base.txt\n+++ b/base.txt\n@@ -1,1 +1,1 @@\n-wrong base\n+generated\n',
    ],
    ['malformed hunk', '--- a/base.txt\n+++ b/base.txt\n@@ -1,2 +1,1 @@\n-base\n+generated\n'],
    [
      'quoted ordinary path',
      'diff --git "a/old name.txt" "b/old name.txt"\n--- "a/old name.txt"\n+++ "b/old name.txt"\n@@ -1,1 +1,1 @@\n-old\n+new\n',
    ],
    [
      'magic ordinary path',
      '--- /dev/null\n+++ b/:(glob)generated.txt\n@@ -0,0 +1,1 @@\n+generated\n',
    ],
  ] as const)('rejects %s without creating a branch or staging changes', async (_label, patch) => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-preflight-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await writeFile(path.join(cwd, '.gitignore'), 'ignored.txt\n');
    await writeFile(path.join(cwd, 'base.txt'), 'base\n');
    await writeFile(path.join(cwd, 'old name.txt'), 'old\n');
    await exec('git', ['add', '.'], { cwd });
    await exec('git', ['commit', '-m', 'init'], { cwd });
    const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    const branches = (await exec('git', ['branch', '--list'], { cwd })).stdout;
    await writeFile(path.join(cwd, 'ignored.txt'), 'existing work\n');
    await mkdir(path.join(cwd, 'out'));
    await writeFile(
      path.join(cwd, 'out', 'run.json'),
      JSON.stringify({
        id: 'synthetic',
        status: 'succeeded',
        title: 'Synthetic format control',
        patch: 'patch.diff',
      }),
    );
    await writeFile(path.join(cwd, 'out', 'patch.diff'), patch);
    const before = (await exec('git', ['status', '--porcelain'], { cwd })).stdout;
    const output = io(cwd);
    expect(await main(['pr', '--out', 'out', '--local', '--force'], output)).not.toBe(0);
    expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim()).toBe(base);
    expect((await exec('git', ['branch', '--list'], { cwd })).stdout).toBe(branches);
    expect((await exec('git', ['status', '--porcelain'], { cwd })).stdout).toBe(before);
    expect((await exec('git', ['diff', '--cached'], { cwd })).stdout).toBe('');
    expect(await readFile(path.join(cwd, 'ignored.txt'), 'utf8')).toBe('existing work\n');
    expect(await readFile(path.join(cwd, 'base.txt'), 'utf8')).toBe('base\n');
  });

  it('still applies ordinary Git and Foundry add, edit and delete patches with header-like contents', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-normal-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await writeFile(path.join(cwd, 'edit.txt'), '-- old-header\n');
    await writeFile(path.join(cwd, 'remove.txt'), 'remove\n');
    await exec('git', ['add', '.'], { cwd });
    await exec('git', ['commit', '-m', 'init'], { cwd });
    await mkdir(path.join(cwd, 'out'));
    await writeFile(
      path.join(cwd, 'out', 'run.json'),
      JSON.stringify({
        id: 'synthetic',
        status: 'succeeded',
        title: 'Synthetic format control',
        patch: 'patch.diff',
      }),
    );
    await writeFile(
      path.join(cwd, 'out', 'patch.diff'),
      [
        'diff --git a/edit.txt b/edit.txt',
        '--- a/edit.txt',
        '+++ b/edit.txt',
        '@@ -1 +1 @@',
        '--- old-header',
        '+++ new-header',
        '--- a/remove.txt',
        '+++ /dev/null',
        '@@ -1,1 +0,0 @@',
        '-remove',
        '--- /dev/null',
        '+++ b/-new.txt',
        '@@ -0,0 +1,1 @@',
        '+rename from a sentence',
        '',
      ].join('\n'),
    );
    const output = io(cwd);
    expect(await main(['pr', '--out', 'out', '--local'], output)).toBe(0);
    expect(
      (
        await exec('git', ['diff-tree', '--no-commit-id', '--name-status', '-r', 'HEAD'], { cwd })
      ).stdout
        .trim()
        .split('\n'),
    ).toEqual(['A\t-new.txt', 'M\tedit.txt', 'D\tremove.txt']);
    expect(await readFile(path.join(cwd, 'edit.txt'), 'utf8')).toBe('++ new-header\n');
    expect(await readFile(path.join(cwd, '-new.txt'), 'utf8')).toBe('rename from a sentence\n');
    expect((await exec('git', ['status', '--porcelain'], { cwd })).stdout).toBe('?? out/\n');
  });

  it.each(['missing.diff', '../patch.diff', null, 3])(
    'rejects explicit unsupported run artifact %s without touching the repository',
    async (artifact) => {
      const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-artifact-'));
      await exec('git', ['init'], { cwd });
      await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
      await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
      await writeFile(path.join(cwd, 'base.txt'), 'base\n');
      await exec('git', ['add', '.'], { cwd });
      await exec('git', ['commit', '-m', 'init'], { cwd });
      const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout;
      const branches = (await exec('git', ['branch', '--list'], { cwd })).stdout;
      await mkdir(path.join(cwd, 'out'));
      const record = JSON.stringify({ id: 'synthetic', status: 'succeeded', patch: artifact });
      const patch = '--- /dev/null\n+++ b/unrelated.txt\n@@ -0,0 +1,1 @@\n+fixture\n';
      await writeFile(path.join(cwd, 'out', 'run.json'), record);
      await writeFile(path.join(cwd, 'out', 'patch.diff'), patch);
      const before = (await exec('git', ['status', '--porcelain'], { cwd })).stdout;
      const output = io(cwd);
      expect(await main(['pr', '--out', 'out', '--local', '--force'], output)).toBe(2);
      expect(output.err).toContain('run.json must refer to patch.diff');
      expect(output.out).toBe('');
      expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout).toBe(base);
      expect((await exec('git', ['branch', '--list'], { cwd })).stdout).toBe(branches);
      expect((await exec('git', ['status', '--porcelain'], { cwd })).stdout).toBe(before);
      expect(await readFile(path.join(cwd, 'out', 'run.json'), 'utf8')).toBe(record);
      expect(await readFile(path.join(cwd, 'out', 'patch.diff'), 'utf8')).toBe(patch);
      expect(await readFile(path.join(cwd, 'base.txt'), 'utf8')).toBe('base\n');
    },
  );

  it('reports a missing patch and preserves legacy omitted artifact support', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-missing-artifact-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await exec('git', ['commit', '--allow-empty', '-m', 'init'], { cwd });
    const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout;
    await mkdir(path.join(cwd, 'out'));
    await writeFile(
      path.join(cwd, 'out', 'run.json'),
      JSON.stringify({ id: 'synthetic', status: 'succeeded' }),
    );
    const missing = io(cwd);
    expect(await main(['pr', '--out', 'out', '--local'], missing)).toBe(2);
    expect(missing.err).toContain('patch.diff is missing');
    expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout).toBe(base);
    await writeFile(
      path.join(cwd, 'out', 'patch.diff'),
      '--- /dev/null\n+++ b/generated.txt\n@@ -0,0 +1,1 @@\n+fixture\n',
    );
    expect(await main(['pr', '--out', 'out', '--local'], io(cwd))).toBe(0);
    expect(await readFile(path.join(cwd, 'generated.txt'), 'utf8')).toBe('fixture\n');
  });

  it('accepts a nested custom output directory with spaces without staging its artifacts', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-space-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await exec('git', ['commit', '--allow-empty', '-m', 'init'], { cwd });
    const outputDir = 'qa runs/my run';
    expect(await main(['demo', '--out', outputDir], io(cwd))).toBe(0);
    const output = io(cwd);
    expect(await main(['pr', '--out', outputDir, '--local'], output)).toBe(0);
    expect(
      (
        await exec('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { cwd })
      ).stdout
        .trim()
        .split('\n'),
    ).toEqual(['src/greet.mjs', 'test/greet.test.mjs']);
    expect(await readFile(path.join(cwd, outputDir, 'report.md'), 'utf8')).toContain(
      'Greeting module',
    );
  });

  it('does not exempt unrelated files adjacent to a custom output directory with spaces', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-space-dirty-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    await exec('git', ['commit', '--allow-empty', '-m', 'init'], { cwd });
    const original = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout;
    const outputDir = 'qa runs/my run';
    expect(await main(['demo', '--out', outputDir], io(cwd))).toBe(0);
    await writeFile(path.join(cwd, 'qa runs', 'my run-not-output.txt'), 'unrelated\n');
    const before = (
      await exec('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd })
    ).stdout;
    const output = io(cwd);
    expect(await main(['pr', '--out', outputDir, '--local'], output)).toBe(2);
    expect(output.err).toContain('worktree is dirty');
    expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout).toBe(original);
    expect(
      (await exec('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd })).stdout,
    ).toBe(before);
  });

  it.each([false, true])(
    'does not exempt either endpoint of a staged rename crossing output boundary (inward=%s)',
    async (inward) => {
      const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-status-rename-'));
      await exec('git', ['init'], { cwd });
      await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
      await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
      const outputDir = 'qa run';
      await mkdir(path.join(cwd, outputDir));
      const inside = path.join(outputDir, 'tracked file.txt');
      const outside = 'unrelated file.txt';
      const source = inward ? outside : inside;
      const target = inward ? inside : outside;
      await writeFile(path.join(cwd, source), 'rename boundary\n');
      await exec('git', ['add', '--', source], { cwd });
      await exec('git', ['commit', '-m', 'init'], { cwd });
      const original = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout;
      expect(await main(['demo', '--out', outputDir], io(cwd))).toBe(0);
      await exec('git', ['mv', '--', source, target], { cwd });
      const before = (
        await exec('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd })
      ).stdout;
      expect(before).toContain('R  ');
      const output = io(cwd);
      expect(await main(['pr', '--out', outputDir, '--local'], output)).toBe(2);
      expect(output.err).toContain('worktree is dirty');
      expect((await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout).toBe(original);
      expect(
        (await exec('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd }))
          .stdout,
      ).toBe(before);
    },
  );

  it('exempts a staged rename entirely within the exact output directory without committing it', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-pr-status-local-'));
    await exec('git', ['init'], { cwd });
    await exec('git', ['config', 'user.name', 'Foundry Test'], { cwd });
    await exec('git', ['config', 'user.email', 'foundry@test'], { cwd });
    const outputDir = 'qa résultat';
    await mkdir(path.join(cwd, outputDir));
    const source = path.join(outputDir, 'old file.txt');
    const target = path.join(outputDir, 'new file.txt');
    await writeFile(path.join(cwd, source), 'rename boundary\n');
    await exec('git', ['add', '--', source], { cwd });
    await exec('git', ['commit', '-m', 'init'], { cwd });
    expect(await main(['demo', '--out', outputDir], io(cwd))).toBe(0);
    await exec('git', ['mv', '--', source, target], { cwd });
    const before = (
      await exec('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd })
    ).stdout;
    const staged = (await exec('git', ['diff', '--cached'], { cwd })).stdout;
    expect(before).toContain('R  ');
    const output = io(cwd);
    expect(await main(['pr', '--out', outputDir, '--local'], output)).toBe(0);
    expect(
      (
        await exec('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { cwd })
      ).stdout
        .trim()
        .split('\n'),
    ).toEqual(['src/greet.mjs', 'test/greet.test.mjs']);
    expect(
      (await exec('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd })).stdout,
    ).toBe(before);
    expect((await exec('git', ['diff', '--cached'], { cwd })).stdout).toBe(staged);
    expect(await readFile(path.join(cwd, target), 'utf8')).toBe('rename boundary\n');
  });
});
