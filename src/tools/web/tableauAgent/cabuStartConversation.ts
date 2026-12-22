import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { getConfig } from '../../../config.js';
import {
  ArgsValidationError,
  DatasourceNotAllowedError,
  UnknownError,
  WorkbookNotAllowedError,
} from '../../../errors/mcpToolError.js';
import { isTableauAgentToolsEnabled } from '../../../features/tableauAgentTools.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import type CabuMethods from '../../../sdks/tableau/methods/cabuMethods.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { Provider } from '../../../utils/provider.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { WebTool } from '../tool.js';
import { DEFAULT_LOCALIZATION, encodeConversationToken } from './cabuConversationToken.js';
import { asTableauAgentError } from './cabuErrors.js';
import { findWorkbookConnections } from './cabuWorkbookConnection.js';

// CES samples field values in the background using this request's session, which `useRestApi`
// signs out when the callback returns. Sampling a data source takes about 2 s.
const SAMPLING_WAIT_MS = 15_000;

// Supra's limits on caller-supplied preferences (`check_business_preferences`). Total length is
// in UTF-16 code units, which is what JavaScript's `length` counts.
export const MAX_BUSINESS_PREFERENCES = 50;
export const MAX_BUSINESS_PREFERENCES_LENGTH = 8000;

const paramsSchema = {
  datasourceLuid: luidSchema,
  workbookLuid: luidSchema.optional(),
  businessPreferences: z.array(z.string()).optional(),
};

