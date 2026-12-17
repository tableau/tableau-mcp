import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { resolveItemByNameOrId } from '../../../../desktop/externalApi/toolUtils.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { ArgsValidationError, McpToolError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';
import {
  applyDashboardZoneFormat,
  cornerRadiusSchema,
  DashboardZoneFormatRequest,
  ZoneFormatReceipt,
  zoneIdsSchema,
} from './formatDashboardZones.js';
import {
  applyWorksheetFormats,
  FormattedWorksheet,
  WorksheetFormat,
  worksheetFormatChangeSchema,
} from './formatWorksheets.js';
import { applyMemberColors, memberColorsSchema, SetMemberColorsResult } from './setMemberColors.js';

const changeSchema = z.object({
  sheetId: objectIdParam('sheet'),
  showLabels: z.boolean().optional(),
  numberFormats: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe('{field,kind:number|currency|percentage,decimals:0-2,displayUnits,currencySymbol}'),
  colors: z.record(z.string(), z.string()).optional().describe('member: #rrggbb'),
  colorField: z.string().optional(),
  palette: z.string().optional(),
  reverse: z.boolean().optional(),
  markColor: z.string().optional().describe('#rrggbb for every mark; only with no field on Color'),
  cornerRadius: z.number().optional(),
  zoneIds: z.array(z.string()).optional(),
});

const paramsSchema = {
  session: sessionParam(),
  changes: z.array(changeSchema).min(1).max(12),
};

type Change = z.infer<typeof changeSchema>;

type FormatWorkbookResult = {
  worksheets?: FormattedWorksheet[];
  memberColors?: Array<SetMemberColorsResult & { worksheetId: string }>;
  dashboards?: ZoneFormatReceipt[];
};

export const getFormatWorkbookTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'format-workbook',
    title: 'Format Workbook',
    description: 'Format sheets in one call.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, changes }, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<FormatWorkbookResult>({
        extra,
        args: { session, changes },
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const executor = await extra.getExecutor(sessionResult.value);
          const signal = extra.signal;

          const [worksheetList, dashboardList] = await Promise.all([
            executor.listWorksheets(signal),
            executor.listDashboards(signal),
          ]);
          if (worksheetList.isErr()) {
            return new DesktopCommandExecutionError(worksheetList.error).toErr();
          }
          if (dashboardList.isErr()) {
            return new DesktopCommandExecutionError(dashboardList.error).toErr();
          }
          const routed = routeChanges(
            changes,
            worksheetList.value.worksheets ?? [],
            dashboardList.value.dashboards ?? [],
          );
          if (routed.isErr()) return routed;
          const { worksheets, memberColors, dashboards } = routed.value;

          const result: FormatWorkbookResult = {};
          let applied = 0;
          const fail = (error: McpToolError): Result<never, McpToolError> =>
            applied === 0
              ? error.toErr()
              : new McpToolError({
                  type: error.type,
                  statusCode: error.statusCode,
                  message: `${error.message} ${applied} earlier ${applied === 1 ? 'change was' : 'changes were'} already applied.`,
                }).toErr();

          if (worksheets.length > 0) {
            const formatted = await applyWorksheetFormats({ executor, worksheets, signal });
            if (formatted.isErr()) return formatted;
            result.worksheets = formatted.value.formatted;
            applied += worksheets.length;
          }
          for (const change of memberColors) {
            const colored = await applyMemberColors({ executor, ...change, signal });
            if (colored.isErr()) return fail(colored.error);
            (result.memberColors ??= []).push({
              worksheetId: change.worksheetId,
              ...colored.value,
            });
            applied += 1;
          }
          for (const { dashboardId, request } of dashboards) {
            const rounded = await applyDashboardZoneFormat({
              executor,
              dashboardId,
              request,
              signal,
            });
            if (rounded.isErr()) return fail(rounded.error);
            (result.dashboards ??= []).push(rounded.value);
            applied += 1;
          }
          return new Ok(result);
        },
      });
    },
  });
  return tool;
};

type RoutedChanges = {
  worksheets: WorksheetFormat[];
  memberColors: Array<{
    worksheetId: string;
    colors: Array<{ member: string; color: string }>;
    field?: string;
  }>;
  dashboards: Array<{ dashboardId: string; request: DashboardZoneFormatRequest }>;
};

export function routeChanges(
  changes: Change[],
  worksheets: Array<{ id: string; name: string }>,
  dashboards: Array<{ id: string; name: string }>,
): Result<RoutedChanges, McpToolError> {
  const routed: RoutedChanges = { worksheets: [], memberColors: [], dashboards: [] };
  for (const change of changes) {
    const {
      sheetId,
      showLabels,
      numberFormats,
      colors,
      colorField,
      palette,
      reverse,
      markColor,
      cornerRadius,
      zoneIds,
    } = change;
    const worksheetProperties =
      showLabels !== undefined ||
      numberFormats !== undefined ||
      palette !== undefined ||
      reverse !== undefined ||
      markColor !== undefined;
    const colorProperties = colors !== undefined || colorField !== undefined;
    const dashboardProperties = cornerRadius !== undefined || zoneIds !== undefined;
    if (!worksheetProperties && !colorProperties && !dashboardProperties) {
      return new ArgsValidationError(`Change for "${sheetId}" sets nothing.`).toErr();
    }

    if (dashboardProperties) {
      if (worksheetProperties || colorProperties) {
        return new ArgsValidationError(
          `Change for "${sheetId}" mixes dashboard and worksheet formatting.`,
        ).toErr();
      }
      const dashboard = resolveItemByNameOrId('Dashboard', sheetId, dashboards);
      if (dashboard.isErr()) return dashboard.error.toErr();
      const request = dashboardRequestSchema.safeParse({ cornerRadius, zoneIds });
      if (!request.success) return invalid(sheetId, request.error);
      routed.dashboards.push({
        dashboardId: dashboard.value.id,
        request: {
          cornerRadius: request.data.cornerRadius,
          scope: request.data.zoneIds === undefined ? 'all' : 'zoneIds',
          zoneIds: request.data.zoneIds,
        },
      });
      continue;
    }

    const worksheet = resolveItemByNameOrId('Worksheet', sheetId, worksheets);
    if (worksheet.isErr()) return worksheet.error.toErr();
    if (worksheetProperties) {
      const format = worksheetFormatChangeSchema.safeParse({
        worksheetId: worksheet.value.id,
        showLabels,
        numberFormats,
        colorPalette:
          palette === undefined && reverse === undefined
            ? undefined
            : { palette, reversed: reverse },
        markColor,
      });
      if (!format.success) return invalid(sheetId, format.error);
      routed.worksheets.push(format.data);
    }
    if (colorProperties) {
      const memberColors = memberColorsSchema.safeParse(
        Object.entries(colors ?? {}).map(([member, color]) => ({ member, color })),
      );
      if (!memberColors.success) return invalid(sheetId, memberColors.error);
      routed.memberColors.push({
        worksheetId: worksheet.value.id,
        colors: memberColors.data,
        field: colorField,
      });
    }
  }
  return new Ok(routed);
}

const dashboardRequestSchema = z.object({
  cornerRadius: cornerRadiusSchema,
  zoneIds: zoneIdsSchema,
});

function invalid(sheetId: string, error: z.ZodError): Result<never, McpToolError> {
  const details = error.issues
    .map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message))
    .join('; ');
  return new ArgsValidationError(`Change for "${sheetId}" is invalid: ${details}`).toErr();
}
