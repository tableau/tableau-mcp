import { CallToolResult } from '@modelcontextprotocol/server';

import * as loggerModule from '../../../logging/logger.js';
import { WebMcpServer } from '../../../server.web.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { WebTool } from '../tool.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getCabuAskTool } from './cabuAsk.js';
import { getCabuStartConversationTool } from './cabuStartConversation.js';

const mocks = vi.hoisted(() => ({
  deadline: 1_000_000,
  mockStartConversation: vi.fn(),
  mockAskUtterance: vi.fn(),
  mockStreamUtterance: vi.fn(),
  mockQueryDatasource: vi.fn(),
}));

// A fresh RestApi per call, as in production: nothing is shared between tool calls except what
// the caller passes back.
vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      cabuMethods: {
        startConversation: mocks.mockStartConversation,
        newDeadline: () => mocks.deadline,
        askUtterance: mocks.mockAskUtterance,
        streamUtterance: mocks.mockStreamUtterance,
      },
      datasourcesMethods: { queryDatasource: mocks.mockQueryDatasource },
      siteId: 'test-site-id',
    }),
  ),
}));

const DATASOURCE_LUID = '11111111-1111-1111-1111-111111111111';

describe('a Tableau Agent conversation across tool calls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
    mocks.mockQueryDatasource.mockResolvedValue({
      id: DATASOURCE_LUID,
      name: 'Superstore',
      project: { id: 'project-1', name: 'Samples' },
    });
  });

  it('continues from the start output alone, with no server-side session', async () => {
    mocks.mockStartConversation.mockResolvedValue({
      conversationId: 'conversation-1',
      scope: 'tenant-123',
      datasources: [{ datasourceLuid: DATASOURCE_LUID }],
    });
    mocks.mockAskUtterance.mockImplementation(async () => ({
      utteranceId: `utterance-${mocks.mockAskUtterance.mock.calls.length}`,
    }));
    mocks.mockStreamUtterance
      .mockResolvedValueOnce({
        status: 'complete',
        responseComplete: {
          node: 'response',
          response: 'Total sales were $1,000,000.',
          chatLuid: 'chat-1',
        },
      })
      .mockResolvedValueOnce({
        status: 'complete',
        responseComplete: {
          node: 'response',
          response: 'West sales were $400,000.',
          chatLuid: 'chat-2',
        },
      })
      .mockResolvedValueOnce({
        status: 'complete',
        // No chatLuid: the next token keeps chat-2.
        responseComplete: { node: 'response', response: 'Furniture was $150,000.' },
      })
      .mockResolvedValueOnce({
        status: 'complete',
        responseComplete: {
          node: 'response',
          response: 'Chairs were $60,000.',
          chatLuid: 'chat-4',
        },
      });

    // Each call gets its own server and tool instance, so no in-process state can carry over.
    const started = parse(
      await call(getCabuStartConversationTool(new WebMcpServer()), {
        datasourceLuid: DATASOURCE_LUID,
      }),
    );
    const questions = [
      'What were total sales?',
      'Now just the West region.',
      'Break that down by category.',
      'Just chairs.',
    ];
    let { conversationToken } = started;
    const answers: Array<Record<string, string>> = [];
    for (const question of questions) {
      const answer = parse(
        await call(getCabuAskTool(new WebMcpServer()), { conversationToken, question }),
      );
      answers.push(answer);
      conversationToken = answer.conversationToken;
    }

    expect(answers.map(({ response }) => response)).toEqual([
      'Total sales were $1,000,000.',
      'West sales were $400,000.',
      'Furniture was $150,000.',
      'Chairs were $60,000.',
    ]);
    const expectedBody = {
      localization: { locale: 'en-US', language: 'en' },
      scope: 'tenant-123',
      datasources: [{ datasourceLuid: DATASOURCE_LUID }],
      embedded: false,
    };
    [undefined, 'chat-1', 'chat-2', 'chat-2'].forEach((parentLuid, index) => {
      expect(mocks.mockAskUtterance).toHaveBeenNthCalledWith(
        index + 1,
        'conversation-1',
        {
          ...expectedBody,
          utterance: { content: questions[index], source: 'user' },
          parentLuid,
        },
        mocks.deadline,
      );
    });
  });
});

async function call(tool: WebTool<any>, params: any): Promise<CallToolResult> {
  const callback = await Provider.from(tool.callback);
  return await callback(params, getMockRequestHandlerExtra());
}

function parse(result: CallToolResult): Record<string, string> {
  expect(result.isError).toBe(false);
  invariant(result.content[0].type === 'text');
  return JSON.parse(result.content[0].text);
}
