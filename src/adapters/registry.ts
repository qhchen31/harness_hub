export type Harness = 'codex' | 'agy' | 'dsh';
export type Caller = Harness | 'claude';

export const harnesses: readonly Harness[] = process.platform === 'linux' ? ['agy', 'codex'] : ['agy', 'dsh', 'codex'];

export function isHarness(value: unknown): value is Harness {
  return harnesses.includes(value as Harness);
}

export function isCaller(value: unknown): value is Caller {
  return isHarness(value) || (process.platform === 'linux' && value === 'claude');
}
