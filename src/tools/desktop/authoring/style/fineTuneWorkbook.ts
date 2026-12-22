import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import { FineTuneWorkbookSubtype } from '../../../../errors/errorSubtypes.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { ArgsValidationError, McpToolError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';
import {
  COLOR_PALETTES,
  type ColorPaletteId,
  type FormatControl,
  type NumberFormatPart,
  setColorPalette,
  setMarkColor,
} from './fineTuneControls.js';
import { type FontValue, setFont } from './fontControls.js';
import {
  applyWorksheetEdits,
  type FormattedWorksheet,
  formatWorksheetDocument,
  numberFormatSchema,
  type WorksheetEdit,
} from './formatWorksheets.js';
import {
  controlWorksheetId,
  type DatasourceReads,
  readWorksheetControls,
} from './getFineTuneOptions.js';
import { applyMemberColors, type SetMemberColorsResult } from './setMemberColors.js';
import { type FormatWorksheetDocumentResult } from './styleXml.js';

const paramsSchema = {
  session: sessionParam(),
  changes: z
    .array(
      z.object({
        id: z.string().min(1).describe('A control id from get-fine-tune-options'),
        value: z.unknown().describe("The control's new value, shaped like its current value"),
      }),
    )
    .min(1)
    .max(12),
};

type ControlChange = { id: string; value: unknown };

type MemberColorsChange = { field: string; colors: Array<{ member: string; color: string }> };

type PlannedChanges = { edit?: WorksheetEdit; memberColors: MemberColorsChange[] };

type FineTuneWorkbookResult = {
  formatted: FormattedWorksheet[];
  memberColors: SetMemberColorsResult[];
};

const HEX_COLOR = /^#[0-9a-f]{6}$/;

const NUMBER_FORMAT_DEFAULTS: Record<NumberFormatPart, string> = {
  kind: 'number',
  decimals: '0',
  displayUnits: 'none',
  currencySymbol: '$',
};

export const getFineTuneWorkbookTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'fine-tune-workbook',
    title: 'Fine Tune Workbook',
    description: 'Set new values on get-fine-tune-options controls.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, changes }, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<FineTuneWorkbookResult>({
        extra,
        args: { session, changes },
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const executor = await extra.getExecutor(sessionResult.value);
          const signal = extra.signal;

          const bySheet = changesBySheet(changes);
          if (bySheet.isErr()) return bySheet;
          const listed = await executor.listWorksheets(signal);
          if (listed.isErr()) return new DesktopCommandExecutionError(listed.error).toErr();

          const datasourceReads: DatasourceReads = { documents: new Map() };
          const plans: Array<PlannedChanges & { worksheetId: string }> = [];
          for (const [worksheetId, sheetChanges] of bySheet.value) {
            if (!(listed.value.worksheets ?? []).some(({ id }) => id === worksheetId)) {
              return staleControl(`Worksheet "${worksheetId}" is not in the workbook.`);
            }
            const controls = await readWorksheetControls({
              executor,
              worksheetId,
              datasourceReads,
              signal,
            });
            if (controls.isErr()) return controls;
            const planned = planChanges(controls.value, sheetChanges);
            if (planned.isErr()) return planned;
            plans.push({ worksheetId, ...planned.value });
          }

          const result: FineTuneWorkbookResult = { formatted: [], memberColors: [] };
          let applied = 0;
          const edits = plans.flatMap(({ worksheetId, edit }) =>
            edit === undefined ? [] : [{ worksheetId, edit }],
          );
          if (edits.length > 0) {
            const formatted = await applyWorksheetEdits({ executor, edits, signal });
            if (formatted.isErr()) return formatted;
            result.formatted = formatted.value.formatted;
            applied += edits.length;
          }
          for (const { worksheetId, memberColors } of plans) {
            for (const { field, colors } of memberColors) {
              const colored = await applyMemberColors({
                executor,
                worksheetId,
                colors,
                field,
                signal,
              });
              if (colored.isErr()) return afterApplied(colored.error, applied);
              result.memberColors.push(colored.value);
              applied += 1;
            }
          }
          return new Ok(result);
        },
      });
    },
  });
  return tool;
};

function changesBySheet(
  changes: ControlChange[],
): Result<Map<string, ControlChange[]>, McpToolError> {
  const bySheet = new Map<string, ControlChange[]>();
  for (const change of changes) {
    const worksheetId = controlWorksheetId(change.id);
    if (worksheetId === undefined) {
      return staleControl(`Control "${change.id}" is not a get-fine-tune-options control.`);
    }
    bySheet.set(worksheetId, [...(bySheet.get(worksheetId) ?? []), change]);
  }
  return new Ok(bySheet);
}

