import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';

import { SheetKind } from '../../../desktop/externalApi/types.js';
import { resolveSession } from '../../../desktop/session/sessionResolution.js';
import { withApplyLock } from '../../../desktop/wrappers/applyMutex.js';
import { DesktopCommandExecutionError } from '../../../errors/mcpToolError.desktop.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../params.js';
import { DesktopTool } from '../tool.js';
import { commandOk, commandSuccessResult } from './desktopCommandResult.js';
import { resolveSheetRef } from './resolveSheetRef.js';

const paramsSchema = {
  session: sessionParam(),
  sheetId: objectIdParam('sheet'),
};
const title = 'Delete Sheet';

type DeleteSheetResult = {
  deleted: boolean;
  sheetId: string;
  kind: SheetKind;
  sheetName: string;
  message: string;
};

export const getDeleteSheetTool = (server: DesktopMcpServer): DesktopTool<typeof paramsSchema> => {
  const deleteSheetTool = new DesktopTool({
    server,
    name: 'delete-sheet',
    title,
    description:
      'Delete a worksheet, dashboard, or storyboard by id. Deletes the sheet and its window.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    paramsSchema,
    callback: async ({ session, sheetId }, extra): Promise<CallToolResult> => {
      return await deleteSheetTool.logAndExecute({
        extra,
        args: { session, sheetId },
        getSuccessResult: commandSuccessResult,
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) {
            return sessionResult.error.toErr();
          }

          return await withApplyLock(async () => {
            const refResult = await resolveSheetRef({ session, sheet: sheetId, extra });
            if (refResult.isErr()) {
              return refResult.error.toErr();
            }
            const { ref, previousName, worksheetCount } = refResult.value;

            if (ref.kind === 'worksheet' && worksheetCount === 1) {
              const refused: DeleteSheetResult = {
                deleted: false,
                sheetId: ref.id,
                kind: ref.kind,
                sheetName: previousName,
                message:
                  `Refused: "${previousName}" is the only worksheet in the workbook and Tableau ` +
                  'workbooks must keep at least one. Create another worksheet first, then delete ' +
                  'this one. Nothing was deleted.',
              };
              return new Ok(refused);
            }

            const executor = await extra.getExecutor(sessionResult.value);
            const result = await executor.deleteSheet(ref, extra.signal);
            if (result.isErr()) {
              return new DesktopCommandExecutionError(result.error).toErr();
            }

            const subject =
              result.value.status === 'completed'
                ? `Deleted ${ref.kind} "${previousName}"`
                : `Requested deletion of ${ref.kind} "${previousName}"; Desktop is still applying it`;
            return new Ok(
              commandOk(
                {
                  deleted: result.value.status === 'completed',
                  sheetId: ref.id,
                  kind: ref.kind,
                  sheetName: previousName,
                  message: `${subject}.`,
                },
                result.value,
                subject,
              ),
            );
          });
        },
      });
    },
  });

  return deleteSheetTool;
};
