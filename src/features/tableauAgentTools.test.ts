import { isTableauAgentToolsEnabled } from './tableauAgentTools.js';

const mocks = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('./init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled }),
}));

const cases = [undefined, false, true].flatMap((env) =>
  [false, true].map((flag) => ({ env, flag, expected: flag && (env ?? true) })),
);

describe('isTableauAgentToolsEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(cases)(
    'TABLEAU_AGENT_TOOLS_ENABLED=$env, tableau-agent-tools flag=$flag → $expected',
    async ({ env, flag, expected }) => {
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (name: string) => name === 'tableau-agent-tools' && flag,
      );

      await expect(isTableauAgentToolsEnabled({ tableauAgentToolsEnabled: env })).resolves.toBe(
        expected,
      );
    },
  );

  it('does not let TABLEAU_AGENT_TOOLS_ENABLED=true turn the tools on without the flag', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(false);

    await expect(isTableauAgentToolsEnabled({ tableauAgentToolsEnabled: true })).resolves.toBe(
      false,
    );
    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('tableau-agent-tools');
  });
});
