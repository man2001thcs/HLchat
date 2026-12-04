import { readdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { launch, root, withServer } from './environment.mjs';
import { seedPreview, seedR1 } from './seed.mjs';

try {
  const { values: { target, group } } = parseArgs({
    options: { target: { type: 'string', default: 'rust' }, group: { type: 'string', default: 'all' } },
  });
  if (target !== 'rust' || !['r1', 'r2', 'r3', 'all'].includes(group)) {
    throw new Error('Usage: node contract/run.mjs [--target rust] [--group r1|r2|r3|all]');
  }
  const directory = join(root, 'contract/tests');
  const groups = group === 'all' ? ['r1', 'r2', 'r3'] : [group];
  const entries = (await readdir(directory)).sort();
  process.exitCode = await withServer(async ({ testEnv, signal, database, directory: storage, restartServer, withoutDatabase }) => {
    if (groups.includes('r1')) {
      testEnv.CONTRACT_R1_FIXTURE = await seedR1(database, storage, testEnv.CONTRACT_JWT_SECRET);
      await restartServer();
    }
    if (groups.includes('r3')) testEnv.CONTRACT_PREVIEW_URL = await seedPreview(database);
    let status = 0;
    async function runTests(files) {
      const tests = launch(process.execPath, ['--test', '--test-concurrency=1', ...files.map(file => join(directory, file))], {
        cwd: root, stdio: 'inherit', env: { PATH: process.env.PATH, ...testEnv },
      });
      const stop = () => void tests.stop();
      signal.addEventListener('abort', stop, { once: true });
      try { if (await tests.done) status = 1; }
      finally { signal.removeEventListener('abort', stop); }
    }
    for (const name of groups) {
      signal.throwIfAborted();
      const files = entries.filter(file => file.startsWith(name + '-') && file.endsWith('.test.mjs'));
      if (!files.length) throw new Error('No tests for ' + name);
      console.log('\nContract group ' + name);
      await runTests(files);
      if (name === 'r1') {
        signal.throwIfAborted();
        await withoutDatabase(() => runTests(['readiness-outage.test.mjs']));
      }
    }
    return status;
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
