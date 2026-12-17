import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import type { ExternalApiToolExecutor } from '../../../../desktop/externalApi/externalApiToolExecutor.js';
import { resolveItemByNameOrId } from '../../../../desktop/externalApi/toolUtils.js';
import { parseCanonicalColumnRef } from '../../../../desktop/metadata/field-resolver.js';
import { listFields } from '../../../../desktop/metadata/index.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import {
  formatReadbackVerificationWarnings,
  isReadbackUnsettled,
  verifyWorksheetReadback,
} from '../../../../desktop/validation/readback-verify.js';
import { withApplyLock } from '../../../../desktop/wrappers/applyMutex.js';
import { sourceSha256 } from '../../../../desktop/wrappers/cacheFingerprint.js';
import { pollReadback } from '../../../../desktop/wrappers/pollReadback.js';
import { decodeXmlEntities } from '../../../../desktop/xmlElement.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import {
  ArgsValidationError,
  McpToolError,
  XmlModificationError,
} from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { resolveShelfField } from '../../api/resolveShelfField.js';
import { objectIdParam, sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';

const MEASURE_VALUES = '[Multiple Values]';

const displayUnitsSchema = z.enum(['none', 'thousands', 'millions', 'billions']);
const currencySymbolSchema = z.enum(['$', '€', '£', '¥']);
export const numberFormatSchema = z
  .object({
    field: z.string().trim().min(1).max(255),
    kind: z.enum(['number', 'currency', 'percentage']),
    decimals: z.number().int().min(0).max(2).optional(),
    displayUnits: displayUnitsSchema.optional(),
    currencySymbol: currencySymbolSchema.optional(),
  })
  .superRefine((value, context) => {
    if (value.kind === 'currency' && value.currencySymbol === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['currencySymbol'],
        message: 'currencySymbol is required for currency formats',
      });
    }
    if (value.kind !== 'currency' && value.currencySymbol !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['currencySymbol'],
        message: 'currencySymbol is only allowed for currency formats',
      });
    }
    if (value.kind === 'percentage' && value.displayUnits !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['displayUnits'],
        message: 'displayUnits is not allowed for percentage formats',
      });
    }
  });

export const COLOR_PALETTES = {
  blue: {
    label: 'Blue',
    type: 'ordered-sequential',
    colors: ['#eff3ff', '#bdd7e7', '#6baed6', '#3182bd', '#08519c'],
  },
  green: {
    label: 'Green',
    type: 'ordered-sequential',
    colors: ['#edf8e9', '#bae4b3', '#74c476', '#31a354', '#006d2c'],
  },
  orange: {
    label: 'Orange',
    type: 'ordered-sequential',
    colors: ['#feedde', '#fdbe85', '#fd8d3c', '#e6550d', '#a63603'],
  },
  purple: {
    label: 'Purple',
    type: 'ordered-sequential',
    colors: ['#f2f0f7', '#cbc9e2', '#9e9ac8', '#756bb1', '#54278f'],
  },
  gray: {
    label: 'Gray',
    type: 'ordered-sequential',
    colors: ['#f7f7f7', '#cccccc', '#969696', '#636363', '#252525'],
  },
  redBlue: {
    label: 'Red-Blue Diverging',
    type: 'ordered-diverging',
    colors: ['#ca0020', '#f4a582', '#f7f7f7', '#92c5de', '#0571b0'],
  },
  orangeBlue: {
    label: 'Orange-Blue Diverging',
    type: 'ordered-diverging',
    colors: ['#d95f0e', '#fdae6b', '#f7f7f7', '#9ecae1', '#3182bd'],
  },
  redGreen: {
    label: 'Red-Green Diverging',
    type: 'ordered-diverging',
    colors: ['#d7191c', '#fdae61', '#ffffbf', '#a6d96a', '#1a9641'],
  },
} as const;

export type ColorPaletteId = keyof typeof COLOR_PALETTES;

