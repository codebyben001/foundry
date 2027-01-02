import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { FoundryError, assertSafeRelativePath } from '@foundry/core';

export interface RunRecord {
  id: string;
  status: string;
  title: string;
  patch: string;
}

export async function openPullRequest(input: {
  cwd: string;
  outDir: string;
  title?: string;
  local: boolean;
  draft: boolean;
  force: boolean;
  stdout: (text: string) => void;
}): Promise<number> {
  const record = await readRunRecord(input.outDir);
  if (record.status !== 'succeeded' && !input.force) {
    throw new FoundryError(
      'refusing to open a pull request for a run that did not succeed',
      'usage',
    );
  }
  const patchFile = path.join(input.outDir, record.patch);
  const patch = await readFile(patchFile, 'utf8').catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new FoundryError('patch.diff is missing; use the complete run directory', 'usage');
    }
    throw error;
  });
  if (!patch.trim()) throw new FoundryError('patch.diff is empty', 'usage');
  assertPatchPaths(patch);
  const repoRoot = (await git(input.cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  // Porcelain paths are repository-root-relative, even when called from a
  // subdirectory. Resolve the caller's output path against its physical cwd.
  const outDir = path.resolve(await realpath(input.cwd), path.relative(input.cwd, input.outDir));
  const dirty = dirtyOutsideRun(
    await git(input.cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    repoRoot,
    outDir,
  );
  if (dirty && !input.force) {
    throw new FoundryError('worktree is dirty; commit or stash first, or pass --force', 'usage');
  }
  // Ask Git which paths the patch actually changes, rather than staging the
  // whole worktree (which includes custom run output directories).
  const patchPaths = (await git(input.cwd, ['apply', '--numstat', '-z', patchFile]))
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const match = /^\d+\t\d+\t(.+)$/.exec(entry);
      if (!match?.[1]) throw new FoundryError('unsupported patch entry', 'usage');
      return assertSafeRelativePath(match[1]);
    });
  if (patchPaths.length === 0) throw new FoundryError('patch has no changed paths', 'usage');
  if (await git(input.cwd, ['status', '--porcelain=v1', '-z', '--', ...patchPaths])) {
    throw new FoundryError('patch paths have local changes; commit or stash them first', 'usage');
  }
  // Verify Git can apply the exact patch to the index and worktree before
  // creating a branch. This also catches ignored existing target files.
  await git(input.cwd, ['apply', '--check', '--index', '--whitespace=nowarn', patchFile]);
  const branch = `foundry/${record.id.slice(0, 8)}`;
  const title = input.title?.trim() || record.title || 'Foundry patch';
  if (input.local) {
    input.stdout(`would open ${branch}: ${title}\n`);
  }
  await git(input.cwd, ['checkout', '-b', branch]);
  await gitApply(input.cwd, patchFile);
  await git(input.cwd, [
    '-c',
    'user.name=Foundry',
    '-c',
    'user.email=foundry@local',
    'commit',
    '--only',
    '-m',
    title,
    '--',
    ...patchPaths,
  ]);
  if (input.local) {
    input.stdout(`committed ${branch}\n`);
    return 0;
  }
  const remote = (await git(input.cwd, ['remote'])).trim();
  if (!remote.split('\n').includes('origin')) {
    input.stdout(`committed ${branch}; no origin remote, so no pull request was opened\n`);
    return 0;
  }
  await git(input.cwd, ['push', '-u', 'origin', 'HEAD']);
  const ghArgs = ['pr', 'create', '--title', title, '--body', prBody(record)];
  if (input.draft) ghArgs.push('--draft');
  const created = await run('gh', ghArgs, input.cwd);
  input.stdout(created.stdout || `opened pull request for ${branch}\n`);
  return 0;
}

