import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { requestWebToken } from './control.js';

try {
  const { values } = parseArgs({ options: { runtime: { type: 'string' } } });
  const directory = values.runtime ?? path.join(homedir(), '.multi-harness-hub');
  if (!existsSync(directory)) throw new Error('No running Daemon. Connect a harness first.');
  const { url, token } = await requestWebToken(realpathSync.native(directory));
  process.stdout.write(`${url}\n${token}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Web token unavailable'}\n`);
  process.exitCode = 1;
}
