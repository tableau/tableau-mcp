import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { getConfig } from '../../../config.js';
import {
  ArgsValidationError,
  DatasourceNotAllowedError,
  McpToolError,
  UnknownError,
  WorkbookNotAllowedError,
} from '../../../errors/mcpToolError.js';
import { isTableauAgentToolsEnabled } from '../../../features/tableauAgentTools.js';
import { log } from '../../../logging/logger.js';
import { useRestApi } from '../../../restApiInstance.js';
import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import type CabuMethods from '../../../sdks/tableau/methods/cabuMethods.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { CabuConversationRequest } from '../../../sdks/tableau/types/cabu.js';
import { isEmbeddedDatasource } from '../../../sdks/tableau/types/dataSource.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { getHttpStatusCode } from '../../../utils/getHttpStatus.js';
import { Provider } from '../../../utils/provider.js';
import { resourceAccessChecker } from '../resourceAccessChecker.js';
import { WebTool } from '../tool.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import {
  MAX_BUSINESS_PREFERENCES,
  MAX_BUSINESS_PREFERENCES_LENGTH,
  validateBusinessPreferences,
} from './cabuBusinessPreferences.js';
import { DEFAULT_LOCALIZATION, encodeConversationToken } from './cabuConversationToken.js';
import { asTableauAgentError } from './cabuErrors.js';
import {
  findEmbeddedConnection,
  matchWorkbookConnections,
  queryConnectionsOrUndefined,
} from './cabuWorkbookConnection.js';

// CES samples field values in the background using this request's session, which `useRestApi`
// signs out when the callback returns. Sampling a data source takes about 2 s.
const SAMPLING_WAIT_MS = 15_000;

