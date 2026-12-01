import { turnOutput, type HarnessAdapter } from '../../src/adapters/harness-adapter.js';

export function adapterFixture(overrides: Partial<HarnessAdapter> = {}): HarnessAdapter {
  const capabilities = {
    readOnlyStrength: 'enforced', occupancyTrust: 'reported', resumeMode: 'native', cancelGuarantee: 'protocol',
  } as const;
  return {
    storeIdentity: 'temporary',
    capabilities,
    listSessions: async () => [],
    discover: async () => ({ online: true, capabilities }),
    open: async ({ nativeId, ...options }) => ({ ...options, nativeId: nativeId ?? 'new-local' }),
    applyConfig: async (session, config) => { Object.assign(session, config); },
    startTurn: async () => 'PONG',
    streamEvents: turnOutput,
    cancel: async () => {},
    close: async () => {},
    ...overrides,
  };
}