export const colorPaletteSchema = z.object({
  palette: z.enum(Object.keys(COLOR_PALETTES) as [ColorPaletteId, ...ColorPaletteId[]]),
  reversed: z.boolean().optional(),
});

const worksheetFormatFields = {
    worksheetId: objectIdParam('worksheet').trim(),
    showLabels: z.boolean().optional(),
    numberFormats: z.array(numberFormatSchema).min(1).max(12).optional(),
};

export const worksheetFormatSchema = z
  .object(worksheetFormatFields)
  .refine((value) => value.showLabels !== undefined || value.numberFormats !== undefined, {
    message: 'Each worksheet needs showLabels, numberFormats, or both.',
  });

export const worksheetFormatChangeSchema = z
  .object({ ...worksheetFormatFields, colorPalette: colorPaletteSchema.optional() })
  .refine(
    (value) =>
      value.showLabels !== undefined ||
      value.numberFormats !== undefined ||
      value.colorPalette !== undefined,
    { message: 'Each worksheet needs showLabels, numberFormats, or colorPalette.' },
  );

const paramsSchema = {
  session: sessionParam(),
  worksheets: z.array(worksheetFormatSchema).min(1).max(12),
};

type NumberFormat = z.infer<typeof numberFormatSchema>;
type ColorPalette = z.infer<typeof colorPaletteSchema>;
export type WorksheetFormat = z.infer<typeof worksheetFormatChangeSchema>;
export type WorksheetFormatRequest = {
  showLabels?: boolean;
  numberFormats?: NumberFormat[];
  colorPalette?: ColorPalette;
};

export type FormatWorksheetDocumentResult =
  { ok: true; xml: string } | { ok: false; message: string };

export type FormattedWorksheet = {
  worksheetId: string;
  worksheetName: string;
  verified: true;
  readbackWarning?: string;
};

export type NumberFormatSetting = Omit<NumberFormat, 'field'>;

export type FormatControlBase = {
  id: string;
  label: string;
  disabledReason?: string;
};

export type ToggleFormatControl = FormatControlBase & {
  kind: 'toggle';
  group: 'labels';
  property: 'showLabels';
  value: boolean;
};

export type NumberFormatControl = FormatControlBase & {
  kind: 'numberFormat';
  group: 'numberFormats';
  property: 'numberFormats';
    field: string;
  value: NumberFormatSetting | null;
  customFormat: boolean;
};

export type ContinuousColorsControl = FormatControlBase & {
  kind: 'continuousColors';
  group: 'colors';
  property: 'colorPalette';
  field: string;
  /** `palette` is null when the current colors match no listed palette. */
  value: { palette: ColorPaletteId | null; reversed: boolean };
  palettes: Array<{ id: ColorPaletteId; label: string; colors: string[] }>;
};

export type FormatOptions = {
  showLabels?: ToggleFormatControl;
  continuousColors?: ContinuousColorsControl;
  numberFormats: NumberFormatControl[];
};

const title = 'Format';

export const getFormatWorksheetsTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'format-worksheets',
    title,
    description: 'Format labels and numbers.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true, // overwrites existing labels and number formats
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, worksheets }, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<{ formatted: FormattedWorksheet[] }>({
        extra,
        args: { session, worksheets },
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const executor = await extra.getExecutor(sessionResult.value);
          return await applyWorksheetFormats({ executor, worksheets, signal: extra.signal });
        },
      });
    },
  });
  return tool;
};

