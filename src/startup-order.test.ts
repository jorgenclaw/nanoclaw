import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  adopted: false,
  approvalReady: false,
  releaseAdoption: undefined as (() => void) | undefined,
  routeInbound: vi.fn(),
  startChannels: vi.fn(),
  ready: vi.fn(),
}));
vi.mock('./backfill-container-configs.js', () => ({ backfillContainerConfigs: vi.fn() }));
// fork: the fork's index.ts also reads CREDENTIAL_PROXY_PORT and
// MCP_SERVER_ENABLED from config; vitest's mocks are strict about named
// exports, so the mock must define every export the module graph touches.
vi.mock('./config.js', () => ({
  CENTRAL_DB_PATH: ':memory:',
  CREDENTIAL_PROXY_PORT: 0,
  MCP_SERVER_ENABLED: false,
}));
vi.mock('./circuit-breaker.js', () => ({ enforceStartupBackoff: vi.fn(), resetCircuitBreaker: vi.fn() }));
vi.mock('./upgrade-state.js', () => ({ enforceUpgradeTripwire: vi.fn() }));
vi.mock('./db/connection.js', () => ({ initDb: async () => ({ dialect: 'sqlite' }), closeDb: vi.fn() }));
vi.mock('./db/migrations/index.js', () => ({ runMigrations: vi.fn() }));
vi.mock('./drivers/index.js', () => ({ getSessionDriver: () => ({ ensureReady: vi.fn() }) }));
vi.mock('./container-runner.js', () => ({
  adoptRunningSessions: async () => {
    expect(state.approvalReady).toBe(true);
    await new Promise<void>((resolve) => {
      state.releaseAdoption = resolve;
    });
    state.adopted = true;
  },
  abortGatewaySessionObservers: vi.fn(),
  refreshStaleGroupImages: vi.fn(async () => {}),
  resumeGatewaySessionAdmission: vi.fn(),
  stopGatewaySessionsForUnavailability: vi.fn(),
}));
vi.mock('./host-instance.js', () => ({ startHostInstanceLease: vi.fn(), stopHostInstanceLease: vi.fn() }));
vi.mock('./gateway-providers/index.js', () => ({ getGatewayProvider: () => ({}), resetGatewayProvider: vi.fn() }));
vi.mock('./gateway-availability.js', () => ({
  startGatewayAvailabilityMonitor: async () => {
    expect(state.approvalReady).toBe(true);
  },
}));
vi.mock('./gateway-approval-coordinator.js', () => ({
  startGatewayApprovalCoordinator: async (
    _provider: unknown,
    _delivery: unknown,
    _unavailable: unknown,
    options: { waitUntilReady?: boolean },
  ) => {
    expect(options.waitUntilReady).toBe(true);
    state.approvalReady = true;
  },
  stopGatewayApprovalCoordinator: vi.fn(),
}));
vi.mock('./delivery.js', () => ({
  startActiveDeliveryPoll: vi.fn(),
  startSweepDeliveryPoll: vi.fn(),
  setDeliveryAdapter: vi.fn(),
  stopDeliveryPolls: vi.fn(),
}));
vi.mock('./host-sweep.js', () => ({ startHostSweep: vi.fn(), stopHostSweep: vi.fn() }));
vi.mock('./host-lifecycle.js', () => ({ startHostModules: vi.fn(), stopHostModules: vi.fn() }));
vi.mock('./router.js', () => ({ routeInbound: state.routeInbound }));
vi.mock('./response-registry.js', () => ({ getResponseHandlers: () => [] }));
vi.mock('./channels/index.js', () => ({}));
vi.mock('./modules/index.js', () => ({}));
vi.mock('./cli/commands/index.js', () => ({}));
vi.mock('./cli/delivery-action.js', () => ({}));
vi.mock('./cli/socket-server.js', () => ({ startCliServer: state.ready, stopCliServer: vi.fn() }));
vi.mock('./log.js', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), fatal: vi.fn() } }));
vi.mock('./channels/channel-registry.js', () => ({
  createChannelDeliveryAdapter: () => ({}),
  teardownChannelAdapters: vi.fn(),
  initChannelAdapters: state.startChannels,
}));

// fork: the fork's main() runs an extra startup step (security policy, health
// monitor, credential proxy, optional MCP server) that upstream's index.ts does
// not import. The config.js mock above only provides CENTRAL_DB_PATH, so the
// real security-policy.ts would read SECURITY_POLICY_PATH === undefined and
// throw, rejecting main() and tripping the process.exit(1) in its catch. Stub
// the four fork-only modules so this test keeps covering the shared startup
// order only.
vi.mock('./security-policy.js', () => ({ loadSecurityPolicy: vi.fn() }));
vi.mock('./health.js', () => ({
  initHealthMonitor: vi.fn(),
  reportError: vi.fn(async () => {}),
  clearAlert: vi.fn(),
}));
vi.mock('./credential-proxy.js', () => ({
  startCredentialProxy: vi.fn(async () => ({})),
  getCredentialProxyHost: vi.fn(async () => '127.0.0.1'),
}));
vi.mock('./mcp-server.js', () => ({ startMcpServer: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

it('finishes adoption before a channel can route its first inbound message', async () => {
  vi.spyOn(process, 'on').mockReturnValue(process);
  state.routeInbound.mockImplementation(async () => {
    expect(state.adopted).toBe(true);
  });
  state.startChannels.mockImplementation(async (setup) => {
    setup({ channelType: 'fixture' }).onInbound('chat', null, {
      id: 'message',
      kind: 'text',
      content: 'hello',
      timestamp: new Date().toISOString(),
    });
  });
  await import('./index.js');
  await vi.waitFor(() => expect(state.releaseAdoption).toBeDefined());
  expect(state.routeInbound).not.toHaveBeenCalled();
  state.releaseAdoption!();
  await vi.waitFor(() => expect(state.ready).toHaveBeenCalled());
  expect(state.routeInbound).toHaveBeenCalledOnce();
});
