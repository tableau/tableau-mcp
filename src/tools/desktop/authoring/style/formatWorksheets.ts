import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import type { ExternalApiToolExecutor } from '../../../../desktop/externalApi/externalApiToolExecutor.js';
import { resolveItemByNameOrId } from '../../../../desktop/externalApi/toolUtils.js';
import { parseCanonicalColumnRef } from '../../../../desktop/metadata/field-resolver.js';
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
export const currencySymbolSchema = z.enum(['$', '€', '£', '¥']);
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

export const PANE_PATTERN = /<pane\b[^>]*>[\s\S]*?<\/pane>/g;
const FORMATTING_ATTRS = new Set([
  'mark-labels-show',
  'text-format',
  'mark-color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'color',
]);

const worksheetFormatSchema = z
  .object({
    worksheetId: objectIdParam('worksheet').trim(),
    showLabels: z.boolean().optional(),
    numberFormats: z.array(numberFormatSchema).min(1).max(12).optional(),
  })
  .refine((value) => value.showLabels !== undefined || value.numberFormats !== undefined, {
    message: 'Each worksheet needs showLabels, numberFormats, or both.',
  });

const paramsSchema = {
  session: sessionParam(),
  worksheets: z.array(worksheetFormatSchema).min(1).max(12),
};

type NumberFormat = z.infer<typeof numberFormatSchema>;
export type WorksheetFormatRequest = {
  showLabels?: boolean;
  numberFormats?: NumberFormat[];
};

export type FormatWorksheetDocumentResult =
  { ok: true; xml: string } | { ok: false; message: string };

export type WorksheetEdit = (worksheetXml: string) => FormatWorksheetDocumentResult;

export type FormattedWorksheet = {
  worksheetId: string;
  worksheetName: string;
  verified: true;
  readbackWarning?: string;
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
  worksheets: z.infer<typeof worksheetFormatSchema>[];
  signal: AbortSignal;
}): Promise<Result<{ formatted: FormattedWorksheet[] }, McpToolError>> {
  return await applyWorksheetEdits({
    executor,
    edits: worksheets.map(({ worksheetId, ...request }) => ({
      worksheetId,
      edit: (worksheetXml) => formatWorksheetDocument(worksheetXml, request),
    })),
    signal,
  });
}