export async function applyWorksheetFormats({
  executor,
  worksheets,
  signal,
}: {
  executor: ExternalApiToolExecutor;
  worksheets: WorksheetFormat[];
  signal: AbortSignal;
}): Promise<Result<{ formatted: FormattedWorksheet[] }, McpToolError>> {
  const listed = await executor.listWorksheets(signal);
          if (listed.isErr()) return new DesktopCommandExecutionError(listed.error).toErr();

          const resolved = [];
          for (const request of worksheets) {
            const item = resolveItemByNameOrId(
              'Worksheet',
              request.worksheetId,
              listed.value.worksheets ?? [],
            );
            if (item.isErr()) return item.error.toErr();
            resolved.push({
              request,
              worksheetId: item.value.id,
              worksheetName: item.value.name,
            });
          }

          const worksheetIds = resolved.map(({ worksheetId }) => worksheetId);
          if (new Set(worksheetIds).size !== worksheetIds.length) {
    return new ArgsValidationError('Worksheet targets must not contain duplicates.').toErr();
          }

          const prepared = [];
          for (const { request, worksheetId, worksheetName } of resolved) {
    const document = await executor.getWorksheetDocument(worksheetId, signal);
            if (document.isErr()) {
              return new DesktopCommandExecutionError(document.error).toErr();
            }
            const edited = formatWorksheetDocument(document.value.xml, {
              showLabels: request.showLabels,
              numberFormats: request.numberFormats,
      colorPalette: request.colorPalette,
            });
            if (!edited.ok) return new ArgsValidationError(edited.message).toErr();
            prepared.push({
              worksheetId,
              worksheetName,
              xml: edited.xml,
              sourceHash: sourceSha256(document.value.xml),
              alreadyFormatted: hasRequestedFormatting(document.value.xml, edited.xml),
            });
          }

          const formatted: FormattedWorksheet[] = [];
          let updatedWorksheetCount = 0;
  for (const { worksheetId, worksheetName, xml, sourceHash, alreadyFormatted } of prepared) {
            if (alreadyFormatted) {
              formatted.push({ worksheetId, worksheetName, verified: true });
              continue;
            }
            const applied = await withApplyLock(async () => {
      const latest = await executor.getWorksheetDocument(worksheetId, signal);
              if (latest.isErr()) return { kind: 'error' as const, error: latest.error };
              if (sourceSha256(latest.value.xml) !== sourceHash) {
                return { kind: 'drift' as const };
              }
      const result = await executor.applyWorksheetDocument(worksheetId, xml, signal);
              return result.isErr()
                ? { kind: 'error' as const, error: result.error }
                : { kind: 'applied' as const };
            });
            if (applied.kind === 'error') {
              return new DesktopCommandExecutionError(
                applied.error,
                earlierUpdatesWarning(updatedWorksheetCount),
              ).toErr();
            }
            if (applied.kind === 'drift') {
              return new XmlModificationError(
                `Worksheet "${worksheetName}" changed while formatting was being applied. ${earlierUpdatesWarning(updatedWorksheetCount)}`,
              ).toErr();
            }

            const readback = await pollReadback({
      read: async () => await executor.getWorksheetDocument(worksheetId, signal),
              settled: (value) =>
                hasRequestedFormatting(value.xml, xml) &&
                !isReadbackUnsettled(verifyWorksheetReadback(xml, value.xml)),
      signal: signal,
            });
            if (!readback.ok) {
              return new DesktopCommandExecutionError(
                readback.error,
                earlierUpdatesWarning(updatedWorksheetCount),
              ).toErr();
            }
            // W-24366132: shelf and sort warnings are non-blocking once the poll budget is spent.
            const lastFindings = verifyWorksheetReadback(xml, readback.value.xml);
            const onlyWarnings =
              hasRequestedFormatting(readback.value.xml, xml) &&
              !lastFindings.some((finding) => finding.severity === 'error');
            if (!readback.settled && !onlyWarnings) {
              return new XmlModificationError(
                `Desktop accepted formatting for "${worksheetName}", but the requested formatting did not survive readback or Tableau dropped worksheet semantics. ${earlierUpdatesWarning(updatedWorksheetCount)}`,
              ).toErr();
            }
            updatedWorksheetCount += 1;
            const readbackWarning = formatReadbackVerificationWarnings(lastFindings).trim();
            formatted.push({
              worksheetId,
              worksheetName,
              verified: true,
              ...(readbackWarning ? { readbackWarning } : {}),
            });
          }

          return new Ok({ formatted });
}