const paramsSchema = {
  datasourceLuid: luidSchema.optional(),
  embeddedDatasourceName: z.string().trim().nonempty().optional(),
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

Tableau Agent is an agent that answers analytical questions about a data source, server-side: a published data source, or one embedded in a workbook. This tool starts a Tableau Agent conversation about one data source; \`tableau-agent-ask\` asks it questions.

**How it works.** Starting a conversation is like spawning a sub-agent with fresh context: Tableau Agent sees only the questions you send it through \`tableau-agent-ask\`, not your conversation with the user. Its own LLM interprets each question, queries the data, and writes the answer. Tell the user the answer came from Tableau Agent. Each \`tableau-agent-ask\` call blocks until Tableau Agent finishes, which takes noticeably longer than \`query-datasource\`, often 30 seconds or more. Tableau Agent's LLM runs on the Salesforce LLM gateway, not your token budget.

**The server keeps no state.** This tool returns an opaque \`conversationToken\`, the only link between turns: the MCP server stores nothing between calls. Pass it, unmodified, to the first \`tableau-agent-ask\` call. Each \`tableau-agent-ask\` call returns a new token; pass the one from the most recent call.

**Follow-ups.** Once a conversation is open, send every follow-up question about that data source to \`tableau-agent-ask\`, even when the user doesn't name Tableau Agent again. Call this tool again only if the user asks to start over, asks Tableau Agent about a different data source, or changes or adds a business preference: a conversation keeps the preferences it started with, so start a new one with the updated \`businessPreferences\` list.

**Finding the data source.** For a published data source, use \`search-content\` or \`list-datasources\` to find its LUID and pass it as \`datasourceLuid\`. For a workbook's data, call \`get-workbook\` and look at its \`upstreamDatasources\`: an entry with a \`publishedParent\` is built on that published data source, so pass the parent's LUID as \`datasourceLuid\` (and the workbook as \`workbookLuid\`); an entry with \`datasourceType: "embedded"\` and no \`publishedParent\` is embedded in the workbook, so pass its \`name\` as \`embeddedDatasourceName\` with the workbook's \`workbookLuid\`.

**Embedded data sources.** Tableau Agent refuses a workbook that may filter data by user (row-level security), so it can't use every workbook's embedded data sources.

**Parameters:** pass exactly one of \`datasourceLuid\` or \`embeddedDatasourceName\`.

- \`datasourceLuid\`: The LUID of the published data source to ask Tableau Agent about.
- \`embeddedDatasourceName\`: The exact name of a data source embedded in the workbook \`workbookLuid\`, as \`get-workbook\` lists it. Requires \`workbookLuid\`. Never pass an embedded data source's LUID as \`datasourceLuid\`.
- \`workbookLuid\`: Required with \`embeddedDatasourceName\`: the workbook the data source is embedded in. Optional with \`datasourceLuid\`: the LUID of a published workbook that connects to this data source. With it, Tableau Agent sees sample values of the data source's fields, which helps it match names and other values in a question. Pass it when the user names a workbook, view, or dashboard built on this data source, or when you already know one. A view's LUID is not a workbook LUID: when the user names a view, pass the \`workbook.id\` that \`list-views\` or \`get-view\` returns for it. \`get-workbook\` lists a workbook's data sources: the one to use has this data source as its \`publishedParent\`. Without a workbook, Tableau Agent sees only the data source's fields.
- \`businessPreferences\` (optional): Rules for how Tableau Agent should interpret questions about this data, one rule per entry, for example \`["When someone asks about \\"year\\", use the fiscal year, which starts on February 1.", "\\"Pipe\\" means open pipeline."]\`. Pass them when the user states such rules, or gives you a workbook's business preferences: Tableau Agent can't read the preferences saved in a workbook in this conversation. Don't pass the site's business preferences from Tableau Knowledge: Tableau Agent already applies them. Tableau Agent combines your entries with those site preferences and ranks neither above the other, so when an entry contradicts a site preference, its answer may follow either one: tell the user about the conflict. They apply to every question in the conversation; to change them, start a new conversation. Each entry must be a single line. At most ${MAX_BUSINESS_PREFERENCES} entries and ${MAX_BUSINESS_PREFERENCES_LENGTH} characters in total.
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
      { datasourceLuid, embeddedDatasourceName, workbookLuid, businessPreferences },
      extra,
    ): Promise<CallToolResult> => {
      return await cabuStartConversationTool.logAndExecute<{ conversationToken: string }>({
        extra,
        // Log how many preferences, not their text.
        args: {
          datasourceLuid,
          embeddedDatasourceName,
          workbookLuid,
          ...(businessPreferences && { businessPreferenceCount: businessPreferences.length }),
        },
        callback: async () => {
          if (!datasourceLuid === !embeddedDatasourceName) {
            return new ArgsValidationError(
              'Pass exactly one of datasourceLuid (a published data source) or embeddedDatasourceName (a data source embedded in workbookLuid).',
            ).toErr();
          }
          if (embeddedDatasourceName && !workbookLuid) {
            return new ArgsValidationError(
              'embeddedDatasourceName needs the workbookLuid of the workbook the data source is embedded in.',
            ).toErr();
          }
          const checkedPreferences = validateBusinessPreferences(businessPreferences);
          if (checkedPreferences.isErr()) {
            return checkedPreferences;
          }

          if (datasourceLuid) {
            const isDatasourceAllowedResult = await resourceAccessChecker.isDatasourceAllowed({
              datasourceLuid,
              extra,
            });
            if (!isDatasourceAllowedResult.allowed) {
              return new DatasourceNotAllowedError(isDatasourceAllowedResult.message).toErr();
            }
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
              const request =
                embeddedDatasourceName && workbookLuid
                  ? await buildEmbeddedRequest({
                      restApi,
                      extra,
                      workbookLuid,
                      name: embeddedDatasourceName,
                    })
                  : await buildPublishedRequest({
                      restApi,
                      datasourceLuid: datasourceLuid ?? '',
                      workbookLuid,
                    });
              if (request.isErr()) {
                return request;
              }

              let response;
              try {
                response = await restApi.cabuMethods.startConversation(request.value);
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
                ...(embeddedDatasourceName && { embeddedDatasource: true }),
                ...(checkedPreferences.value && { businessPreferences: checkedPreferences.value }),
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

/** A published data source, optionally with a workbook built on it for sampling. */
async function buildPublishedRequest({
  restApi,
  datasourceLuid,
  workbookLuid,
}: {
  restApi: RestApi;
  datasourceLuid: string;
  workbookLuid?: string;
}): Promise<Result<CabuConversationRequest, McpToolError>> {
  // One data source lookup serves both the embedded check and the connection match below, and
  // runs alongside the workbook's connections.
  const [datasourceLookup, connections] = await Promise.all([
    restApi.datasourcesMethods
      .queryDatasource({ siteId: restApi.siteId, datasourceId: datasourceLuid })
      .then(
        (datasource) => ({ datasource }),
        (error: unknown) => ({ error }),
      ),
    workbookLuid ? queryConnectionsOrUndefined(restApi, workbookLuid) : undefined,
  ]);
  // CES would take an embedded data source sent as `datasourceLuid` for a published one and skip
  // its row-level-security scan. So send the LUID only once the lookup confirms the data source
  // is published: a failed lookup leaves its type unknown, and fails the start.
  if ('error' in datasourceLookup) {
    if (getHttpStatusCode(datasourceLookup.error) === 404) {
      return new ArgsValidationError(
        `No published data source has the LUID ${datasourceLuid}. If it is a data source embedded in a workbook, pass its name as embeddedDatasourceName, with the workbook's LUID as workbookLuid.`,
      ).toErr();
    }
    throw datasourceLookup.error;
  }
  if (isEmbeddedDatasource(datasourceLookup.datasource)) {
    return new ArgsValidationError(
      `${datasourceLuid} is a data source embedded in a workbook, not a published data source. Pass its name as embeddedDatasourceName, with the workbook's LUID as workbookLuid.`,
    ).toErr();
  }
  if (!workbookLuid) {
    return new Ok({ dashboardDatasources: [{ datasourceLuid }], embedded: false });
  }
  // CES finds the workbook's connection by its exact name and silently ignores the workbook when
  // the name doesn't match, so pass the connection's own name -- and fail here when there is none.
  const lookup = matchWorkbookConnections(datasourceLookup.datasource, connections);
  if (lookup.status === 'workbook-not-found') {
    return workbookNotFoundError(workbookLuid).toErr();
  }
  if (lookup.status === 'no-connection') {
    return new ArgsValidationError(
      `Workbook ${workbookLuid} does not connect to the data source "${lookup.datasourceName}" (${datasourceLuid}). Pass a workbook built on this data source, or omit workbookLuid.`,
    ).toErr();
  }
  return new Ok({
    workbookLuid,
    dashboardDatasources: [{ datasourceLuid, name: lookup.connectionName }],
    embedded: false,
  });
}