export const getCabuStartConversationTool = (
  server: WebMcpServer,
): WebTool<typeof paramsSchema> => {
  const config = getConfig();
  const cabuStartConversationTool = new WebTool({
    server,
    name: 'tableau-agent-start-conversation',
    disabled: new Provider(async () => !(await isTableauAgentToolsEnabled(config))),
    minRequiredRole: SiteRole.VIEWER,
    registrationConditions: ['RequiresTableauAgent'],
    description: `
**Call this tool only when the user names Tableau Agent.** The user's message must contain "Ask Tableau Agent", "use Tableau Agent", or "use Tableau's agent" (in any capitalization). "Tableau's agent" means Tableau Agent, so "Use Tableau's agent to find total sales by region" counts: call this tool. To check, look at the word right before "agent": it must be "Tableau" or "Tableau's". "Ask an agent", "ask the agent", and "ask your agent" do not count. A request for an agent that doesn't say "Tableau" does not count, even when the message mentions Tableau data: "Hand this off to an agent: which region had the highest profit?" does not name Tableau Agent. Nor do "a sub-agent", "another agent", or "delegate". Neither does a hard data question, or the fact that this tool is available. In all of those cases, do not call this tool: answer with \`get-datasource-metadata\` and \`query-datasource\` as usual.

Tableau Agent is an agent that answers analytical questions about a published data source, server-side. This tool starts a Tableau Agent conversation about one data source; \`tableau-agent-ask\` asks it questions.

**How it works.** Starting a conversation is like spawning a sub-agent with fresh context: Tableau Agent sees only the questions you send it through \`tableau-agent-ask\`, not your conversation with the user. Its own LLM interprets each question, queries the data, and writes the answer. Tell the user the answer came from Tableau Agent. Each \`tableau-agent-ask\` call blocks until Tableau Agent finishes, which takes noticeably longer than \`query-datasource\`, often 30 seconds or more. Tableau Agent's LLM runs on the Salesforce LLM gateway, not your token budget.

**The server keeps no state.** This tool returns an opaque \`conversationToken\`, the only link between turns: the MCP server stores nothing between calls. Pass it, unmodified, to the first \`tableau-agent-ask\` call. Each \`tableau-agent-ask\` call returns a new token; pass the one from the most recent call.

**Follow-ups.** Once a conversation is open, send every follow-up question about that data source to \`tableau-agent-ask\`, even when the user doesn't name Tableau Agent again. Call this tool again only if the user asks to start over, or asks Tableau Agent about a different data source.

Use \`search-content\` or \`list-datasources\` first to find the data source's LUID.

**Parameters:**

- \`datasourceLuid\` (required): The LUID of the published data source to ask Tableau Agent about.
- \`workbookLuid\` (optional): The LUID of a published workbook that connects to this data source. With it, Tableau Agent sees sample values of the data source's fields, which helps it match names and other values in a question. Pass it when the user names a workbook, view, or dashboard built on this data source, or when you already know one. A view's LUID is not a workbook LUID: when the user names a view, pass the \`workbook.id\` that \`list-views\` or \`get-view\` returns for it. \`get-workbook\` lists a workbook's data sources: the one to use has this data source as its \`publishedParent\`. Without a workbook, Tableau Agent sees only the data source's fields.
- \`businessPreferences\` (optional): Rules for how Tableau Agent should interpret questions about this data, one rule per entry, for example \`["When someone asks about \\"year\\", use the fiscal year, which starts on February 1.", "\\"Pipe\\" means open pipeline."]\`. Pass them when the user states such rules, or gives you a workbook's business preferences. They stand in for the business preferences saved in a workbook, which Tableau Agent can't read in this conversation. Don't pass site-wide preferences from Tableau Knowledge: Tableau Agent already applies those. They apply to every question in the conversation; to change them, start a new conversation. Each entry must be a single line. At most ${MAX_BUSINESS_PREFERENCES} entries and ${MAX_BUSINESS_PREFERENCES_LENGTH} characters in total.
`,
    paramsSchema,
    annotations: {
      title: 'Start Tableau Agent Conversation',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    callback: async (
      { datasourceLuid, workbookLuid, businessPreferences },
      extra,
    ): Promise<CallToolResult> => {
      return await cabuStartConversationTool.logAndExecute<{ conversationToken: string }>({
        extra,
        // Log how many preferences, not their text.
        args: {
          datasourceLuid,
          workbookLuid,
          ...(businessPreferences && { businessPreferenceCount: businessPreferences.length }),
        },
        callback: async () => {
          const joinedPreferences = joinBusinessPreferences(businessPreferences);
          if (joinedPreferences.isErr()) {
            return joinedPreferences;
          }

          const isDatasourceAllowedResult = await resourceAccessChecker.isDatasourceAllowed({
            datasourceLuid,
            extra,
          });
          if (!isDatasourceAllowedResult.allowed) {
            return new DatasourceNotAllowedError(isDatasourceAllowedResult.message).toErr();
          }
          if (workbookLuid) {
            const isWorkbookAllowedResult = await resourceAccessChecker.isWorkbookAllowed({
              workbookId: workbookLuid,
              extra,
            });
            if (!isWorkbookAllowedResult.allowed) {
              return new WorkbookNotAllowedError(isWorkbookAllowedResult.message).toErr();
            }
          }

          return await useRestApi({
            ...extra,
            jwtScopes: cabuStartConversationTool.requiredApiScopes,
            callback: async (restApi) => {
              let name: string | undefined;
              if (workbookLuid) {
                // CES finds the workbook's connection by its exact name and silently ignores the
                // workbook when the name doesn't match, so pass the connection's own name -- and
                // fail here when there is none.
                const lookup = await findWorkbookConnections({
                  restApi,
                  datasourceLuid,
                  workbookLuid,
                });
                if (lookup.status === 'workbook-not-found') {
                  // Clients often pass a view's LUID here. Say how to recover instead of a bare 404.
                  return new ArgsValidationError(
                    `Workbook ${workbookLuid} was not found. If it is a view's LUID, pass that view's workbook.id from list-views or get-view instead, or omit workbookLuid.`,
                  ).toErr();
                }
                if (lookup.status === 'no-connection') {
                  return new ArgsValidationError(
                    `Workbook ${workbookLuid} does not connect to the data source "${lookup.datasourceName}" (${datasourceLuid}). Pass a workbook built on this data source, or omit workbookLuid.`,
                  ).toErr();
                }
                name = lookup.connectionName;
              }

              let response;
              try {
                response = await restApi.cabuMethods.startConversation({
                  ...(workbookLuid && { workbookLuid }),
                  dashboardDatasources: [{ datasourceLuid, ...(name && { name }) }],
                  embedded: false,
                });
              } catch (error) {
                const tableauAgentError = asTableauAgentError(error, { tool: 'start' });
                if (tableauAgentError) {
                  return tableauAgentError.toErr();
                }
                throw error;
              }

              if (!response.conversationId) {
                return new UnknownError(
                  'Tableau Agent did not return a conversationId for this conversation.',
                ).toErr();
              }

              if (
                workbookLuid &&
                response.datasources?.some((datasource) => datasource.vdsDatasourceLuid)
              ) {
                await waitForSampling(restApi.cabuMethods, response.conversationId);
              }

              const [firstDatasource, ...otherDatasources] = response.datasources ?? [];
              if (!firstDatasource) {
                return new UnknownError(
                  'Tableau Agent did not return any data sources for this conversation.',
                ).toErr();
              }

              const conversationToken = encodeConversationToken({
                conversationId: response.conversationId,
                scope: response.scope ?? undefined,
                datasources: [firstDatasource, ...otherDatasources],
                localization: DEFAULT_LOCALIZATION,
                embedded: false,
                // tableau-agent-ask re-checks the workbook and its connection on every turn.
                ...(workbookLuid && { workbookLuid }),
                ...(joinedPreferences.value && { businessPreferences: joinedPreferences.value }),
              });

              return new Ok({ conversationToken });
            },
          });
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });
    },
  });

  return cabuStartConversationTool;
};

/**
 * Formats the preferences as a workbook's BusinessPreferences.md, which CES parses: each preference
 * is a block that starts with an H1 heading, and text before the first heading is dropped. Each
 * entry becomes a heading, so a line break could start a stray block: reject it instead.
 */
export function joinBusinessPreferences(
  preferences: string[] | undefined,
): Result<string | undefined, ArgsValidationError> {
  if (!preferences?.length) {
    return new Ok(undefined);
  }
  if (preferences.length > MAX_BUSINESS_PREFERENCES) {
    return new Err(
      new ArgsValidationError(
        `businessPreferences has ${preferences.length} entries; pass at most ${MAX_BUSINESS_PREFERENCES}.`,
      ),
    );
  }
  const trimmed = preferences.map((preference) => preference.trim());
  if (trimmed.some((preference) => !preference)) {
    return new Err(new ArgsValidationError('businessPreferences entries must not be empty.'));
  }
  if (trimmed.some((preference) => /[\r\n]/.test(preference))) {
    return new Err(
      new ArgsValidationError(
        'Each businessPreferences entry must be a single line. Split a multi-line preference into separate entries, or join its lines with spaces.',
      ),
    );
  }
  const length = trimmed.reduce((total, preference) => total + preference.length, 0);
  if (length > MAX_BUSINESS_PREFERENCES_LENGTH) {
    return new Err(
      new ArgsValidationError(
        `businessPreferences totals ${length} characters; pass at most ${MAX_BUSINESS_PREFERENCES_LENGTH}.`,
      ),
    );
  }
  return new Ok(trimmed.map((preference) => `# ${preference}`).join('\n\n'));
}

/** Best effort: without samples, answers are just less precise, so never fail the start. */
async function waitForSampling(
  cabuMethods: Pick<CabuMethods, 'waitForSampling'>,
  conversationId: string,
): Promise<void> {
  try {
    const result = await cabuMethods.waitForSampling(conversationId, SAMPLING_WAIT_MS);
    if (result.status !== 'complete') {
      log({
        message: `Tableau Agent field sampling did not finish: ${result.status}`,
        level: 'warning',
        logger: 'tableau-agent-start-conversation',
        data: { conversationId, status: result.status },
      });
    }
  } catch (error) {
    log({
      message: `Tableau Agent field sampling wait failed: ${error instanceof Error ? error.message : String(error)}`,
      level: 'warning',
      logger: 'tableau-agent-start-conversation',
      data: { conversationId },
    });
  }
}