async function readRunRecord(outDir: string): Promise<RunRecord> {
  try {
    const raw = JSON.parse(await readFile(path.join(outDir, 'run.json'), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') throw new Error('bad record');
    const body = raw as Record<string, unknown>;
    if (typeof body.id !== 'string' || typeof body.status !== 'string') {
      throw new FoundryError('run.json is missing id or status', 'usage');
    }
    if ('patch' in body && body.patch !== 'patch.diff') {
      throw new FoundryError('run.json must refer to patch.diff', 'usage');
    }
    return {
      id: body.id,
      status: body.status,
      title: typeof body.title === 'string' ? body.title : 'Foundry patch',
      patch: 'patch.diff',
    };
  } catch (error) {
    if (error instanceof FoundryError) throw error;
    throw new FoundryError('run.json is missing; pass --out for a finished run', 'usage');
  }
}

export function dirtyOutsideRun(porcelain: string, repoRoot: string, outDir: string): boolean {
  const ignored = [path.resolve(outDir), path.resolve(repoRoot, '.foundry')];
  const records = porcelain.split('\0');
  if (records.pop() !== '') return true;

  const inside = (filePath: string): boolean => {
    // Invalid UTF-8 cannot be reliably matched to an exact output path.
    if (!filePath || filePath.includes('\uFFFD') || path.isAbsolute(filePath)) return false;
    const abs = path.resolve(repoRoot, filePath);
    return ignored.some((root) => abs === root || abs.startsWith(`${root}${path.sep}`));
  };
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? '';
    if (record[2] !== ' ' || !inside(record.slice(3))) return true;
    const status = record.slice(0, 2);
    // In -z porcelain, a rename/copy emits the destination in the status
    // record, then a separate NUL-terminated source path. Both must be local
    // run output to exempt the operation.
    if (status.includes('R') || status.includes('C')) {
      index += 1;
      if (!inside(records[index] ?? '')) return true;
    }
  }
  return false;
}

export function assertPatchPaths(patch: string): void {
  const lines = patch.split('\n').map((line) => line.replace(/\r$/, ''));
  // Extended rename/copy metadata is never present in a Foundry patch.
  // Git's numstat reports only the destination for these two-path edits.
  if (lines.some((line) => /^(?:rename|copy) (?:from|to) /.test(line))) {
    throw new FoundryError('patch must not rename or copy files', 'usage');
  }
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const [index, line] of lines.entries()) {
    // Hunk contents can themselves look like file headers. Count actual
    // hunk lines so removed/added text is not mistaken for Git metadata.
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line === '\\ No newline at end of file') continue;
      if (line === '' || line.startsWith(' ')) {
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (line.startsWith('-')) oldRemaining -= 1;
      else if (line.startsWith('+')) newRemaining -= 1;
      else throw new FoundryError('patch hunk line is invalid', 'usage');
      if (oldRemaining < 0 || newRemaining < 0)
        throw new FoundryError('patch hunk counts are invalid', 'usage');
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldRemaining = Number(hunk[1] ?? 1);
      newRemaining = Number(hunk[2] ?? 1);
      if (!Number.isSafeInteger(oldRemaining) || !Number.isSafeInteger(newRemaining))
        throw new FoundryError('patch hunk counts are invalid', 'usage');
      continue;
    }
    const filePath = patchHeaderPath(line);
    if (!filePath) continue;
    if (filePath !== '/dev/null') assertSafeRelativePath(filePath);
    if (line.startsWith('--- ')) {
      const next = lines[index + 1] ?? '';
      const destination = next.startsWith('+++ ') ? patchHeaderPath(next) : undefined;
      // Git can also apply a two-path edit without explicit rename metadata.
      if (
        destination &&
        filePath !== '/dev/null' &&
        destination !== '/dev/null' &&
        destination !== filePath
      ) {
        throw new FoundryError('patch must not rename or copy files', 'usage');
      }
    }
  }
  if (oldRemaining !== 0 || newRemaining !== 0)
    throw new FoundryError('patch hunk is incomplete', 'usage');
}

function patchHeaderPath(line: string): string | undefined {
  return /^(?:---|\+\+\+) (?:[ab]\/)?(.+)$/.exec(line)?.[1];
}

function prBody(record: RunRecord): string {
  return [
    `Foundry run \`${record.id}\` produced this patch.`,
    '',
    'Review the diff and the spec before merging.',
  ].join('\n');
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await run('git', args, cwd);
  return result.stdout;
}

async function gitApply(cwd: string, patchFile: string): Promise<void> {
  await run('git', ['apply', '--index', '--whitespace=nowarn', patchFile], cwd);
}

function run(
  file: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      reject(
        new FoundryError(
          file === 'gh' ? 'gh is not available to open the pull request' : error.message,
          'usage',
        ),
      );
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new FoundryError((stderr || stdout || `${file} exited ${code}`).trim(), 'usage'));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}