export function formatWorksheetDocument(
  worksheetXml: string,
  request: WorksheetFormatRequest,
): FormatWorksheetDocumentResult {
  let xml = worksheetXml;
  if (request.showLabels !== undefined) {
    const pane = firstElementBounds(xml, 'pane');
    if (pane === undefined) {
      return { ok: false, message: 'The worksheet has no pane to format.' };
    }
    const paneXml = xml.slice(pane.start, pane.end);
    const nextPane = upsertStyleEntry(
      paneXml,
      'mark',
      formatEntry({ attr: 'mark-labels-show', value: request.showLabels ? 'true' : 'false' }),
    );
    xml = xml.slice(0, pane.start) + nextPane + xml.slice(pane.end);
  }

  for (const format of request.numberFormats ?? []) {
    const resolved = resolveFormatField(xml, format.field);
    if (!resolved.ok) {
      if (resolved.reason === 'ambiguous') {
        return {
          ok: false,
          message: `Field "${format.field}" matches more than one field used by this worksheet. Use one exact canonical field reference: ${resolved.candidates.join(', ')}.`,
        };
      }
      const available = resolved.onShelf
        .map((field) => parseCanonicalColumnRef(field)?.localFieldName ?? field)
        .filter((field, index, fields) => fields.indexOf(field) === index);
      return {
        ok: false,
        message: `Field "${format.field}" is not used by this worksheet. Available fields: ${available.join(', ') || 'none'}.`,
      };
    }
    const value = renderNumberFormat(format);
    const elements = numberFormatElements(xml, resolved.column);
    if (elements.length === 0) {
      return {
        ok: false,
        message: `Field "${format.field}" is not used as a mark value or on a worksheet shelf.`,
      };
    }
    for (const element of elements) {
      xml = upsertTableStyleEntry(
        xml,
        element,
        formatEntry({ attr: 'text-format', field: resolved.column, value }),
      );
    }
  }

  if (request.colorPalette !== undefined) {
    const column = continuousColorColumn(xml);
    if (column === undefined) {
      return { ok: false, message: 'The worksheet has no continuous field on Color.' };
    }
    xml = upsertTableStyleEntry(xml, 'mark', colorEncodingEntry(column, request.colorPalette));
  }
  return { ok: true, xml };
}

export function readFormatOptions(worksheetXml: string): FormatOptions {
  const pane = firstElementBounds(worksheetXml, 'pane');
  const showLabels: ToggleFormatControl | undefined =
    pane === undefined
      ? undefined
      : {
          id: 'showLabels',
          kind: 'toggle',
          group: 'labels',
          label: 'Show mark labels',
          property: 'showLabels',
          value:
            readStyleFormat(
              worksheetXml.slice(pane.start, pane.end),
              'mark',
              'mark-labels-show',
            ) === 'true',
        };

  const panesStart = worksheetXml.search(/<panes\b/);
  const tableScope = panesStart === -1 ? worksheetXml : worksheetXml.slice(0, panesStart);
  const measures = [
    ...listFields(worksheetXml).map(({ column }) => column),
    ...measureValuesMembers(worksheetXml),
  ]
    .filter((column, index, columns) => columns.indexOf(column) === index)
    .filter(
      (column) =>
        parseCanonicalColumnRef(column)?.pivot === 'qk' &&
        numberFormatElements(worksheetXml, column).length > 0,
    );

  const numberFormats = measures.map((column): NumberFormatControl => {
    const raw =
      readStyleFormat(tableScope, 'label', 'text-format', column) ??
      readStyleFormat(tableScope, 'cell', 'text-format', column);
    const value = raw === undefined ? undefined : parseNumberFormat(raw);
    return {
      id: `numberFormat:${column}`,
      kind: 'numberFormat',
      group: 'numberFormats',
      label: parseCanonicalColumnRef(column)?.localFieldName ?? column,
      property: 'numberFormats',
      field: column,
      value: value ?? null,
      customFormat: raw !== undefined && value === undefined,
    };
  });
  const continuousColors = readContinuousColorsControl(worksheetXml, tableScope);
  return {
    ...(showLabels === undefined ? {} : { showLabels }),
    ...(continuousColors === undefined ? {} : { continuousColors }),
    numberFormats,
  };
}

