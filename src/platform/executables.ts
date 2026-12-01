import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

export function isExecutable(candidate: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function pathExecutables(name: string): string[] {
  return (process.env.PATH ?? '').split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry)).map((entry) => path.join(entry, name));
}
