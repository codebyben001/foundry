import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Existing-only release input baseline. Changing any of these requires a separate
// resource/schema/command review, not a documentation release or an ID writer.
const reviewed = new Map([
  ['wrangler.jsonc', 'e668e0a7c0a20b5426328e4da2bcde05368d2103ec4c0a781bdb29e680f285e1'],
  ['pnpm-lock.yaml', '7aab764bdd9b8997411526cd9a335ab2b5c40d13efcc90303d1f23765b29f585'],
  ['migrations/0001_init.sql', 'c3ce71d0578bcd3fc0b983f9421f0d9d243fe0c4c760b7b41fe3b374c23155bf'],
  [
    'migrations/0002_fixture.sql',
    '1345028308a1a74c47553b7ef0bdff42f32cc605c3b76fbfb838ef2f290f8e06',
  ],
]);

function checkDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error('release inputs must be in real checkout directories');
  }
}

function digestFile(path) {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error('release inputs must be regular, nonlinked files');
    }
    return createHash('sha256').update(readFileSync(descriptor)).digest('hex');
  } finally {
    closeSync(descriptor);
  }
}

function verifyInputs(root) {
  checkDirectory(root);
  const directory = join(root, 'migrations');
  checkDirectory(directory);
  const migrations = readdirSync(directory).sort();
  const expected = [...reviewed.keys()]
    .filter((name) => name.startsWith('migrations/'))
    .map((name) => name.slice('migrations/'.length))
    .sort();
  if (JSON.stringify(migrations) !== JSON.stringify(expected)) {
    throw new Error('the migration file set differs from the reviewed baseline');
  }
  for (const [file, hash] of reviewed) {
    if (digestFile(join(root, file)) !== hash) {
      throw new Error(`${file} differs from the reviewed baseline`);
    }
  }
}

try {
  const args = process.argv.slice(2);
  const refuseDeploy = args.length === 1 && args[0] === '--refuse-deploy';
  if (args.length && !refuseDeploy) throw new Error('unsupported preflight option');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  verifyInputs(root);
  console.log('Reviewed Worker configuration, migration files and dependency lock match.');
  if (refuseDeploy) {
    throw new Error('production deployment requires separate provider and owner approval');
  }
  console.log('Offline check only; no provider access, setup, deploy or migration was performed.');
} catch (error) {
  console.error(`Foundry release preflight stopped: ${error.message}`);
  process.exitCode = 1;
}
