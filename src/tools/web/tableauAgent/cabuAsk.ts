import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { getConfig } from '../../../config.js';
import {
  ArgsValidationError,
  DatasourceNotAllowedError,
  McpToolError,
  TableauAgentResponseError,
  TableauAgentRlsBlockedError,
  TableauAgentStreamIncompleteError,
  UnknownError,
  WorkbookNotAllowedError,
} from '../../../errors/mcpToolError.js';
import { isTableauAgentToolsEnabled } from '../../../features/tableauAgentTools.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';
import { Provider } from '../../../utils/provider.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { WebTool } from '../tool.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import { buildCabuAnswer, CabuAnswer } from './cabuAnswer.js';
import { formatBusinessPreferences } from './cabuBusinessPreferences.js';
import {
  ConversationTokenFields,
  decodeConversationToken,
  encodeConversationToken,
} from './cabuConversationToken.js';
import { asTableauAgentError, RLS_BLOCKED_STREAM_ERROR_CODE } from './cabuErrors.js';
import {
  findWorkbookConnections,
  getWorkbookConnectionDatasourceIds,
} from './cabuWorkbookConnection.js';

const paramsSchema = {
  conversationToken: z.string().trim().nonempty(),
  question: z.string().trim().nonempty(),
};

/** One turn's answer plus the token to pass to the next turn. */
export type CabuAskResult = CabuAnswer & { conversationToken: string };

