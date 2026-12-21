import features from '../../features.json';
import { isScopeGroupingsEnabled } from './scopeGroupings.js';

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('./init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled }),
}));

describe('isScopeGroupingsEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { env: false, flag: false, expected: false },
    { env: true, flag: false, expected: true },
    { env: false, flag: true, expected: true },
    { env: true, flag: true, expected: true },
  ])(
    'is $expected when the env var is $env and the flag is $flag',
    async ({ env, flag, expected }) => {
      mocks.mockIsFeatureEnabled.mockResolvedValue(flag);

      await expect(isScopeGroupingsEnabled({ enableScopeGroupings: env })).resolves.toBe(expected);
    },
  );

  it('reads the scope-groupings flag', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(false);

    await isScopeGroupingsEnabled({ enableScopeGroupings: false });

    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('scope-groupings');
  });

  it('ships with the scope-groupings flag off', () => {
    expect((features as Record<string, boolean>)['scope-groupings']).toBe(false);
  });
});
