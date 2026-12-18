import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { resolveItemByNameOrId } from '../../../../desktop/externalApi/toolUtils.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import { FormatWorkbookSubtype } from '../../../../errors/errorSubtypes.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { ArgsValidationError, McpToolError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';
import {
  applyWorksheetFormats,
  FormattedWorksheet,
  NumberFormatPart,
  WorksheetFormat,
  worksheetFormatChangeSchema,
} from './formatWorksheets.js';
import { type FormatControl, readWorksheetControls } from './getFormatOptions.js';
import { applyMemberColors, SetMemberColorsResult } from './setMemberColors.js';

const controlValueSchema = z.union([
  z.boolean(),
  z.number(),
  z.string(),
  z.tuple([z.number(), z.number()]),
  z.object({ palette: z.string(), reversed: z.boolean() }),
]);

const paramsSchema = {
  session: sessionParam(),
  worksheetId: objectIdParam('worksheet'),
  changes: z
    .array(
      z.object({
        controlId: z.string().describe('From get-format-options'),
        value: controlValueSchema.describe("Fits the control's kind"),
      }),
    )
    .min(1)
    .max(12),
};

type ControlChange = { controlId: string; value: z.infer<typeof controlValueSchema> };

type MemberColorsChange = { field: string; colors: Array<{ member: string; color: string }> };

type PlannedChanges = { format?: WorksheetFormat; memberColors: MemberColorsChange[] };

type FormatWorkbookResult = {
  worksheet?: FormattedWorksheet;
  memberColors?: SetMemberColorsResult[];
};

const HEX_COLOR = /^#[0-9a-f]{6}$/;

const NUMBER_FORMAT_DEFAULTS: Record<NumberFormatPart, string> = {
  kind: 'number',
  decimals: '0',
  displayUnits: 'none',
  currencySymbol: '$',
};

export const getFormatWorkbookTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'format-workbook',
    title: 'Format Workbook',
    description: 'Set get-format-options control values on one worksheet.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, worksheetId, changes }, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<FormatWorkbookResult>({
        extra,
        args: { session, worksheetId, changes },
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const executor = await extra.getExecutor(sessionResult.value);
          const signal = extra.signal;

          const listed = await executor.listWorksheets(signal);
          if (listed.isErr()) return new DesktopCommandExecutionError(listed.error).toErr();
          const worksheet = resolveItemByNameOrId(
            'Worksheet',
            worksheetId,
            listed.value.worksheets ?? [],
          );
          if (worksheet.isErr()) return staleControl(worksheet.error.message);

          const controls = await readWorksheetControls({
            executor,
            worksheetId: worksheet.value.id,
            datasourceReads: { documents: new Map() },
            signal,
          });
          if (controls.isErr()) return controls;
          const planned = planChanges(worksheet.value.id, controls.value, changes);
          if (planned.isErr()) return planned;
          const { format, memberColors } = planned.value;

          const result: FormatWorkbookResult = {};
          let applied = 0;
          if (format !== undefined) {
            const formatted = await applyWorksheetFormats({
              executor,
              worksheets: [format],
              signal,
            });
            if (formatted.isErr()) return formatted;
            result.worksheet = formatted.value.formatted[0];
            applied += 1;
          }
          for (const { field, colors } of memberColors) {
            const colored = await applyMemberColors({
              executor,
              worksheetId: worksheet.value.id,
              colors,
              field,
              signal,
            });
            if (colored.isErr()) return afterApplied(colored.error, applied);
            (result.memberColors ??= []).push(colored.value);
            applied += 1;
          }
          return new Ok(result);
        },
      });
    },
  });
  return tool;
};

