import { CallToolResult } from '@modelcontextprotocol/server';
import { AxiosError } from 'axios';

import * as loggerModule from '../../../logging/logger.js';
import { WebMcpServer } from '../../../server.web.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { decodeConversationToken } from './cabuConversationToken.js';
import { getCabuStartConversationTool } from './cabuStartConversation.js';

const mocks = vi.hoisted(() => ({
  mockStartConversation: vi.fn(),
  mockWaitForSampling: vi.fn(),
  mockQueryDatasource: vi.fn(),
  mockQueryWorkbookConnections: vi.fn(),
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      cabuMethods: {
        startConversation: mocks.mockStartConversation,
        waitForSampling: mocks.mockWaitForSampling,
      },
      datasourcesMethods: {
        queryDatasource: mocks.mockQueryDatasource,
      },
      workbooksMethods: {
        queryWorkbookConnections: mocks.mockQueryWorkbookConnections,
      },
      siteId: 'test-site-id',
    }),
  ),
}));

vi.mock('../../../features/init.js', () => ({
  getFeatureGate: vi.fn(() => ({ isFeatureEnabled: mocks.mockIsFeatureEnabled })),
}));

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('cabuStartConversationTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockQueryDatasource.mockResolvedValue({
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Superstore',
      project: { id: 'project-1', name: 'Samples' },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should create a tool instance with correct properties', () => {
    const tool = getCabuStartConversationTool(new WebMcpServer());
    expect(tool.name).toBe('tableau-agent-start-conversation');
    expect(tool.paramsSchema).toMatchObject({
      datasourceLuid: expect.any(Object),
    });
  });

  it('starts a conversation and returns one opaque conversationToken', async () => {
    mocks.mockStartConversation.mockResolvedValue({
      conversationId: 'conversation-1',
      scope: 'tenant-123',
      datasources: [{ datasourceLuid: '11111111-1111-1111-1111-111111111111' }],
    });

    const result = await getToolResult({ datasourceLuid: '11111111-1111-1111-1111-111111111111' });

    expect(result.isError).toBe(false);
    expect(mocks.mockStartConversation).toHaveBeenCalledWith({
      dashboardDatasources: [{ datasourceLuid: '11111111-1111-1111-1111-111111111111' }],
      embedded: false,
    });

    invariant(result.content[0].type === 'text');
    const parsed = JSON.parse(result.content[0].text);
    expect(Object.keys(parsed)).toEqual(['conversationToken']);
    expect(mocks.mockWaitForSampling).not.toHaveBeenCalled();
    expect(decodeConversationToken(parsed.conversationToken)).toEqual({
      conversationId: 'conversation-1',
      scope: 'tenant-123',
      datasources: [{ datasourceLuid: '11111111-1111-1111-1111-111111111111' }],
      localization: { locale: 'en-US', language: 'en' },
      embedded: false,
    });
  });

  describe('with a workbookLuid', () => {
    const datasourceLuid = '11111111-1111-1111-1111-111111111111';
    const workbookLuid = '22222222-2222-2222-2222-222222222222';

    beforeEach(() => {
      mocks.mockQueryDatasource.mockResolvedValue({
        id: datasourceLuid,
        name: 'Superstore',
        project: { id: 'project-1', name: 'Samples' },
      });
      mocks.mockStartConversation.mockResolvedValue({
        conversationId: 'conversation-1',
        scope: 'tenant-123',
        datasources: [{ datasourceLuid, vdsDatasourceLuid: 'embedded-copy-luid' }],
      });
      mocks.mockWaitForSampling.mockResolvedValue({ status: 'complete' });
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: 'embedded-copy-luid', name: 'Superstore' } },
      ]);
    });

    it('sends the workbook and the datasource name CES matches its connection by', async () => {
      // An embedded copy of a published datasource has its own id but keeps the published name.
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: 'embedded-copy-luid', name: 'Superstore' } },
      ]);

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbookConnections).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        workbookId: workbookLuid,
      });
      expect(mocks.mockStartConversation).toHaveBeenCalledWith({
        workbookLuid,
        dashboardDatasources: [{ datasourceLuid, name: 'Superstore' }],
        embedded: false,
      });
    });

    it('looks the data source up once, for both the embedded check and the connection match', async () => {
      await getToolResult({ datasourceLuid, workbookLuid });

      expect(mocks.mockQueryDatasource).toHaveBeenCalledTimes(1);
    });

    it('matches a connection named with its project, and sends CES that name', async () => {
      // Tableau names a workbook's connection "<name> | Project : <project>" in some workbooks,
      // and CES only resolves the connection when it gets that exact name.
      mocks.mockQueryDatasource.mockResolvedValue({
        id: datasourceLuid,
        name: 'Superstore',
        project: { id: 'project-1', name: 'Sales' },
      });
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        {
          id: 'connection-1',
          datasource: { id: 'embedded-copy-luid', name: 'Superstore | Project : Sales' },
        },
      ]);

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(false);
      expect(mocks.mockStartConversation).toHaveBeenCalledWith({
        workbookLuid,
        dashboardDatasources: [{ datasourceLuid, name: 'Superstore | Project : Sales' }],
        embedded: false,
      });
    });

    it('does not match a same-named data source from another project', async () => {
      mocks.mockQueryDatasource.mockResolvedValue({
        id: datasourceLuid,
        name: 'Superstore',
        project: { id: 'project-1', name: 'Sales' },
      });
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: 'other-luid', name: 'Superstore | Project : HR' } },
      ]);

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(true);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('puts the workbookLuid in the token, so tableau-agent-ask can re-check it', async () => {
      const result = await getToolResult({ datasourceLuid, workbookLuid });

      invariant(result.content[0].type === 'text');
      const { conversationToken } = JSON.parse(result.content[0].text);
      expect(decodeConversationToken(conversationToken)).toMatchObject({
        workbookLuid,
        datasources: [{ datasourceLuid, vdsDatasourceLuid: 'embedded-copy-luid' }],
      });
    });

    it('waits for field sampling before returning, so the session outlives it', async () => {
      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(false);
      expect(mocks.mockWaitForSampling).toHaveBeenCalledWith('conversation-1', expect.any(Number));
    });

    it('does not wait when CES resolved no data source to sample', async () => {
      mocks.mockStartConversation.mockResolvedValue({
        conversationId: 'conversation-1',
        scope: 'tenant-123',
        datasources: [{ datasourceLuid, vdsDatasourceLuid: null }],
      });

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(false);
      expect(mocks.mockWaitForSampling).not.toHaveBeenCalled();
    });

    it.each([
      ['fails', () => mocks.mockWaitForSampling.mockRejectedValue(new Error('403'))],
      ['times out', () => mocks.mockWaitForSampling.mockResolvedValue({ status: 'incomplete' })],
    ])('still returns the conversation when sampling %s', async (_, arrange) => {
      arrange();

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const { conversationToken } = JSON.parse(result.content[0].text);
      expect(decodeConversationToken(conversationToken).conversationId).toBe('conversation-1');
    });

    it('returns an error and starts no conversation when the workbook does not use the datasource', async () => {
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: 'other-luid', name: 'Medicare-Claims' } },
      ]);

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('does not connect to the data source "Superstore"');
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('explains a view LUID passed as workbookLuid, and starts no conversation', async () => {
      mocks.mockQueryWorkbookConnections.mockRejectedValue(
        new AxiosError('Not Found', '404', undefined, undefined, {
          status: 404,
        } as AxiosError['response']),
      );

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(`Workbook ${workbookLuid} was not found`);
      expect(result.content[0].text).toContain("view's workbook.id");
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('returns a workbook-not-allowed error when the workbook is outside tool-scoping', async () => {
      vi.stubEnv('INCLUDE_WORKBOOK_IDS', 'some-other-workbook-luid');

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(
        `Querying the workbook with LUID ${workbookLuid} is not allowed.`,
      );
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });
  });

  describe('with an embeddedDatasourceName', () => {
    const embeddedLuid = '33333333-3333-3333-3333-333333333333';
    const workbookLuid = '22222222-2222-2222-2222-222222222222';
    const name = 'GDP by County';

    beforeEach(() => {
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: embeddedLuid, name } },
        // A data source with several connections repeats its LUID; that is not ambiguous.
        { id: 'connection-2', datasource: { id: embeddedLuid, name } },
        { id: 'connection-3', datasource: { id: 'other-luid', name: 'Other' } },
      ]);
      // As returned by CES on dev-dataplane20: the embedded LUID, with sampling under way.
      mocks.mockStartConversation.mockResolvedValue({
        conversationId: 'conversation-1',
        scope: 'tenant-123',
        datasources: [
          { datasourceLuid: embeddedLuid, vdsDatasourceLuid: embeddedLuid, datasourceName: name },
        ],
      });
      mocks.mockWaitForSampling.mockResolvedValue({ status: 'complete' });
    });

    it('sends CES the workbook and the name only, never a datasourceLuid', async () => {
      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      expect(result.isError).toBe(false);
      expect(mocks.mockStartConversation).toHaveBeenCalledWith({
        workbookLuid,
        dashboardDatasources: [{ name }],
        embedded: false,
      });
      expect(mocks.mockQueryDatasource).not.toHaveBeenCalled();
    });

    it('checks access to the embedded data source through its workbook', async () => {
      const spy = vi.spyOn(resourceAccessChecker, 'isDatasourceAllowed');
      try {
        await getToolResult({ embeddedDatasourceName: name, workbookLuid });

        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({
            datasourceLuid: embeddedLuid,
            workbookLuid,
            supportsWorkbookLuid: true,
          }),
        );
      } finally {
        spy.mockRestore();
      }
    });

    it('marks the token as embedded and keeps the workbookLuid', async () => {
      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      invariant(result.content[0].type === 'text');
      const { conversationToken } = JSON.parse(result.content[0].text);
      expect(decodeConversationToken(conversationToken)).toMatchObject({
        workbookLuid,
        embeddedDatasource: true,
        datasources: [{ datasourceLuid: embeddedLuid }],
      });
      expect(mocks.mockWaitForSampling).toHaveBeenCalled();
    });

    it('keeps business preferences in an embedded conversation token', async () => {
      const result = await getToolResult({
        embeddedDatasourceName: name,
        workbookLuid,
        businessPreferences: ['Pipe means open pipeline.'],
      });

      expect(decodeToken(result)).toMatchObject({
        embeddedDatasource: true,
        businessPreferences: ['Pipe means open pipeline.'],
      });
    });

    it('lists the workbook data source names when none matches', async () => {
      const result = await getToolResult({ embeddedDatasourceName: 'GDP', workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('GDP by County');
      expect(result.content[0].text).toContain('Other');
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('lists only the names tool-scoping allows when none matches', async () => {
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', embeddedLuid);

      const result = await getToolResult({ embeddedDatasourceName: 'GDP', workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('GDP by County');
      expect(result.content[0].text).not.toContain('Other');
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('reports a name tool-scoping excludes as unknown, without its LUID', async () => {
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', 'other-luid');

      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      // The same answer as for a name the workbook doesn't use.
      expect(result.content[0].text).toContain(`has no data source named "${name}"`);
      expect(result.content[0].text).toContain('Its data sources are: "Other".');
      expect(result.content[0].text).not.toContain(embeddedLuid);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('denies an in-scope name by name, without echoing its LUID', async () => {
      const spy = vi.spyOn(resourceAccessChecker, 'isDatasourceAllowed').mockResolvedValue({
        allowed: false,
        message: `Querying the datasource with LUID ${embeddedLuid} is not allowed.`,
      });
      try {
        const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

        expect(result.isError).toBe(true);
        invariant(result.content[0].type === 'text');
        expect(result.content[0].text).not.toContain(embeddedLuid);
        expect(result.content[0].text).toContain(name);
        expect(mocks.mockStartConversation).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('refuses a name shared by two different data sources', async () => {
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: embeddedLuid, name } },
        { id: 'connection-2', datasource: { id: 'other-luid', name } },
      ]);

      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(`more than one data source named "${name}"`);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('refuses a shared name without revealing that tool-scoping excludes one of them', async () => {
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', embeddedLuid);
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: embeddedLuid, name } },
        { id: 'connection-2', datasource: { id: 'other-luid', name } },
      ]);

      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(`can't use the data source "${name}"`);
      expect(result.content[0].text).not.toContain('more than one');
      expect(result.content[0].text).not.toContain('other-luid');
      expect(result.content[0].text).not.toContain(embeddedLuid);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('explains a workbook that was not found', async () => {
      mocks.mockQueryWorkbookConnections.mockRejectedValue(
        new AxiosError('Not Found', '404', undefined, undefined, {
          status: 404,
        } as AxiosError['response']),
      );

      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(`Workbook ${workbookLuid} was not found`);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('maps the CES gate-off error to a hint to use a published data source', async () => {
      mocks.mockStartConversation.mockRejectedValue(
        new AxiosError('Bad Request', '400', undefined, undefined, {
          status: 400,
          data: {
            errorCode: 'UNKNOWN_ERROR',
            errorMsg: '400 A vizql session is required for workbook datasources.',
          },
        } as never),
      );

      const result = await getToolResult({ embeddedDatasourceName: name, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('published');
    });
  });

  describe('argument validation', () => {
    const datasourceLuid = '11111111-1111-1111-1111-111111111111';
    const workbookLuid = '22222222-2222-2222-2222-222222222222';

    it.each([
      ['neither data source param', { workbookLuid }],
      ['both data source params', { datasourceLuid, embeddedDatasourceName: 'X', workbookLuid }],
      ['an embeddedDatasourceName without a workbookLuid', { embeddedDatasourceName: 'X' }],
    ])('rejects %s and starts no conversation', async (_, params) => {
      const result = await getToolResult(params);

      expect(result.isError).toBe(true);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('rejects an embedded data source LUID passed as datasourceLuid', async () => {
      // CES skips the row-level security scan for a datasourceLuid, so it must be a published one.
      mocks.mockQueryDatasource.mockResolvedValueOnce({
        id: datasourceLuid,
        name: 'GDP by County',
        parentType: 'Workbook',
      });

      const result = await getToolResult({ datasourceLuid, workbookLuid });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('embeddedDatasourceName');
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });
  });

  describe('a datasourceLuid whose lookup fails', () => {
    const datasourceLuid = '11111111-1111-1111-1111-111111111111';
    const httpError = (status: number): AxiosError =>
      new AxiosError(`HTTP ${status}`, `${status}`, undefined, undefined, {
        status,
      } as AxiosError['response']);

    // An unconfirmed data source could be embedded, and CES skips the row-level security scan for
    // a datasourceLuid, so it is never sent unconfirmed, with or without a workbook.
    it.each([
      ['without a workbookLuid', {}],
      ['with a workbookLuid', { workbookLuid: '22222222-2222-2222-2222-222222222222' }],
    ])('points a not-found LUID at embeddedDatasourceName %s', async (_, extraParams) => {
      mocks.mockQueryWorkbookConnections.mockResolvedValue([]);
      mocks.mockQueryDatasource.mockRejectedValue(httpError(404));

      const result = await getToolResult({ datasourceLuid, ...extraParams });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('embeddedDatasourceName');
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it.each([403, 503])('fails on a %i without a workbookLuid', async (status) => {
      mocks.mockQueryDatasource.mockRejectedValue(httpError(status));

      const result = await getToolResult({ datasourceLuid });

      expect(result.isError).toBe(true);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });
  });

  describe('with businessPreferences', () => {
    const datasourceLuid = '11111111-1111-1111-1111-111111111111';

    beforeEach(() => {
      mocks.mockStartConversation.mockResolvedValue({
        conversationId: 'conversation-1',
        scope: 'tenant-123',
        datasources: [{ datasourceLuid }],
      });
    });

    it('puts the trimmed preferences in the token for tableau-agent-ask to send', async () => {
      const result = await getToolResult({
        datasourceLuid,
        businessPreferences: [
          '  The fiscal year starts on February 1. ',
          'Pipe means open pipeline.',
        ],
      });

      expect(result.isError).toBe(false);
      // CES reads supplied preferences on each utterance, not when the conversation starts.
      expect(mocks.mockStartConversation).toHaveBeenCalledWith({
        dashboardDatasources: [{ datasourceLuid }],
        embedded: false,
      });
      // Unformatted: tableau-agent-ask adds the H1 headings just before each POST.
      expect(decodeToken(result).businessPreferences).toEqual([
        'The fiscal year starts on February 1.',
        'Pipe means open pipeline.',
      ]);
    });

    it('leaves an empty list out of the token', async () => {
      const result = await getToolResult({ datasourceLuid, businessPreferences: [] });

      expect(result.isError).toBe(false);
      expect(decodeToken(result)).not.toHaveProperty('businessPreferences');
    });

    it('logs how many preferences there are, not their text', async () => {
      await getToolResult({ datasourceLuid, businessPreferences: ['secret-sounding rule'] });

      const logged = JSON.stringify(vi.mocked(loggerModule.log).mock.calls);
      expect(logged).toContain('businessPreferenceCount');
      expect(logged).not.toContain('secret-sounding rule');
    });

    it.each([
      ['more than 50 entries', Array.from({ length: 51 }, (_, i) => `Rule ${i}`), 'at most 50'],
      ['more than 8000 characters', ['a'.repeat(4000), 'b'.repeat(4001)], 'at most 8000'],
      ['an empty entry', ['Rule', '   '], 'must not be empty'],
      ['a multi-line entry', ['Prefer fiscal year\nIt starts in February.'], 'single line'],
    ])('rejects %s and starts no conversation', async (_, businessPreferences, message) => {
      const result = await getToolResult({ datasourceLuid, businessPreferences });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(message);
      expect(mocks.mockStartConversation).not.toHaveBeenCalled();
    });

    it('accepts exactly 50 entries and 8000 characters', async () => {
      const result = await getToolResult({
        datasourceLuid,
        businessPreferences: Array.from({ length: 50 }, () => 'x'.repeat(160)),
      });

      expect(result.isError).toBe(false);
    });
  });

  it('returns a clear error when CES does not return a conversationId', async () => {
    mocks.mockStartConversation.mockResolvedValue({ scope: 'tenant-123', datasources: [] });

    const result = await getToolResult({ datasourceLuid: '11111111-1111-1111-1111-111111111111' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('conversationId');
  });

  it.each([
    ['an empty list', []],
    ['null', null],
  ])('returns a clear error when CES returns %s for datasources', async (_, datasources) => {
    mocks.mockStartConversation.mockResolvedValue({
      conversationId: 'conversation-1',
      scope: 'tenant-123',
      datasources,
    });

    const result = await getToolResult({ datasourceLuid: '11111111-1111-1111-1111-111111111111' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('did not return any data sources');
  });

  it('handles API errors gracefully', async () => {
    mocks.mockStartConversation.mockRejectedValue(new Error('CES unavailable'));

    const result = await getToolResult({ datasourceLuid: '11111111-1111-1111-1111-111111111111' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('CES unavailable');
  });

  it('maps a CES 403 to a Tableau-Agent-not-enabled error', async () => {
    mocks.mockStartConversation.mockRejectedValue(
      new AxiosError('Forbidden', '403', undefined, undefined, {
        status: 403,
        data: { errorMsg: '403 FORBIDDEN "CABU WAII functionality is disabled"' },
      } as never),
    );

    const result = await getToolResult({ datasourceLuid: '11111111-1111-1111-1111-111111111111' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Tableau Agent is not enabled for this Tableau site');
  });

  it('returns a datasource-not-allowed error and never starts a conversation when the datasource is outside tool-scoping', async () => {
    vi.stubEnv('INCLUDE_DATASOURCE_IDS', 'some-other-datasource-luid');

    const result = await getToolResult({ datasourceLuid: '11111111-1111-1111-1111-111111111111' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'Querying the datasource with LUID 11111111-1111-1111-1111-111111111111 is not allowed.',
    );
    expect(mocks.mockStartConversation).not.toHaveBeenCalled();
  });

  it.each([
    [true, true, false],
    [true, false, true],
    [false, true, true],
    [false, false, true],
  ])(
    'TABLEAU_AGENT_TOOLS_ENABLED=%s, tableau-agent-tools flag=%s → disabled=%s',
    async (tableauAgentToolsEnabled, flag, disabled) => {
      vi.stubEnv('TABLEAU_AGENT_TOOLS_ENABLED', String(tableauAgentToolsEnabled));
      mocks.mockIsFeatureEnabled.mockImplementation(
        async (featureName: string) => flag && featureName === 'tableau-agent-tools',
      );
      try {
        const tool = getCabuStartConversationTool(new WebMcpServer());
        expect(await Provider.from(tool.disabled)).toBe(disabled);
      } finally {
        vi.stubEnv('TABLEAU_AGENT_TOOLS_ENABLED', undefined);
      }
    },
  );

  it('defers to the tableau-agent-tools feature flag when TABLEAU_AGENT_TOOLS_ENABLED is unset', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);

    const tool = getCabuStartConversationTool(new WebMcpServer());
    expect(await Provider.from(tool.disabled)).toBe(false);
    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('tableau-agent-tools');
  });
});

async function getToolResult(params: any): Promise<CallToolResult> {
  const tool = getCabuStartConversationTool(new WebMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback(params, getMockRequestHandlerExtra());
}

function decodeToken(result: CallToolResult): ReturnType<typeof decodeConversationToken> {
  invariant(result.content[0].type === 'text');
  return decodeConversationToken(JSON.parse(result.content[0].text).conversationToken);
}