export function planChanges(
  controls: FormatControl[],
  changes: ControlChange[],
): Result<PlannedChanges, McpToolError> {
  const byId = new Map(controls.map((control) => [control.id, control]));
  const edits: WorksheetEdit[] = [];
  const numberFormats = new Map<string, Partial<Record<NumberFormatPart, string>>>();
  const memberColors = new Map<string, MemberColorsChange['colors']>();

  for (const { id, value } of changes) {
    const control = byId.get(id);
    if (control === undefined) {
      return staleControl(`Control "${id}" is not on this worksheet.`);
    }
    if (!fits(control, value)) {
      return new ArgsValidationError(
        `Value for control "${id}" does not fit a ${control.kind} control.`,
      ).toErr();
    }
    const { target } = control;
    switch (target.property) {
      case 'showLabels':
        if (typeof value === 'boolean') {
          edits.push((xml) => formatWorksheetDocument(xml, { showLabels: value }));
        }
        break;
      case 'markColor':
        if (typeof value === 'string') {
          edits.push((xml) => setMarkColor(xml, value));
        }
        break;
      case 'colorPalette':
        if (isPaletteValue(value)) {
          edits.push((xml) => setColorPalette(xml, value));
        }
        break;
      case 'numberFormat':
        if (typeof value === 'string' && target.field !== undefined && target.part !== undefined) {
          numberFormats.set(target.field, {
            ...numberFormats.get(target.field),
            [target.part]: value,
          });
        }
        break;
      case 'font':
        if (control.kind === 'font' && target.element !== undefined && isFontValue(value)) {
          const { element } = target;
          edits.push((xml) => setFont(xml, element, control.value, value));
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
    const parsed = z
      .array(numberFormatSchema)
      .safeParse(
        [...numberFormats].map(([field, changed]) => numberFormat(field, changed, controls)),
      );
    if (!parsed.success) {
      return new ArgsValidationError(
        `Changes are invalid: ${parsed.error.issues.map(({ message }) => message).join('; ')}`,
      ).toErr();
    }
    edits.push((xml) => formatWorksheetDocument(xml, { numberFormats: parsed.data }));
  }
  return new Ok({
    ...(edits.length > 0 ? { edit: composeEdits(edits) } : {}),
    memberColors: [...memberColors].map(([field, colors]) => ({ field, colors })),
  });
}

function composeEdits(edits: WorksheetEdit[]): WorksheetEdit {
  return (worksheetXml) =>
    edits.reduce<FormatWorksheetDocumentResult>(
      (edited, edit) => (edited.ok ? edit(edited.xml) : edited),
      { ok: true, xml: worksheetXml },
    );
}

function staleControl(message: string): Result<never, McpToolError> {
  return new ArgsValidationError(message, FineTuneWorkbookSubtype.StaleControl).toErr();
}

function fits(control: FormatControl, value: unknown): boolean {
  switch (control.kind) {
    case 'toggle':
      return typeof value === 'boolean';
    case 'choice':
      return typeof value === 'string' && control.options.some((option) => option.value === value);
    case 'slider':
      return typeof value === 'number' && control.min <= value && value <= control.max;
    case 'range':
      return (
        isNumberPair(value) &&
        control.min <= value[0] &&
        value[0] <= value[1] &&
        value[1] <= control.max
      );
    case 'color':
      return typeof value === 'string' && HEX_COLOR.test(value);
    case 'continuousColors':
      return isPaletteValue(value) && control.palettes.some(({ id }) => id === value.palette);
    case 'font':
      return (
        isFontValue(value) &&
        (value.family === null || value.family.trim() !== '') &&
        (value.size === null || control.sizes.includes(value.size)) &&
        (value.color === null || HEX_COLOR.test(value.color))
      );
  }
}

function isFontValue(value: unknown): value is FontValue {
  if (typeof value !== 'object' || value === null) return false;
  const font: Record<string, unknown> = { ...value };
  return (
    Object.keys(font).length === 5 &&
    (font.family === null || typeof font.family === 'string') &&
    (font.size === null || typeof font.size === 'number') &&
    (font.bold === null || typeof font.bold === 'boolean') &&
    (font.italic === null || typeof font.italic === 'boolean') &&
    (font.color === null || typeof font.color === 'string')
  );
}

function isNumberPair(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) && value.length === 2 && value.every((bound) => typeof bound === 'number')
  );
}

function isPaletteValue(value: unknown): value is { palette: ColorPaletteId; reversed: boolean } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'palette' in value &&
    typeof value.palette === 'string' &&
    value.palette in COLOR_PALETTES &&
    'reversed' in value &&
    typeof value.reversed === 'boolean'
  );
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