function continuousColorColumn(worksheetXml: string): string | undefined {
  const column = [...worksheetXml.matchAll(/<color\b[^>]*>/g)]
    .map(([tag]) => readXmlAttribute(tag, 'column'))
    .find((value) => value !== undefined);
  return column !== undefined &&
    (parseCanonicalColumnRef(column)?.pivot === 'qk' || isMeasureValues(column))
    ? column
    : undefined;
}

function isMeasureValues(column: string): boolean {
  return column.endsWith(`.${MEASURE_VALUES}`);
}

function measureValuesMembers(xml: string): string[] {
  const filter =
    /<filter\b[^>]*\bcolumn=(['"])[^'"]*\[:Measure Names\]\1[^>]*>([\s\S]*?)<\/filter>/.exec(
      xml,
    )?.[2];
  return [...(filter ?? '').matchAll(/<groupfilter\b[^>]*>/g)]
    .map(([tag]) => readXmlAttribute(tag, 'member')?.replace(/^"|"$/g, ''))
    .filter(
      (member): member is string =>
        member !== undefined && parseCanonicalColumnRef(member)?.pivot === 'qk',
    );
}

function resolveFormatField(xml: string, field: string): ReturnType<typeof resolveShelfField> {
  const resolved = resolveShelfField(xml, field);
  if (resolved.ok || resolved.reason === 'ambiguous') return resolved;
  const wanted = field.trim();
  const members = measureValuesMembers(xml);
  const matches = members.filter(
    (member) =>
      member === wanted ||
      parseCanonicalColumnRef(member)?.localFieldName.toLowerCase() ===
        wanted.replace(/^\[|\]$/g, '').toLowerCase(),
  );
  if (matches.length === 1) return { ok: true, column: matches[0], type: undefined };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous', candidates: matches };
  return { ...resolved, onShelf: [...resolved.onShelf, ...members] };
}

function readContinuousColorsControl(
  worksheetXml: string,
  tableScope: string,
): ContinuousColorsControl | undefined {
  const column = continuousColorColumn(worksheetXml);
  if (column === undefined) return undefined;
  const encoding = colorEncodingPattern(column).exec(tableScope)?.[0];
  const colors = [...(encoding ?? '').matchAll(/<color>\s*([^<]*?)\s*<\/color>/g)].map(
    ([, color]) => color.toLowerCase(),
  );
  const matches = (candidate: readonly string[]): boolean =>
    candidate.length === colors.length &&
    candidate.every((color, index) => color === colors[index]);
  const palettes = Object.entries(COLOR_PALETTES) as Array<
    [ColorPaletteId, (typeof COLOR_PALETTES)[ColorPaletteId]]
  >;
  const forward = palettes.find(([, palette]) => matches(palette.colors));
  const reversed = palettes.find(([, palette]) => matches([...palette.colors].reverse()));
  return {
    id: `continuousColors:${column}`,
    kind: 'continuousColors',
    group: 'colors',
    label: isMeasureValues(column)
      ? 'Measure Values'
      : (parseCanonicalColumnRef(column)?.localFieldName ?? column),
    property: 'colorPalette',
    field: column,
    value: {
      palette: (forward ?? reversed)?.[0] ?? null,
      reversed: forward === undefined && reversed !== undefined,
    },
    palettes: palettes.map(([id, palette]) => ({
      id,
      label: palette.label,
      colors: [...palette.colors],
    })),
  };
}

function colorEncodingPattern(column: string): RegExp {
  return new RegExp(
    `<encoding\\b(?=[^>]*\\battr=(['"])color\\1)(?=[^>]*\\bfield=(['"])${escapeRegExp(escapeAttribute(column))}\\2)[^>]*?(?:\\/>|>[\\s\\S]*?<\\/encoding>)`,
  );
}

function colorEncodingEntry(column: string, { palette, reversed }: ColorPalette): StyleEntry {
  const { type, colors } = COLOR_PALETTES[palette];
  const ordered = reversed ? [...colors].reverse() : colors;
  return {
    pattern: colorEncodingPattern(column),
    rendered:
      `<encoding attr='color' field='${escapeAttribute(column)}' type='custom-interpolated'>` +
      `<color-palette custom='true' name='' type='${type}'>` +
      ordered.map((color) => `<color>${color}</color>`).join('') +
      '</color-palette></encoding>',
  };
}

function readStyleFormat(
  styleOwnerXml: string,
  element: string,
  attr: string,
  field?: string,
): string | undefined {
  const rules = styleOwnerXml.matchAll(
    new RegExp(
      `<style-rule\\b[^>]*element=(['"])${escapeRegExp(element)}\\1[^>]*>[\\s\\S]*?<\\/style-rule>`,
      'g',
    ),
  );
  for (const [rule] of rules) {
    for (const [tag] of rule.matchAll(/<format\b[^>]*\/?\s*>/g)) {
      if (readXmlAttribute(tag, 'attr') !== attr) continue;
      if (field !== undefined && readXmlAttribute(tag, 'field') !== field) continue;
      return readXmlAttribute(tag, 'value');
    }
  }
  return undefined;
}

function parseNumberFormat(value: string): NumberFormatSetting | undefined {
  const percentage = /^p0(?:\.(0{1,2}))?%$/.exec(value);
  if (percentage) return { kind: 'percentage', decimals: percentage[1]?.length ?? 0 };

  const match =
    /^(n|c"([$€£¥])")#,##0(,{0,3})(?:\.(0{1,2}))?([KMB]?);-(?:"\2")?#,##0\3(?:\.\4)?\5$/.exec(
      value,
    );
  if (!match) return undefined;
  const [, prefix, currencySymbol, scale, decimalZeros, suffix] = match;
  const displayUnits = (
    { '': 'none', ',K': 'thousands', ',,M': 'millions', ',,,B': 'billions' } as const
  )[`${scale}${suffix}` as '' | ',K' | ',,M' | ',,,B'];
  if (displayUnits === undefined) return undefined;
  const decimals = decimalZeros?.length ?? 0;
  if (prefix === 'n') return { kind: 'number', decimals, displayUnits };
  return {
    kind: 'currency',
    decimals,
    displayUnits,
    currencySymbol: currencySymbol as NumberFormatSetting['currencySymbol'],
  };
}

