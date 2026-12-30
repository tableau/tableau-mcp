import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import type { ExecuteCommandWarning } from '../../../desktop/externalApi/executorTypes.js';
import { resolveItemByNameOrId } from '../../../desktop/externalApi/toolUtils.js';
import { resolveSession } from '../../../desktop/session/sessionResolution.js';
import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DesktopCommandExecutionError } from '../../../errors/mcpToolError.desktop.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../params.js';
import {
  prefillNextAction,
  type WireStructuredContent,
  wireStructuredContent,
} from '../structuredContent.js';
import { DesktopTool } from '../tool.js';
import { commandOk, commandSuccessResult } from './desktopCommandResult.js';

const paramsSchema = {
  session: sessionParam(),
  sheetId: objectIdParam('sheet', { min: 1 }),
};

// `focusRequested`, not `activated`: the goToSheet route settles asynchronously, so the
// tool knows it asked and does not know Tableau has repainted.
type AvailableSheet = { id: string; name: string };

type ActivateSheetToolResult = {
  focusRequested: boolean;
  sheetId: string;
  sheetName: string;
  message: string;
  availableSheets: AvailableSheet[];
  warnings?: ExecuteCommandWarning[];
};

class ActivateSheetNotFoundError extends McpToolError {
  readonly availableSheets: AvailableSheet[];
  readonly structuredContent: WireStructuredContent;

  constructor(sheetId: string, availableSheets: AvailableSheet[]) {
    const message = [
      `Sheet "${sheetId}" was not found in the live workbook worksheet/dashboard/storyboard list.`,
      availableSheets.length > 0
        ? `Available sheets: ${availableSheets.map(({ id, name }) => `"${name}" (${id})`).join(', ')}.`
        : 'The workbook has no activatable worksheets, dashboards, or storyboards.',
      'Retry with one of these ids.',
    ].join(' ');
    super({
      type: 'sheet-not-found',
      statusCode: 404,
      message,
    });
    this.availableSheets = availableSheets;
    this.structuredContent = wireStructuredContent(
      { message, availableSheets },
      { nextAction: prefillNextAction('Choose an available sheet id and retry') },
    );
  }
}

const title = 'Activate';
export const getActivateSheetTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const activateSheetTool = new DesktopTool({
    server,
    name: 'activate-sheet',
    title,
    description: 'Activate an existing worksheet, dashboard, or storyboard by id.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    callback: async ({ session, sheetId }, extra): Promise<CallToolResult> => {
      return await activateSheetTool.logAndExecute<ActivateSheetToolResult>({
        extra,
        args: { session, sheetId },
        getSuccessResult: commandSuccessResult,
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) {
            return sessionResult.error.toErr();
          }

          const resolved = await runExternalApiReadTool({
            session,
            extra,
            callback: async (_executor, _signal, read) => {
              const worksheets = await read(
                'worksheet list',
                async (executor, signal) => await executor.listWorksheets(signal),
              );
              if (worksheets.isErr()) {
                return worksheets;
              }
              const dashboards = await read(
                'dashboard list',
                async (executor, signal) => await executor.listDashboards(signal),
              );
              if (dashboards.isErr()) {
                return dashboards;
              }
              const storyboards = await read(
                'storyboard list',
                async (executor, signal) => await executor.listStoryboards(signal),
              );
              if (storyboards.isErr()) {
                return storyboards;
              }

              const candidates = [
                ...(worksheets.value.worksheets ?? []),
                ...(dashboards.value.dashboards ?? []),
                ...(storyboards.value.storyboards ?? []),
              ];
              const availableSheets = candidates.map(({ id, name }) => ({ id, name }));
              const match = resolveItemByNameOrId('Sheet', sheetId, candidates);
              if (match.isErr()) {
                const trimmed = sheetId.trim();
                if (candidates.some((candidate) => candidate.name === trimmed)) {
                  return match.error.toErr();
                }
                return new ActivateSheetNotFoundError(sheetId, availableSheets).toErr();
              }
              return new Ok({
                id: match.value.id,
                name: match.value.name,
                availableSheets,
              });
            },
          });
          if (resolved.isErr()) {
            return resolved.error.toErr();
          }

          const executor = await extra.getExecutor(sessionResult.value);
          const result = await executor.goToSheet(resolved.value.id, extra.signal);
          if (result.isErr()) {
            return new DesktopCommandExecutionError(result.error).toErr();
          }

          const subject =
            result.value.status === 'completed'
              ? `Requested focus on sheet "${resolved.value.name}"`
              : `Requested focus on sheet "${resolved.value.name}"; Desktop is still applying it`;
          return new Ok(
            commandOk(
              {
                focusRequested: true,
                sheetId: resolved.value.id,
                sheetName: resolved.value.name,
                message: `${subject}.`,
                availableSheets: resolved.value.availableSheets,
              },
              result.value,
              subject,
            ),
          );
        },
      });
    },
  });

  return activateSheetTool;
};
