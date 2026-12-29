import { Config } from '../config.js';
import { isMultiTargetQueryingEnabled } from './multiTargetQuerying.js';

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('./init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled }),
}));

const external = { discovery: true, usernameClaimName: 'sub' };

function config(
  auth: Config['auth'],
  externalConfig: Config['oauth']['external'],
): Pick<Config, 'auth' | 'oauth'> {
  return { auth, oauth: { external: externalConfig } as Config['oauth'] };
}

describe('isMultiTargetQueryingEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['pat', null],
    ['oauth', null],
    ['direct-trust', external],
  ] as const)(
    'is false without external JWT auth (auth=%s) and does not consult the feature gate',
    async (auth, externalConfig) => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(true);

      await expect(isMultiTargetQueryingEnabled(config(auth, externalConfig))).resolves.toBe(false);
      expect(mocks.mockIsFeatureEnabled).not.toHaveBeenCalled();
    },
  );

  it('is false with external JWT auth and the flag off', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(false);

    await expect(isMultiTargetQueryingEnabled(config('oauth', external))).resolves.toBe(false);
    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('multi-target-querying');
  });

  it('is true with external JWT auth and the flag on', async () => {
    mocks.mockIsFeatureEnabled.mockImplementation(
      async (name: string) => name === 'multi-target-querying',
    );

    await expect(isMultiTargetQueryingEnabled(config('oauth', external))).resolves.toBe(true);
  });
});