function renderNumberFormat(format: NumberFormat): string {
  const decimalCount = format.decimals ?? 0;
  const decimals = decimalCount > 0 ? `.${'0'.repeat(decimalCount)}` : '';
  if (format.kind === 'percentage') return `p0${decimals}%`;
  const unit = {
    none: { scale: '', suffix: '' },
    thousands: { scale: ',', suffix: 'K' },
    millions: { scale: ',,', suffix: 'M' },
    billions: { scale: ',,,', suffix: 'B' },
  }[format.displayUnits ?? 'none'];
  const body = `#,##0${unit.scale}${decimals}${unit.suffix}`;
  if (format.kind === 'number') return `n${body};-${body}`;
  const symbol = escapeAttribute(format.currencySymbol ?? '');
  return `c&quot;${symbol}&quot;${body};-&quot;${symbol}&quot;${body}`;
}

type StyleFormat = { attr: string; value: string; field?: string };
type StyleEntry = { pattern: RegExp; rendered: string };

function formatEntry(format: StyleFormat): StyleEntry {
  const attr = escapeRegExp(format.attr);
  const fieldLookahead = format.field
    ? `(?=[^>]*field=(['"])${escapeRegExp(escapeAttribute(format.field))}\\2)`
    : '';
  return {
    pattern: new RegExp(`<format\\b(?=[^>]*attr=(['"])${attr}\\1)${fieldLookahead}[^>]*\\/>`),
    rendered: renderFormat(format),
  };
}

