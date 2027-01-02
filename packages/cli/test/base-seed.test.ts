import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readBaseFiles } from '../src/disk.js';
import { main } from '../src/main.js';

async function fixture() {
  const cwd = await mkdtemp(path.join(tmpdir(), 'foundry-base-'));
  const base = path.join(cwd, 'base');
  const outside = path.join(cwd, 'outside');
  for (const dir of ['src', '.private', 'node_modules', 'Node_Modules']) {
    await mkdir(path.join(base, dir), { recursive: true });
  }
  await mkdir(path.join(outside, 'nested'), { recursive: true });
  await writeFile(path.join(base, 'src/greet.mjs'), '// normal\n');
  await writeFile(path.join(base, '.private/record.txt'), 'fictional-hidden\n');
  await writeFile(path.join(base, 'node_modules/record.txt'), 'fictional-dependency\n');
  await writeFile(path.join(base, 'Node_Modules/record.txt'), 'fictional-dependency\n');
  await writeFile(path.join(outside, 'greet.mjs'), '// fictional-outside\n');
  await writeFile(path.join(outside, 'nested/record.txt'), 'fictional-outside-nested\n');
  await symlink(outside, path.join(base, 'linked'));
  await symlink(path.join(outside, 'greet.mjs'), path.join(base, 'leaf.mjs'));
  await symlink(outside, path.join(cwd, 'base-link'));
  return { cwd, base };
}

describe('base seeding containment', () => {
  it('skips ignored and linked components even for exact scopes', async () => {
    const { base } = await fixture();
    expect([
      ...(await readBaseFiles(base, [
        'src/greet.mjs',
        'linked/greet.mjs',
        'leaf.mjs',
        '.private/record.txt',
        'node_modules/record.txt',
        'Node_Modules/record.txt',
      ])),
    ]).toEqual([['src/greet.mjs', '// normal\n']]);
  });

  it('skips ignored and linked tree prefixes, including linked ancestors', async () => {
    const { base } = await fixture();
    expect([
      ...(await readBaseFiles(base, [
        'linked/nested/**',
        '.private/**',
        'node_modules/**',
        'Node_Modules/**',
        'src/**',
      ])),
    ]).toEqual([['src/greet.mjs', '// normal\n']]);
  });

  it('does not seed an explicitly linked base root', async () => {
    const { cwd } = await fixture();
    expect([...(await readBaseFiles(path.join(cwd, 'base-link'), ['greet.mjs']))]).toEqual([]);
  });

  it('does not include a linked ancestor file in the actual mock CLI patch', async () => {
    const { cwd } = await fixture();
    await mkdir(path.join(cwd, 'linked-base'));
    await symlink(path.join(cwd, 'outside'), path.join(cwd, 'linked-base/src'));
    const code = await main(['demo', '--base', 'linked-base', '--out', 'out'], {
      cwd,
      env: {},
      stdout: () => {},
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(await readFile(path.join(cwd, 'out/patch.diff'), 'utf8')).not.toContain(
      'fictional-outside',
    );
    expect(await readFile(path.join(cwd, 'outside/greet.mjs'), 'utf8')).toBe(
      '// fictional-outside\n',
    );
  });
});