export const getCabuAskTool = (server: WebMcpServer): WebTool<typeof paramsSchema> => {
  const config = getConfig();
  const cabuAskTool = new WebTool({
    server,
    name: 'tableau-agent-ask',
    disabled: new Provider(async () => !(await isTableauAgentToolsEnabled(config))),
    minRequiredRole: SiteRole.VIEWER,
    registrationConditions: ['RequiresTableauAgent'],
    description: `
**Call this tool only after the user names Tableau Agent.** Use it only in a conversation that \`tableau-agent-start-conversation\` started because the user's message contained "Ask Tableau Agent", "use Tableau Agent", or "use Tableau's agent" ("Tableau's agent" means Tableau Agent). The word right before "agent" must be "Tableau" or "Tableau's": a request for an agent that doesn't say "Tableau", such as "ask an agent" or "hand this off to an agent" does not count. After that, send every follow-up question about that data source here, even when the user doesn't name Tableau Agent again (for example "now just the West region" or "break that down by category"). Do not switch those follow-ups to \`query-datasource\`, and do not start a new conversation for them. The exception: if the user changes or adds a business preference (for example, the fiscal year now starts in April), this conversation keeps sending the old ones, so start a new conversation with \`tableau-agent-start-conversation\` and the updated \`businessPreferences\` list. Stop using this tool if the user asks to stop using Tableau Agent. Without an open conversation, answer data questions with \`get-datasource-metadata\` and \`query-datasource\`.

Asks Tableau Agent a question in a conversation started by \`tableau-agent-start-conversation\`. Tableau Agent is an agent that answers analytical questions about a data source, server-side: a published data source, or one embedded in a workbook.

**How it works.** Tableau Agent is like a sub-agent: it sees only the questions you send it in this conversation, not your conversation with the user. Its own LLM interprets the question, queries the data, and writes the answer this tool returns. Tell the user the answer came from Tableau Agent. This call blocks until Tableau Agent finishes, which takes noticeably longer than \`query-datasource\`, often 30 seconds or more. Tableau Agent's LLM runs on the Salesforce LLM gateway, not your token budget.

**The server keeps no state.** The MCP server stores nothing between calls. The \`conversationToken\` is the only link between turns, and each call returns a new one that carries this turn's context.

**Parameters:**

- \`conversationToken\` (required): The opaque token from the most recent call in this conversation: \`tableau-agent-start-conversation\` for the first question, then the previous \`tableau-agent-ask\`. Pass it back unmodified.
- \`question\` (required): The question to ask Tableau Agent, in natural language.

Returns the answer text, any datatables (rendered as truncated markdown), a data-details summary, and the \`conversationToken\` to pass to the next \`tableau-agent-ask\` call in this conversation.

**Example Usage (a two-turn conversation):**
1. \`{ conversationToken: "<from tableau-agent-start-conversation>", question: "What were total sales?" }\`
2. \`{ conversationToken: "<from turn 1>", question: "Now just the West region." }\`
`,
    paramsSchema,
    annotations: {
      title: 'Ask Tableau Agent',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    callback: async ({ conversationToken, question }, extra): Promise<CallToolResult> => {
      return await cabuAskTool.logAndExecute<CabuAskResult>({
        extra,
        args: { conversationToken, question },
        callback: async () => {
          let decoded: ReturnType<typeof decodeConversationToken>;
          try {
            decoded = decodeConversationToken(conversationToken);
          } catch (error) {
            return new ArgsValidationError(getExceptionMessage(error)).toErr();
          }

          // The token is unsigned and round-tripped by the caller, so it doesn't prove that
          // tableau-agent-start-conversation checked these datasources. Re-check every ID in it.
          const tokenError = await recheckTokenAccess(decoded, extra);
          if (tokenError) {
            return tokenError.toErr();
          }

          return await useRestApi({
            ...extra,
            jwtScopes: cabuAskTool.requiredApiScopes,
            callback: async (restApi) => {
              try {
                const connectionError = await recheckWorkbookConnections(decoded, restApi);
                if (connectionError) {
                  return connectionError.toErr();
                }
                return await askAndStream(restApi);
              } catch (error) {
                const tableauAgentError = asTableauAgentError(error, { tool: 'ask' });
                if (tableauAgentError) {
                  return tableauAgentError.toErr();
                }
                throw error;
              }
            },
          });

          async function askAndStream(
            restApi: RestApi,
          ): Promise<Result<CabuAskResult, McpToolError>> {
            const { conversationId } = decoded;
            // `cabuMethods` is a getter that builds a new instance on each access.
            const cabu = restApi.cabuMethods;
            // One budget for the whole turn, so the POST and the stream can't each take a full timeout.
            const deadline = cabu.newDeadline();
            const utteranceResponse = await cabu.askUtterance(
              conversationId,
              {
                utterance: { content: question, source: 'user' },
                localization: decoded.localization,
                scope: decoded.scope,
                datasources: decoded.datasources,
                parentLuid: decoded.parentLuid,
                embedded: decoded.embedded,
                businessPreferences: formatBusinessPreferences(decoded.businessPreferences),
              },
              deadline,
            );

            if (!utteranceResponse.utteranceId) {
              return new UnknownError(
                'Tableau Agent did not return an utteranceId for this question.',
              ).toErr();
            }

            const progress = createProgressReporter(extra);
            const streamResult = await cabu.streamUtterance(
              conversationId,
              utteranceResponse.utteranceId,
              { deadline, onEvent: progress.onEvent },
            );
            await progress.flush();

            if (streamResult.status === 'error') {
              return streamError(
                streamResult.error.error_code ?? undefined,
                streamResult.error.error_details ?? undefined,
              ).toErr();
            }

            if (streamResult.status === 'incomplete') {
              return new TableauAgentStreamIncompleteError().toErr();
            }

            const { responseComplete } = streamResult;
            // CES can signal an error even inside a nominally-"complete" stream.
            if (responseComplete?.error_code) {
              return streamError(
                responseComplete.error_code,
                responseComplete.error_details ?? undefined,
              ).toErr();
            }

            // A stream that completes without an answer is a failure, not an empty success.
            if (!responseComplete) {
              return new TableauAgentResponseError(
                undefined,
                'The response stream completed without an answer.',
              ).toErr();
            }

            return new Ok({
              ...buildCabuAnswer(responseComplete),
              conversationToken: encodeConversationToken({
                ...decoded,
                parentLuid: nextParentLuid(decoded, responseComplete.chatLuid),
              }),
            });
          }
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });
    },
  });

  return cabuAskTool;
};

const PROGRESS_MESSAGES: Record<string, string> = {
  classification_complete: 'Tableau Agent classified the question',
  reasoning_complete: 'Tableau Agent finished reasoning',
  action_complete: 'Tableau Agent queried the data',
};

/**
 * Turns Tableau Agent's milestone events into MCP progress notifications, so a client can show
 * that a long ask is still moving. The stream calls `onEvent` synchronously, so notifications are
 * chained to keep their order; `flush` waits for the last one.
 */
function createProgressReporter(extra: TableauWebRequestHandlerExtra): {
  onEvent: (eventName: string) => void;
  flush: () => Promise<void>;
} {
  const progressToken = extra._meta?.progressToken;
  let progress = 0;
  let pending = Promise.resolve();
  return {
    onEvent: (eventName) => {
      const message = PROGRESS_MESSAGES[eventName];
      if (progressToken === undefined || !message) {
        return;
      }
      progress += 1;
      const params = { progressToken, progress, message };
      pending = pending.then(async () => {
        try {
          await extra.sendNotification({ method: 'notifications/progress', params });
        } catch (error) {
          // Progress is presentation-only: a client that can't take it must not fail the ask.
          log({
            level: 'warning',
            logger: 'tableau-agent-ask',
            message: 'tableau-agent-ask progress notification failed',
            data: error,
          });
        }
      });
    },
    flush: () => pending,
  };
}

function streamError(errorCode?: string, errorDetails?: string): McpToolError {
  return errorCode === RLS_BLOCKED_STREAM_ERROR_CODE
    ? new TableauAgentRlsBlockedError(errorDetails)
    : new TableauAgentResponseError(errorCode, errorDetails);
}

function nextParentLuid(
  decoded: ConversationTokenFields,
  chatLuid: string | null | undefined,
): string | undefined {
  if (chatLuid) {
    return chatLuid;
  }
  // Without a chatLuid, the next question still threads off the last answer CES did identify.
  log({
    level: 'warning',
    logger: 'tableau-agent-ask',
    message: 'Tableau Agent returned an answer without a chatLuid',
    data: { conversationId: decoded.conversationId },
  });
  return decoded.parentLuid;
}

const RESTART_HINT =
  'Start a new conversation with tableau-agent-start-conversation and use the conversationToken it returns.';

/** Checks the token's data sources and workbook against the server's tool scoping. */
async function recheckTokenAccess(
  decoded: ConversationTokenFields,
  extra: TableauWebRequestHandlerExtra,
): Promise<McpToolError | undefined> {
  if (decoded.embeddedDatasource && !decoded.workbookLuid) {
    return new DatasourceNotAllowedError(
      `conversationToken is for an embedded data source but has no workbookLuid. ${RESTART_HINT}`,
    );
  }
  for (const { datasourceLuid, workbookDatasourceId, vdsDatasourceLuid } of decoded.datasources) {
    if (!datasourceLuid) {
      return new DatasourceNotAllowedError(
        `conversationToken is missing a datasourceLuid for one of its datasources. ${RESTART_HINT}`,
      );
    }
    // CES uses workbookDatasourceId only for a workbook opened in a VizQL session, which these
    // tools never have, so a token that carries one was not issued by them.
    if (workbookDatasourceId) {
      return new DatasourceNotAllowedError(
        `conversationToken carries a workbookDatasourceId, which tableau-agent-start-conversation never sets. ${RESTART_HINT}`,
      );
    }
    if (vdsDatasourceLuid && !decoded.workbookLuid) {
      return new DatasourceNotAllowedError(
        `conversationToken carries a vdsDatasourceLuid without a workbookLuid. ${RESTART_HINT}`,
      );
    }
    // An embedded data source is admitted through its workbook.
    const isDatasourceAllowedResult = await resourceAccessChecker.isDatasourceAllowed({
      datasourceLuid,
      extra,
      ...(decoded.embeddedDatasource && {
        workbookLuid: decoded.workbookLuid,
        supportsWorkbookLuid: true,
      }),
    });
    if (!isDatasourceAllowedResult.allowed) {
      return new DatasourceNotAllowedError(isDatasourceAllowedResult.message);
    }
  }

  if (decoded.workbookLuid) {
    const isWorkbookAllowedResult = await resourceAccessChecker.isWorkbookAllowed({
      workbookId: decoded.workbookLuid,
      extra,
    });
    if (!isWorkbookAllowedResult.allowed) {
      return new WorkbookNotAllowedError(isWorkbookAllowedResult.message);
    }
  }
  return undefined;
}

/**
 * `vdsDatasourceLuid` is the ID of the workbook's own connection to the data source, not a
 * published data source LUID, so it can't go through `isDatasourceAllowed`. Instead, confirm it
 * is the token's workbook's connection to the token's (already checked) data source.
 */
async function recheckWorkbookConnections(
  decoded: ConversationTokenFields,
  restApi: RestApi,
): Promise<McpToolError | undefined> {
  const { workbookLuid } = decoded;
  if (!workbookLuid) {
    return undefined;
  }
  if (decoded.embeddedDatasource) {
    return await recheckEmbeddedConnections(decoded, workbookLuid, restApi);
  }
  for (const { datasourceLuid, vdsDatasourceLuid } of decoded.datasources) {
    if (!datasourceLuid || !vdsDatasourceLuid) {
      continue;
    }
    const lookup = await findWorkbookConnections({ restApi, datasourceLuid, workbookLuid });
    if (lookup.status !== 'found' || !lookup.connectionDatasourceIds.includes(vdsDatasourceLuid)) {
      return new DatasourceNotAllowedError(
        `conversationToken's vdsDatasourceLuid is not workbook ${workbookLuid}'s connection to data source ${datasourceLuid}. ${RESTART_HINT}`,
      );
    }
  }
  return undefined;
}

/**
 * An embedded data source's `datasourceLuid` (and `vdsDatasourceLuid`, which CES sets to the same
 * ID and so must match it) must be one of the token's workbook's connections, so a token can't
 * point an allowed workbook at some other workbook's data source.
 */
async function recheckEmbeddedConnections(
  decoded: ConversationTokenFields,
  workbookLuid: string,
  restApi: RestApi,
): Promise<McpToolError | undefined> {
  // Only `datasourceLuid` goes through `isDatasourceAllowed`, so a different `vdsDatasourceLuid`
  // could point CES at another of the workbook's data sources, one the server excludes.
  for (const { datasourceLuid, vdsDatasourceLuid } of decoded.datasources) {
    if (vdsDatasourceLuid && vdsDatasourceLuid !== datasourceLuid) {
      return new DatasourceNotAllowedError(
        `conversationToken's vdsDatasourceLuid and datasourceLuid name different data sources, but Tableau Agent sets both to the same embedded data source. ${RESTART_HINT}`,
      );
    }
  }
  const connectionIds = await getWorkbookConnectionDatasourceIds(restApi, workbookLuid);
  for (const { datasourceLuid, vdsDatasourceLuid } of decoded.datasources) {
    const ids = [datasourceLuid, vdsDatasourceLuid].filter((id): id is string => !!id);
    if (!connectionIds || ids.some((id) => !connectionIds.has(id))) {
      return new DatasourceNotAllowedError(
        `conversationToken's data source is not one of workbook ${workbookLuid}'s data sources. ${RESTART_HINT}`,
      );
    }
  }
  return undefined;
}