function upsertTableStyleEntry(xml: string, element: string, entry: StyleEntry): string {
  const panes = xml.search(/<panes\b/);
  const limit = panes === -1 ? xml.length : panes;
  const beforePanes = xml.slice(0, limit);
  const styleMatches = [...beforePanes.matchAll(/<style(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/style>)/g)];
  const tableStyle = styleMatches.at(-1);
  if (tableStyle?.index !== undefined) {
    const styleXml = tableStyle[0];
    const nextStyle = upsertStyleEntry(styleXml, element, entry);
    return (
      xml.slice(0, tableStyle.index) + nextStyle + xml.slice(tableStyle.index + styleXml.length)
    );
  }
  const viewClose = xml.indexOf('</view>');
  if (viewClose === -1) return xml;
  const insertAt = viewClose + '</view>'.length;
  return (
    xml.slice(0, insertAt) +
    `<style>${renderStyleRule(element, entry)}</style>` +
    xml.slice(insertAt)
  );
}

function upsertStyleEntry(styleOwnerXml: string, element: string, entry: StyleEntry): string {
  const rulePattern = new RegExp(
    `<style-rule\\b[^>]*element=(['"])${escapeRegExp(element)}\\1[^>]*>[\\s\\S]*?<\\/style-rule>`,
  );
  const rule = rulePattern.exec(styleOwnerXml);
  if (rule?.index !== undefined) {
    const nextRule = upsertEntryInRule(rule[0], entry);
    return (
      styleOwnerXml.slice(0, rule.index) +
      nextRule +
      styleOwnerXml.slice(rule.index + rule[0].length)
    );
  }

  const rendered = renderStyleRule(element, entry);
  const selfClosing = /<style\s*\/>/.exec(styleOwnerXml);
  if (selfClosing?.index !== undefined) {
    return (
      styleOwnerXml.slice(0, selfClosing.index) +
      `<style>${rendered}</style>` +
      styleOwnerXml.slice(selfClosing.index + selfClosing[0].length)
    );
  }
  const styleClose = styleOwnerXml.indexOf('</style>');
  if (styleClose !== -1) {
    return styleOwnerXml.slice(0, styleClose) + rendered + styleOwnerXml.slice(styleClose);
  }
  const ownerOpenEnd = styleOwnerXml.indexOf('>') + 1;
  return (
    styleOwnerXml.slice(0, ownerOpenEnd) +
    `<style>${rendered}</style>` +
    styleOwnerXml.slice(ownerOpenEnd)
  );
}

function upsertEntryInRule(ruleXml: string, { pattern, rendered }: StyleEntry): string {
  if (pattern.test(ruleXml)) return ruleXml.replace(pattern, () => rendered);
  return ruleXml.replace('</style-rule>', () => `${rendered}</style-rule>`);
}

function renderStyleRule(element: string, { rendered }: StyleEntry): string {
  return `<style-rule element='${escapeAttribute(element)}'>${rendered}</style-rule>`;
}

function renderFormat(format: StyleFormat): string {
  const field = format.field ? ` field='${escapeAttribute(format.field)}'` : '';
  return `<format attr='${escapeAttribute(format.attr)}'${field} value='${format.value}'/>`;
}

function hasRequestedFormatting(readbackXml: string, intendedXml: string): boolean {
  const requested = formattingKeys(intendedXml);
  const actual = new Set(formattingKeys(readbackXml));
  return requested.every((format) => actual.has(format));
}