export async function applyWorksheetEdits({
  executor,
  edits,
  signal,
}: {
  executor: ExternalApiToolExecutor;
  edits: Array<{ worksheetId: string; edit: WorksheetEdit }>;
  signal: AbortSignal;
}): Promise<Result<{ formatted: FormattedWorksheet[] }, McpToolError>> {
  const listed = await executor.listWorksheets(signal);
  if (listed.isErr()) return new DesktopCommandExecutionError(listed.error).toErr();

  const resolved = [];
  for (const { worksheetId, edit } of edits) {
    const item = resolveItemByNameOrId('Worksheet', worksheetId, listed.value.worksheets ?? []);
    if (item.isErr()) return item.error.toErr();
    resolved.push({
      edit,
      worksheetId: item.value.id,
      worksheetName: item.value.name,
    });
  }

  const worksheetIds = resolved.map(({ worksheetId }) => worksheetId);
  if (new Set(worksheetIds).size !== worksheetIds.length) {
    return new ArgsValidationError('Worksheet targets must not contain duplicates.').toErr();
  }

  const prepared = [];
  for (const { edit, worksheetId, worksheetName } of resolved) {
    const document = await executor.getWorksheetDocument(worksheetId, signal);
    if (document.isErr()) {
      return new DesktopCommandExecutionError(document.error).toErr();
    }
    const edited = edit(document.value.xml);
    if (!edited.ok) return new ArgsValidationError(edited.message).toErr();
    prepared.push({
      worksheetId,
      worksheetName,
      xml: edited.xml,
      sourceHash: sourceSha256(document.value.xml),
      removed: removedFormatting(document.value.xml, edited.xml),
      alreadyFormatted: hasSameFormatting(document.value.xml, edited.xml),
    });
  }

  const formatted: FormattedWorksheet[] = [];
  let updatedWorksheetCount = 0;
  for (const {
    worksheetId,
    worksheetName,
    xml,
    sourceHash,
    removed,
    alreadyFormatted,
  } of prepared) {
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
        lacksFormatting(value.xml, removed) &&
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
      lacksFormatting(readback.value.xml, removed) &&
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

  return { ok: true, xml };
}

export function isMeasureValues(column: string): boolean {
  return column.endsWith(`.${MEASURE_VALUES}`);
}

export function measureValuesMembers(xml: string): string[] {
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
export type StyleEntry = { pattern: RegExp; rendered: string };

export function formatEntry(format: StyleFormat): StyleEntry {
  const attr = escapeRegExp(format.attr);
  const fieldLookahead = format.field
    ? `(?=[^>]*field=(['"])${escapeRegExp(escapeAttribute(format.field))}\\2)`
    : '(?![^>]*\\bfield=)';
  return {
    pattern: new RegExp(`<format\\b(?=[^>]*attr=(['"])${attr}\\1)${fieldLookahead}[^>]*\\/>`),
    rendered: renderFormat(format),
  };
}

export function upsertTableStyleEntry(xml: string, element: string, entry: StyleEntry): string {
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

export function upsertStyleEntry(
  styleOwnerXml: string,
  element: string,
  entry: StyleEntry,
): string {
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

function removedFormatting(sourceXml: string, intendedXml: string): string[] {
  const intended = new Set(formattingKeys(intendedXml));
  return formattingKeys(sourceXml).filter((format) => !intended.has(format));
}

function hasSameFormatting(sourceXml: string, intendedXml: string): boolean {
  return (
    hasRequestedFormatting(sourceXml, intendedXml) &&
    removedFormatting(sourceXml, intendedXml).length === 0
  );
}

function lacksFormatting(readbackXml: string, removed: string[]): boolean {
  const actual = new Set(formattingKeys(readbackXml));
  return removed.every((format) => !actual.has(format));
}

function formattingKeys(xml: string): string[] {
  const panesStart = xml.search(/<panes\b/);
  const tableScope = panesStart === -1 ? xml : xml.slice(0, panesStart);
  const keys = styleFormatKeys(tableScope, 'table');
  const panes = [...xml.matchAll(PANE_PATTERN)];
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
      if (!FORMATTING_ATTRS.has(attr ?? '')) return [];
      return [
        `${scope}\0${element}\0${attr}\0${readXmlAttribute(tag, 'field') ?? ''}\0${readXmlAttribute(tag, 'value') ?? ''}`,
      ];
    });
    const colorEncodings = [
      ...rule.matchAll(/<encoding\b[^>]*?(?:\/>|>[\s\S]*?<\/encoding>)/g),
    ].flatMap(([encoding]) => {
      const tag = /<encoding\b[^>]*>/.exec(encoding)?.[0] ?? '';
      if (readXmlAttribute(tag, 'attr') !== 'color') return [];
      const ramp = [
        readXmlAttribute(tag, 'type'),
        readXmlAttribute(tag, 'palette'),
        readXmlAttribute(tag, 'reverse') === 'true',
      ].join(',');
      return [`${scope}\0${element}\0color\0${readXmlAttribute(tag, 'field') ?? ''}\0${ramp}`];
    });
    return [...formats, ...colorEncodings];
  });
}

export function numberFormatElements(xml: string, column: string): Array<'cell' | 'label'> {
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

export function readXmlAttribute(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`, 'i').exec(tag)?.[2];
  return value === undefined ? undefined : decodeXmlEntities(value);
}

function earlierUpdatesWarning(count: number): string {
  return `${count} earlier ${count === 1 ? 'worksheet' : 'worksheets'} may already be updated.`;
}

export function firstElementBounds(
  xml: string,
  tag: string,
): { start: number; end: number } | undefined {
  const open = new RegExp(`<${tag}\\b[^>]*>`).exec(xml);
  if (open?.index === undefined) return undefined;
  const close = xml.indexOf(`</${tag}>`, open.index);
  if (close === -1) return undefined;
  return { start: open.index, end: close + tag.length + 3 };
}

export function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
