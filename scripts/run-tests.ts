import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const testArgs = args.length ? args : ['dist/test/*.test.js'];
const result = spawnSync(process.execPath, ['--test', ...testArgs], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
