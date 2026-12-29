import { CallToolResult } from '@modelcontextprotocol/server';
import { AxiosError } from 'axios';

import * as loggerModule from '../../../logging/logger.js';
import { notifier } from '../../../logging/notification.js';
import { WebMcpServer } from '../../../server.web.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getCabuAskTool } from './cabuAsk.js';
import { decodeConversationToken, encodeConversationToken } from './cabuConversationToken.js';

const mocks = vi.hoisted(() => ({
  deadline: 1_000_000,
  mockAskUtterance: vi.fn(),
  mockStreamUtterance: vi.fn(),
  mockQueryDatasource: vi.fn(),
  mockQueryWorkbookConnections: vi.fn(),
  mockIsFeatureEnabled: vi.fn(),
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      cabuMethods: {
        newDeadline: () => mocks.deadline,
        askUtterance: mocks.mockAskUtterance,
        streamUtterance: mocks.mockStreamUtterance,
      },
      datasourcesMethods: { queryDatasource: mocks.mockQueryDatasource },
      workbooksMethods: { queryWorkbookConnections: mocks.mockQueryWorkbookConnections },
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

const VALID_TOKEN = encodeConversationToken({
  conversationId: 'conversation-1',
  scope: 'tenant-123',
  datasources: [{ datasourceLuid: '11111111-1111-1111-1111-111111111111' }],
  localization: { locale: 'en-US', language: 'en' },
  embedded: false,
});

describe('cabuAskTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should create a tool instance with correct properties', () => {
    const tool = getCabuAskTool(new WebMcpServer());
    expect(tool.name).toBe('tableau-agent-ask');
    expect(tool.paramsSchema).toMatchObject({
      conversationToken: expect.any(Object),
      question: expect.any(Object),
    });
    expect(tool.paramsSchema).not.toHaveProperty('parentLuid');
  });

  it('returns a clear error when conversationToken is invalid or corrupted', async () => {
    const result = await getToolResult({
      conversationToken: 'not-a-valid-token',
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toMatch(/conversationToken.*invalid|corrupt/i);
    expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
  });

  it('asks a question and returns the assembled answer, passing the conversationId and fields decoded from the token', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: {
        node: 'response',
        response: 'Sales were highest in the West region.',
        chatLuid: 'aaaaaaaa-1111-2222-3333-444444444444',
      },
    });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'Which region had the highest sales?',
    });

    expect(result.isError).toBe(false);
    expect(mocks.mockAskUtterance).toHaveBeenCalledWith(
      'conversation-1',
      {
        utterance: { content: 'Which region had the highest sales?', source: 'user' },
        localization: { locale: 'en-US', language: 'en' },
        scope: 'tenant-123',
        datasources: [{ datasourceLuid: '11111111-1111-1111-1111-111111111111' }],
        parentLuid: undefined,
        embedded: false,
      },
      mocks.deadline,
    );
    // The POST and the stream share one deadline.
    expect(mocks.mockStreamUtterance).toHaveBeenCalledWith('conversation-1', 'utterance-1', {
      deadline: mocks.deadline,
      onEvent: expect.any(Function),
    });

    invariant(result.content[0].type === 'text');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.response).toBe('Sales were highest in the West region.');
    expect(parsed).not.toHaveProperty('nextParentLuid');
    expect(decodeConversationToken(parsed.conversationToken)).toEqual({
      ...decodeConversationToken(VALID_TOKEN),
      parentLuid: 'aaaaaaaa-1111-2222-3333-444444444444',
    });
  });

  it("sends the token's parentLuid, and keeps it when the answer has no chatLuid", async () => {
    const warn = vi.spyOn(loggerModule, 'log');
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-2' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: { node: 'response', response: 'In the West region, sales were $400,000.' },
    });
    const token = encodeConversationToken({
      ...decodeConversationToken(VALID_TOKEN),
      parentLuid: 'aaaaaaaa-1111-2222-3333-444444444444',
    });

    const result = await getToolResult({
      conversationToken: token,
      question: 'Now just the West region.',
    });

    expect(mocks.mockAskUtterance).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({ parentLuid: 'aaaaaaaa-1111-2222-3333-444444444444' }),
      mocks.deadline,
    );
    invariant(result.content[0].type === 'text');
    const parsed = JSON.parse(result.content[0].text);
    expect(decodeConversationToken(parsed.conversationToken).parentLuid).toBe(
      'aaaaaaaa-1111-2222-3333-444444444444',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        message: 'Tableau Agent returned an answer without a chatLuid',
      }),
    );
  });

  it("sends the token's businessPreferences on every turn and keeps them in the next token", async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-2' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: { node: 'response', response: 'Open pipe was $2M.', chatLuid: 'chat-2' },
    });
    const businessPreferences = [
      'The fiscal year starts on February 1.',
      'Pipe means open pipeline.',
    ];
    const token = tokenWithPreferences(businessPreferences);

    const result = await getToolResult({ conversationToken: token, question: 'Open pipe in Q4?' });

    // CES parses them as a workbook's BusinessPreferences.md, where each preference is an H1 block.
    expect(mocks.mockAskUtterance).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({
        businessPreferences:
          '# The fiscal year starts on February 1.\n\n# Pipe means open pipeline.',
      }),
      mocks.deadline,
    );
    invariant(result.content[0].type === 'text');
    const parsed = JSON.parse(result.content[0].text);
    expect(decodeConversationToken(parsed.conversationToken).businessPreferences).toEqual(
      businessPreferences,
    );
  });

  // The token is unsigned: a caller can edit it between turns to get past start's checks.
  it.each([
    ['more than 50 entries', Array.from({ length: 51 }, (_, i) => `Rule ${i}`), 'at most 50'],
    ['a rule over 8000 characters', ['a'.repeat(8001)], 'at most 8000'],
    ['a multi-line entry', ['Rule\n# Another heading'], 'single line'],
  ])(
    'rejects a token whose businessPreferences have %s before contacting CES',
    async (_, businessPreferences, message) => {
      const result = await getToolResult({
        conversationToken: tokenWithPreferences(businessPreferences),
        question: 'Open pipe in Q4?',
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(message);
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
      expect(mocks.mockStreamUtterance).not.toHaveBeenCalled();
    },
  );

  it('keeps the preferences and the token out of the tool log and notification', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: { node: 'response', response: 'ok', chatLuid: 'chat-1' },
    });
    const notifySpy = vi.spyOn(notifier, 'debug').mockResolvedValue(undefined);
    const rule = 'secret-sounding rule';
    const token = tokenWithPreferences([rule]);

    await getToolResult({ conversationToken: token, question: 'Total sales?' });

    // CES still gets the rule.
    expect(mocks.mockAskUtterance.mock.calls[0][1].businessPreferences).toBe(`# ${rule}`);
    const logged = JSON.stringify([vi.mocked(loggerModule.log).mock.calls, notifySpy.mock.calls]);
    expect(logged).toContain('tableau-agent-ask');
    expect(logged).not.toContain(rule);
    expect(logged).not.toContain(token);
    notifySpy.mockRestore();
  });

  it('sends no businessPreferences when the token has none', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: { node: 'response', response: 'ok' },
    });

    await getToolResult({ conversationToken: VALID_TOKEN, question: 'Total sales?' });

    expect(mocks.mockAskUtterance.mock.calls[0][1].businessPreferences).toBeUndefined();
  });

  describe('progress notifications', () => {
    beforeEach(() => {
      mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
      mocks.mockStreamUtterance.mockImplementation(async (_c, _u, { onEvent }) => {
        for (const name of [
          'traceId',
          'classification_complete',
          'reasoning_complete',
          'action_complete',
          'response_complete',
          'complete',
        ]) {
          onEvent(name);
        }
        return { status: 'complete', responseComplete: { node: 'response', response: 'ok' } };
      });
    });

    it('sends one progress notification per Tableau Agent milestone when the client asks for progress', async () => {
      const extra = getMockRequestHandlerExtra({ _meta: { progressToken: 'progress-1' } });

      const result = await getToolResult({ conversationToken: VALID_TOKEN, question: 'q' }, extra);

      expect(result.isError).toBe(false);
      expect(vi.mocked(extra.sendNotification).mock.calls.map(([n]) => n)).toEqual([
        {
          method: 'notifications/progress',
          params: {
            progressToken: 'progress-1',
            progress: 1,
            message: 'Tableau Agent classified the question',
          },
        },
        {
          method: 'notifications/progress',
          params: {
            progressToken: 'progress-1',
            progress: 2,
            message: 'Tableau Agent finished reasoning',
          },
        },
        {
          method: 'notifications/progress',
          params: {
            progressToken: 'progress-1',
            progress: 3,
            message: 'Tableau Agent queried the data',
          },
        },
      ]);
    });

    it('sends none without a progressToken', async () => {
      const extra = getMockRequestHandlerExtra();

      await getToolResult({ conversationToken: VALID_TOKEN, question: 'q' }, extra);

      expect(extra.sendNotification).not.toHaveBeenCalled();
    });

    it('still answers when a progress notification fails', async () => {
      const extra = getMockRequestHandlerExtra({
        _meta: { progressToken: 'progress-1' },
        sendNotification: vi.fn().mockRejectedValue(new Error('client gone')),
      });

      const result = await getToolResult({ conversationToken: VALID_TOKEN, question: 'q' }, extra);

      expect(result.isError).toBe(false);
      expect(loggerModule.log).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'tableau-agent-ask progress notification failed' }),
      );
    });
  });

  it('maps a stream error event to a clear error', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'error',
      error: { error_code: 'WAII_TIMEOUT', error_details: 'The model timed out.' },
    });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('WAII_TIMEOUT');
    expect(result.content[0].text).toContain('The model timed out.');
  });

  it.each([
    ['the utterance POST', 'ask'],
    ['the stream GET', 'stream'],
  ])('maps a CES 403 on %s to a Tableau-Agent-not-enabled error', async (_label, failingCall) => {
    const forbidden = new AxiosError('Forbidden', '403', undefined, undefined, {
      status: 403,
      data: { errorMsg: '403 FORBIDDEN "CABU WAII functionality is disabled"' },
    } as never);
    if (failingCall === 'ask') {
      mocks.mockAskUtterance.mockRejectedValue(forbidden);
    } else {
      mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
      mocks.mockStreamUtterance.mockRejectedValue(forbidden);
    }

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Tableau Agent is not enabled for this Tableau site');
  });

  it.each([
    [403, 'Tableau Agent refused the request (HTTP 403)'],
    [404, 'Start a new one with tableau-agent-start-conversation'],
    [429, 'Tableau Agent is busy'],
  ])('maps a CES %i on ask to a recovery message', async (status, expected) => {
    mocks.mockAskUtterance.mockRejectedValue(
      new AxiosError('failed', String(status), undefined, undefined, { status } as never),
    );

    const result = await getToolResult({ conversationToken: VALID_TOKEN, question: 'q' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(expected);
  });

  it('tells the client to start a new conversation when CES says the conversationId is invalid', async () => {
    // CES's real response to an unknown or expired conversation.
    mocks.mockAskUtterance.mockRejectedValue(
      new AxiosError('failed', '400', undefined, undefined, {
        status: 400,
        data: { errorMsg: '400 Invalid conversationId', errorCode: 'UNKNOWN_ERROR' },
      } as never),
    );

    const result = await getToolResult({ conversationToken: VALID_TOKEN, question: 'q' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'Start a new one with tableau-agent-start-conversation',
    );
  });

  it('does not treat a non-403 CES failure as Tableau Agent being disabled', async () => {
    mocks.mockAskUtterance.mockRejectedValue(
      new AxiosError('Server error', '500', undefined, undefined, { status: 500 } as never),
    );

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).not.toContain('Tableau Agent is not enabled');
  });

  it('maps an incomplete stream (no terminal event) to a clear error', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({ status: 'incomplete' });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Do not retry automatically');
  });

  it('maps a response_complete event carrying an error_code to a clear error, even on a complete stream', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: {
        node: 'response',
        error_code: 'WAII_NO_DATA',
        error_details: 'No data matched the question.',
      },
    });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('WAII_NO_DATA');
  });

  it.each([
    [
      'a stream error event',
      { status: 'error', error: { error_code: 'WORKBOOK_RLS_BLOCKED_ERROR' } },
    ],
    [
      'a response_complete error_code',
      {
        status: 'complete',
        responseComplete: { node: 'response', error_code: 'WORKBOOK_RLS_BLOCKED_ERROR' },
      },
    ],
  ])('maps a row-level security block in %s to a clear error', async (_, streamResult) => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue(streamResult);

    const result = await getToolResult({ conversationToken: VALID_TOKEN, question: 'q' });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('row-level security');
  });

  it('returns an error, not an empty success, when a complete stream carries no answer', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({ status: 'complete' });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toMatch(/completed without an answer/);
  });

  it('treats explicit nulls in the answer as absent', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
    mocks.mockStreamUtterance.mockResolvedValue({
      status: 'complete',
      responseComplete: {
        node: 'response',
        response: 'Total sales were $2.3M.',
        datatables: null,
        dataDetails: null,
        error_code: null,
      },
    });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      response: 'Total sales were $2.3M.',
      conversationToken: expect.any(String),
    });
  });

  it('returns a clear error when CES sends an explicit null utteranceId', async () => {
    mocks.mockAskUtterance.mockResolvedValue({ utteranceId: null, b3TraceId: null });

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toMatch(/did not return an utteranceId/);
    expect(mocks.mockStreamUtterance).not.toHaveBeenCalled();
  });

  describe('re-checking the token', () => {
    const datasourceLuid = '11111111-1111-1111-1111-111111111111';
    const workbookLuid = '22222222-2222-2222-2222-222222222222';
    const tokenWith = (fields: Partial<Parameters<typeof encodeConversationToken>[0]>): string =>
      encodeConversationToken({
        conversationId: 'conversation-1',
        scope: 'tenant-123',
        datasources: [{ datasourceLuid }],
        localization: { locale: 'en-US', language: 'en' },
        embedded: false,
        ...fields,
      });

    beforeEach(() => {
      mocks.mockAskUtterance.mockResolvedValue({ utteranceId: 'utterance-1' });
      mocks.mockStreamUtterance.mockResolvedValue({
        status: 'complete',
        responseComplete: { node: 'response', response: 'ok' },
      });
      mocks.mockQueryDatasource.mockResolvedValue({ id: datasourceLuid, name: 'Superstore' });
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: 'connection-ds-1', name: 'Superstore' } },
        { id: 'connection-2', datasource: { id: 'connection-ds-2', name: 'Other' } },
      ]);
    });

    it('rejects a token with no datasources', async () => {
      const token = Buffer.from(
        JSON.stringify({
          conversationId: 'conversation-1',
          datasources: [],
          localization: { locale: 'en-US', language: 'en' },
        }),
      ).toString('base64');

      const result = await getToolResult({ conversationToken: token, question: 'q' });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toMatch(/conversationToken is invalid/);
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
    });

    it('asks when vdsDatasourceLuid is the workbook connection to the datasource', async () => {
      const result = await getToolResult({
        conversationToken: tokenWith({
          workbookLuid,
          datasources: [{ datasourceLuid, vdsDatasourceLuid: 'connection-ds-1' }],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbookConnections).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        workbookId: workbookLuid,
      });
      expect(mocks.mockAskUtterance).toHaveBeenCalled();
    });

    it('asks when the workbook connection is named with its project', async () => {
      mocks.mockQueryDatasource.mockResolvedValue({
        id: datasourceLuid,
        name: 'Superstore',
        project: { id: 'project-1', name: 'Sales' },
      });
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        {
          id: 'connection-1',
          datasource: { id: 'connection-ds-1', name: 'Superstore | Project : Sales' },
        },
      ]);

      const result = await getToolResult({
        conversationToken: tokenWith({
          workbookLuid,
          datasources: [{ datasourceLuid, vdsDatasourceLuid: 'connection-ds-1' }],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(false);
      expect(mocks.mockAskUtterance).toHaveBeenCalled();
    });

    it('rejects an allowed datasourceLuid paired with the connection to a different datasource', async () => {
      const result = await getToolResult({
        conversationToken: tokenWith({
          workbookLuid,
          datasources: [{ datasourceLuid, vdsDatasourceLuid: 'connection-ds-2' }],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('vdsDatasourceLuid is not workbook');
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
    });

    it('rejects a vdsDatasourceLuid without a workbookLuid', async () => {
      const result = await getToolResult({
        conversationToken: tokenWith({
          datasources: [{ datasourceLuid, vdsDatasourceLuid: 'connection-ds-1' }],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('without a workbookLuid');
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
    });

    it('rejects a workbookDatasourceId, which these tools never set', async () => {
      const result = await getToolResult({
        conversationToken: tokenWith({
          datasources: [{ datasourceLuid, workbookDatasourceId: 'federated.abc' }],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('workbookDatasourceId');
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
    });

    describe('marked as an embedded data source', () => {
      const embeddedLuid = '33333333-3333-3333-3333-333333333333';
      const embeddedToken = (
        fields: Partial<Parameters<typeof encodeConversationToken>[0]>,
      ): string =>
        tokenWith({
          embeddedDatasource: true,
          workbookLuid,
          datasources: [{ datasourceLuid: embeddedLuid, vdsDatasourceLuid: embeddedLuid }],
          ...fields,
        });

      beforeEach(() => {
        mocks.mockQueryWorkbookConnections.mockResolvedValue([
          { id: 'connection-1', datasource: { id: embeddedLuid, name: 'GDP by County' } },
        ]);
      });

      it('asks, checking access through the workbook and never querying the datasource', async () => {
        const spy = vi.spyOn(resourceAccessChecker, 'isDatasourceAllowed');
        try {
          const result = await getToolResult({
            conversationToken: embeddedToken({}),
            question: 'q',
          });

          expect(result.isError).toBe(false);
          expect(spy).toHaveBeenCalledWith(
            expect.objectContaining({
              datasourceLuid: embeddedLuid,
              workbookLuid,
              supportsWorkbookLuid: true,
            }),
          );
          expect(mocks.mockQueryDatasource).not.toHaveBeenCalled();
          expect(mocks.mockAskUtterance).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });

      it('rejects a token with no workbookLuid', async () => {
        const result = await getToolResult({
          conversationToken: embeddedToken({ workbookLuid: undefined }),
          question: 'q',
        });

        expect(result.isError).toBe(true);
        expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
      });

      it.each([
        [
          'datasourceLuid',
          [{ datasourceLuid: 'not-a-connection', vdsDatasourceLuid: embeddedLuid }],
        ],
        [
          'vdsDatasourceLuid',
          [{ datasourceLuid: embeddedLuid, vdsDatasourceLuid: 'not-a-connection' }],
        ],
      ])('rejects a %s that is not one of the workbook connections', async (_, datasources) => {
        const result = await getToolResult({
          conversationToken: embeddedToken({ datasources }),
          question: 'q',
        });

        expect(result.isError).toBe(true);
        expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
      });

      it("rejects a vdsDatasourceLuid naming another of the workbook's data sources", async () => {
        // Only datasourceLuid is access-checked, so an allowed Sales can't carry an excluded
        // Inventory from the same workbook in vdsDatasourceLuid.
        const inventoryLuid = '44444444-4444-4444-4444-444444444444';
        vi.stubEnv('INCLUDE_DATASOURCE_IDS', embeddedLuid);
        mocks.mockQueryWorkbookConnections.mockResolvedValue([
          { id: 'connection-1', datasource: { id: embeddedLuid, name: 'Sales' } },
          { id: 'connection-2', datasource: { id: inventoryLuid, name: 'Inventory' } },
        ]);

        const result = await getToolResult({
          conversationToken: embeddedToken({
            datasources: [{ datasourceLuid: embeddedLuid, vdsDatasourceLuid: inventoryLuid }],
          }),
          question: 'q',
        });

        expect(result.isError).toBe(true);
        invariant(result.content[0].type === 'text');
        expect(result.content[0].text).toContain('vdsDatasourceLuid');
        expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
      });
    });

    it('rejects a token whose workbook is outside tool-scoping', async () => {
      vi.stubEnv('INCLUDE_WORKBOOK_IDS', 'some-other-workbook-luid');

      const result = await getToolResult({
        conversationToken: tokenWith({
          workbookLuid,
          datasources: [{ datasourceLuid, vdsDatasourceLuid: 'connection-ds-1' }],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(
        `Querying the workbook with LUID ${workbookLuid} is not allowed.`,
      );
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
    });

    it('re-checks every datasource in the token, not just the first', async () => {
      vi.stubEnv('INCLUDE_DATASOURCE_IDS', datasourceLuid);

      const result = await getToolResult({
        conversationToken: tokenWith({
          datasources: [
            { datasourceLuid },
            { datasourceLuid: '33333333-3333-3333-3333-333333333333' },
          ],
        }),
        question: 'q',
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('33333333-3333-3333-3333-333333333333');
      expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
    });
  });

  it('returns a datasource-not-allowed error and never asks CABU when the decoded datasource is outside tool-scoping', async () => {
    vi.stubEnv('INCLUDE_DATASOURCE_IDS', 'some-other-datasource-luid');

    const result = await getToolResult({
      conversationToken: VALID_TOKEN,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain(
      'Querying the datasource with LUID 11111111-1111-1111-1111-111111111111 is not allowed.',
    );
    expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
  });

  it('returns a datasource-not-allowed error when a decoded datasource entry is missing its datasourceLuid', async () => {
    const tokenMissingLuid = encodeConversationToken({
      conversationId: 'conversation-1',
      scope: 'tenant-123',
      datasources: [{}],
      localization: { locale: 'en-US', language: 'en' },
      embedded: false,
    });

    const result = await getToolResult({
      conversationToken: tokenMissingLuid,
      question: 'What were total sales?',
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toMatch(/missing a datasourceLuid/i);
    expect(mocks.mockAskUtterance).not.toHaveBeenCalled();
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
        const tool = getCabuAskTool(new WebMcpServer());
        expect(await Provider.from(tool.disabled)).toBe(disabled);
      } finally {
        vi.stubEnv('TABLEAU_AGENT_TOOLS_ENABLED', undefined);
      }
    },
  );

  it('defers to the tableau-agent-tools feature flag when TABLEAU_AGENT_TOOLS_ENABLED is unset', async () => {
    mocks.mockIsFeatureEnabled.mockResolvedValue(true);

    const tool = getCabuAskTool(new WebMcpServer());
    expect(await Provider.from(tool.disabled)).toBe(false);
    expect(mocks.mockIsFeatureEnabled).toHaveBeenCalledWith('tableau-agent-tools');
  });
});

async function getToolResult(
  params: any,
  extra = getMockRequestHandlerExtra(),
): Promise<CallToolResult> {
  const tool = getCabuAskTool(new WebMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback(params, extra);
}

function tokenWithPreferences(businessPreferences: string[]): string {
  return encodeConversationToken({ ...decodeConversationToken(VALID_TOKEN), businessPreferences });
}
