import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { ExecuteCommandWarning } from '../../../desktop/externalApi/executorTypes.js';
import { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import { DashboardRefreshOutcome, SheetKind } from '../../../desktop/externalApi/types.js';
import { resolveSession } from '../../../desktop/session/sessionResolution.js';
import {
  DesktopCommandExecutionError,
  IncompleteOperationError,
} from '../../../errors/mcpToolError.desktop.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../params.js';
import { attachNextAction, prefillNextAction, withNextAction } from '../structuredContent.js';
import { DesktopTool } from '../tool.js';
import { commandOk, commandSuccessResult } from './desktopCommandResult.js';
import { nonCleanRefreshSubject } from './refreshOutcomeSubject.js';
import { resolveSheetRef } from './resolveSheetRef.js';

const paramsSchema = {
  session: sessionParam(),
  sheetId: objectIdParam('sheet', { min: 1 }),
  kind: z
    .enum(['worksheet', 'dashboard', 'storyboard'])
    .describe('Which kind of sheet sheetId is.'),
};
const title = 'Refresh Auto Updates';

type RefreshToolResult = {
  sheetId: string;
  kind: SheetKind;
  sheetName: string;
  message: string;
  refreshed?: boolean | DashboardRefreshOutcome['refreshed'];
  outcome?: DashboardRefreshOutcome['outcome'];
  failed?: DashboardRefreshOutcome['failed'];
  warnings?: ExecuteCommandWarning[];
};

const MULTI_TARGET = {
  dashboard: {
    review: 'Review failed dashboard refresh targets',
    failedCode: 'dashboard-refresh-now-failed',
    failedMessage:
      'Desktop failed before refreshing any worksheet in the dashboard; nothing was refreshed.',
    scope: (name: string) => `dashboard "${name}"`,
  },
  storyboard: {
    review: 'Review failed worksheet updates in the current story point',
    failedCode: 'storyboard-refresh-now-failed',
    failedMessage:
      'Desktop failed before refreshing any worksheet in the storyboard; nothing was refreshed.',
    scope: (name: string) => `the current point of storyboard "${name}"`,
  },
} as const;

export const getRefreshAutoUpdatesTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const refreshAutoUpdatesTool = new DesktopTool({
    server,
    name: 'refresh-auto-updates',
    title,
    description:
      "Run pending automatic updates now, without changing the active sheet: for one worksheet, every worksheet in a dashboard's current device layout, or the current point of a storyboard. " +
      'Use after batching edits with set-auto-updates-paused. If a dashboard or storyboard worksheet fails, the error result reports a PARTIAL or FAILED outcome per worksheet.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    paramsSchema,
    callback: async ({ session, sheetId, kind }, extra): Promise<CallToolResult> => {
      return await refreshAutoUpdatesTool.logAndExecute<RefreshToolResult>({
        extra,
        args: { session, sheetId, kind },
        getSuccessResult: commandSuccessResult,
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) {
            return sessionResult.error.toErr();
          }

          const refResult = await resolveSheetRef({ session, sheet: sheetId, kind, extra });
          if (refResult.isErr()) {
            return refResult;
          }
          const { id } = refResult.value.ref;
          const name = refResult.value.previousName;
          const sheet = { sheetId: id, kind, sheetName: name };
          const executor = await extra.getExecutor(sessionResult.value);
          const dispatched = await dispatchRefresh(executor, kind, id, extra.signal);

          if (dispatched.kind === 'worksheet') {
            const { result } = dispatched;
            if (result.isErr()) {
              return new DesktopCommandExecutionError(result.error).toErr();
            }
            const completed = result.value.status === 'completed';
            const subject = completed
              ? `Refreshed auto-updates for worksheet "${name}"`
              : `Requested refreshing auto-updates for worksheet "${name}"; Desktop is still applying it`;
            return new Ok(
              commandOk(
                { refreshed: completed, ...sheet, message: `${subject}.` },
                result.value,
                subject,
              ),
            );
          }

          const spec = MULTI_TARGET[dispatched.kind];
          const { result } = dispatched;
          if (result.isErr()) {
            if (result.error.type === 'command-failed' && result.error.result !== undefined) {
              return new IncompleteOperationError(
                attachNextAction(
                  { ...sheet, ...result.error.result, error: result.error.error },
                  prefillNextAction(spec.review),
                ),
              ).toErr();
            }
            return new DesktopCommandExecutionError(
              result.error,
              result.error.type === 'command-failed' && result.error.error?.code === spec.failedCode
                ? spec.failedMessage
                : undefined,
            ).toErr();
          }

          if (result.value.status !== 'completed') {
            const pending = `Requested refreshing auto-updates for ${kind} "${name}"; Desktop is still applying it`;
            return new Ok(
              commandOk(
                { refreshed: false, ...sheet, message: `${pending}.` },
                result.value,
                pending,
              ),
            );
          }

          const scope = spec.scope(name);
          const nonClean = nonCleanRefreshSubject(scope, result.value.parsedResult);
          const subject = nonClean ?? `Refreshed auto-updates for ${scope}`;
          const body = { ...sheet, ...result.value.parsedResult, message: `${subject}.` };
          return new Ok(
            commandOk(
              nonClean === undefined ? body : withNextAction(body, prefillNextAction(spec.review)),
              result.value,
              subject,
            ),
          );
        },
      });
    },
  });

  return refreshAutoUpdatesTool;
};

type Dispatched =
  | {
      kind: 'worksheet';
      result: Awaited<ReturnType<ExternalApiToolExecutor['refreshWorksheetNow']>>;
    }
  | {
      kind: 'dashboard' | 'storyboard';
      result: Awaited<ReturnType<ExternalApiToolExecutor['refreshDashboardNow']>>;
    };

async function dispatchRefresh(
  executor: ExternalApiToolExecutor,
  kind: SheetKind,
  id: string,
  signal: AbortSignal,
): Promise<Dispatched> {
  switch (kind) {
    case 'worksheet':
      return { kind, result: await executor.refreshWorksheetNow(id, signal) };
    case 'dashboard':
      return { kind, result: await executor.refreshDashboardNow(id, signal) };
    case 'storyboard':
      return { kind, result: await executor.refreshStoryboardNow(id, signal) };
  }
}