export function planChanges(
  worksheetId: string,
  controls: FormatControl[],
  changes: ControlChange[],
): Result<PlannedChanges, McpToolError> {
  const byId = new Map(controls.map((control) => [control.id, control]));
  const format: Record<string, unknown> = {};
  const numberFormats = new Map<string, Partial<Record<NumberFormatPart, string>>>();
  const memberColors = new Map<string, MemberColorsChange['colors']>();

  for (const { controlId, value } of changes) {
    const control = byId.get(controlId);
    if (control === undefined) {
      return staleControl(`Control "${controlId}" is not on this worksheet.`);
    }
    if (control.disabledReason !== undefined) {
      return staleControl(`Control "${controlId}" is disabled: ${control.disabledReason}`);
    }
    if (!fits(control, value)) {
      return new ArgsValidationError(
        `Value for control "${controlId}" does not fit a ${control.kind} control.`,
      ).toErr();
    }
    const { target } = control;
    switch (target.property) {
      case 'showLabels':
        if (typeof value === 'boolean') format.showLabels = value;
        break;
      case 'markColor':
        if (typeof value === 'string') format.markColor = value;
        break;
      case 'colorPalette':
        if (isPaletteValue(value)) format.colorPalette = value;
        break;
      case 'numberFormat':
        if (typeof value === 'string' && target.field !== undefined && target.part !== undefined) {
          numberFormats.set(target.field, {
            ...numberFormats.get(target.field),
            [target.part]: value,
          });
        }
        break;
      case 'memberColors':
        if (
          typeof value === 'string' &&
          target.field !== undefined &&
          target.member !== undefined
        ) {
          memberColors.set(target.field, [
            ...(memberColors.get(target.field) ?? []),
            { member: target.member, color: value },
          ]);
        }
        break;
    }
  }

  if (numberFormats.size > 0) {
    format.numberFormats = [...numberFormats].map(([field, changed]) =>
      numberFormat(field, changed, controls),
    );
  }
  const planned: PlannedChanges = {
    memberColors: [...memberColors].map(([field, colors]) => ({ field, colors })),
  };
  if (Object.keys(format).length > 0) {
    const parsed = worksheetFormatChangeSchema.safeParse({ worksheetId, ...format });
    if (!parsed.success) {
      return new ArgsValidationError(
        `Changes are invalid: ${parsed.error.issues.map(({ message }) => message).join('; ')}`,
      ).toErr();
    }
    planned.format = parsed.data;
  }
  return new Ok(planned);
}

function staleControl(message: string): Result<never, McpToolError> {
  return new ArgsValidationError(message, FormatWorkbookSubtype.StaleControl).toErr();
}

function fits(control: FormatControl, value: ControlChange['value']): boolean {
  switch (control.kind) {
    case 'toggle':
      return typeof value === 'boolean';
    case 'choice':
      return typeof value === 'string' && control.options.some((option) => option.value === value);
    case 'slider':
      return typeof value === 'number' && control.min <= value && value <= control.max;
    case 'range':
      return (
        Array.isArray(value) &&
        control.min <= value[0] &&
        value[0] <= value[1] &&
        value[1] <= control.max
      );
    case 'color':
      return typeof value === 'string' && HEX_COLOR.test(value);
    case 'continuousColors':
      return isPaletteValue(value) && control.palettes.some(({ id }) => id === value.palette);
  }
}

function isPaletteValue(
  value: ControlChange['value'],
): value is { palette: string; reversed: boolean } {
  return typeof value === 'object' && !Array.isArray(value);
}

function numberFormat(
  field: string,
  changed: Partial<Record<NumberFormatPart, string>>,
  controls: FormatControl[],
): Record<string, unknown> {
  const parts = { ...NUMBER_FORMAT_DEFAULTS };
  for (const control of controls) {
    const { target } = control;
    if (
      control.kind === 'choice' &&
      control.value !== null &&
      target.property === 'numberFormat' &&
      target.field === field &&
      target.part !== undefined
    ) {
      parts[target.part] = control.value;
    }
  }
  Object.assign(parts, changed);
  return {
    field,
    kind: parts.kind,
    decimals: Number(parts.decimals),
    ...(parts.kind === 'percentage' ? {} : { displayUnits: parts.displayUnits }),
    ...(parts.kind === 'currency' ? { currencySymbol: parts.currencySymbol } : {}),
  };
}

function afterApplied(error: McpToolError, applied: number): Result<never, McpToolError> {
  if (applied === 0) return error.toErr();
  return new McpToolError({
    type: error.type,
    statusCode: error.statusCode,
    message: `${error.message} ${applied} earlier ${applied === 1 ? 'change was' : 'changes were'} already applied.`,
  }).toErr();
}
