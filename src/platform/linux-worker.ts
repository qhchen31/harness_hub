import { writeFileSync } from 'node:fs';
import path from 'node:path';

const [group, executable, ...args] = process.argv.slice(2);
if (!group || !executable || !process.execve) throw new Error('Linux worker bootstrap requires Node 26 and a cgroup');
writeFileSync(path.join(group, 'cgroup.procs'), '0');
process.execve(executable, [executable, ...args], process.env);