function formattingKeys(xml: string): string[] {
  const panesStart = xml.search(/<panes\b/);
  const tableScope = panesStart === -1 ? xml : xml.slice(0, panesStart);
  const keys = styleFormatKeys(tableScope, 'table');
  const panes = [...xml.matchAll(/<pane\b[^>]*>[\s\S]*?<\/pane>/g)];
  panes.forEach((pane, index) => {
    const openTag = /<pane\b[^>]*>/.exec(pane[0])?.[0] ?? '';
    const identity = readXmlAttribute(openTag, 'id') ?? readXmlAttribute(openTag, 'name') ?? '';
    keys.push(...styleFormatKeys(pane[0], `pane:${index}:${identity}`));
  });
  return keys;
}

function styleFormatKeys(xml: string, scope: string): string[] {
  return [...xml.matchAll(/<style-rule\b[^>]*>[\s\S]*?<\/style-rule>/g)].flatMap(([rule]) => {
    const ruleTag = /<style-rule\b[^>]*>/.exec(rule)?.[0] ?? '';
    const element = readXmlAttribute(ruleTag, 'element') ?? '';
    const formats = [...rule.matchAll(/<format\b[^>]*\/?\s*>/g)].flatMap(([tag]) => {
      const attr = readXmlAttribute(tag, 'attr');
      if (attr !== 'mark-labels-show' && attr !== 'text-format') return [];
      return [
        `${scope}\0${element}\0${attr}\0${readXmlAttribute(tag, 'field') ?? ''}\0${readXmlAttribute(tag, 'value') ?? ''}`,
      ];
    });
    const colorEncodings = [
      ...rule.matchAll(/<encoding\b[^>]*?(?:\/>|>[\s\S]*?<\/encoding>)/g),
    ].flatMap(([encoding]) => {
      const tag = /<encoding\b[^>]*>/.exec(encoding)?.[0] ?? '';
      if (readXmlAttribute(tag, 'attr') !== 'color') return [];
      const colors = [...encoding.matchAll(/<color>\s*([^<]*?)\s*<\/color>/g)]
        .map(([, color]) => color.toLowerCase())
        .join(',');
      return [`${scope}\0${element}\0color\0${readXmlAttribute(tag, 'field') ?? ''}\0${colors}`];
    });
    return [...formats, ...colorEncodings];
  });
}

function numberFormatElements(xml: string, column: string): Array<'cell' | 'label'> {
  const datasource = parseCanonicalColumnRef(column)?.datasource;
  const columns =
    datasource !== undefined && measureValuesMembers(xml).includes(column)
      ? [column, `[${datasource}].${MEASURE_VALUES}`]
      : [column];
  const markValue = [...xml.matchAll(/<encodings\b[^>]*>[\s\S]*?<\/encodings>/g)].some(
    ([encodings]) =>
      columns.some((candidate) =>
        new RegExp(`\\bcolumn=(['"])${escapeRegExp(escapeAttribute(candidate))}\\1`).test(
          encodings,
        ),
      ),
  );
  const shelf = [...xml.matchAll(/<(rows|cols)\b[^>]*>([\s\S]*?)<\/\1>/g)].some((match) =>
    columns.some((candidate) => decodeXmlEntities(match[2]).includes(candidate)),
  );
  return [...(markValue ? (['cell'] as const) : []), ...(shelf ? (['label'] as const) : [])];
}

function readXmlAttribute(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`, 'i').exec(tag)?.[2];
  return value === undefined ? undefined : decodeXmlEntities(value);
}

function earlierUpdatesWarning(count: number): string {
  return `${count} earlier ${count === 1 ? 'worksheet' : 'worksheets'} may already be updated.`;
}

function firstElementBounds(xml: string, tag: string): { start: number; end: number } | undefined {
  const open = new RegExp(`<${tag}\\b[^>]*>`).exec(xml);
  if (open?.index === undefined) return undefined;
  const close = xml.indexOf(`</${tag}>`, open.index);
  if (close === -1) return undefined;
  return { start: open.index, end: close + tag.length + 3 };
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