/**
 * A data source embedded in a workbook, sent by name only. CES then resolves it among the
 * workbook's connections and scans the workbook for row-level security. Sending its LUID as
 * `datasourceLuid` instead would make CES treat it as a published data source and skip that scan.
 */
async function buildEmbeddedRequest({
  restApi,
  extra,
  workbookLuid,
  name,
}: {
  restApi: RestApi;
  extra: TableauWebRequestHandlerExtra;
  workbookLuid: string;
  name: string;
}): Promise<Result<CabuConversationRequest, McpToolError>> {
  const lookup = await findEmbeddedConnection({
    restApi,
    workbookLuid,
    name,
    allowedDatasourceIds: (await extra.getConfigWithOverrides()).boundedContext.datasourceIds,
  });
  switch (lookup.status) {
    case 'workbook-not-found':
      return workbookNotFoundError(workbookLuid).toErr();
    case 'no-match':
      return new ArgsValidationError(
        `Workbook ${workbookLuid} has no data source named "${name}". Its data sources are: ${lookup.availableNames.map((n) => `"${n}"`).join(', ') || 'none'}. Pass one of these names exactly.`,
      ).toErr();
    case 'ambiguous':
      return new ArgsValidationError(
        `Workbook ${workbookLuid} has more than one data source named "${name}", so Tableau Agent can't tell them apart. Tell the user Tableau Agent can't use this data source.`,
      ).toErr();
  }

  // The connection's LUID is checked here but never sent to CES. The caller passed only a name,
  // so don't echo the checker's message, which names the LUID.
  const isDatasourceAllowedResult = await resourceAccessChecker.isDatasourceAllowed({
    datasourceLuid: lookup.datasourceLuid,
    workbookLuid,
    supportsWorkbookLuid: true,
    extra,
  });
  if (!isDatasourceAllowedResult.allowed) {
    return new DatasourceNotAllowedError(
      `The server's configuration doesn't allow Tableau Agent to use the data source "${name}" in workbook ${workbookLuid}.`,
    ).toErr();
  }

  return new Ok({ workbookLuid, dashboardDatasources: [{ name }], embedded: false });
}

function workbookNotFoundError(workbookLuid: string): ArgsValidationError {
  // Clients often pass a view's LUID as workbookLuid. Say how to recover instead of a bare 404.
  return new ArgsValidationError(
    `Workbook ${workbookLuid} was not found. If it is a view's LUID, pass that view's workbook.id from list-views or get-view instead.`,
  );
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
