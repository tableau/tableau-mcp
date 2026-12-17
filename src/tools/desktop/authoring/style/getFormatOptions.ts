import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import type { ExternalApiToolExecutor } from '../../../../desktop/externalApi/externalApiToolExecutor.js';
import { parseCanonicalColumnRef } from '../../../../desktop/metadata/field-resolver.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import { extractColorMaps } from '../../../../desktop/validation/colorMapReadback.js';
import { decodedId } from '../../../../desktop/wrappers/readColorMapsBack.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';
import {
  type ChoiceFormatControl,
  type ColorFormatControl,
  type ContinuousColorsControl,
  type FormatControlBase,
  type RangeFormatControl,
  readFormatOptions,
  type SliderFormatControl,
  type ToggleFormatControl,
} from './formatWorksheets.js';
import { readDataMembers } from './memberColorsData.js';
import { attrOf, splitColumnRef } from './memberColorsSplice.js';
import { resolveColorTarget } from './memberColorsTarget.js';

const paramsSchema = {
  session: sessionParam(),
  worksheetIds: z.array(objectIdParam('worksheet').trim().min(1).max(255)).min(1).max(12),
};

const MEMBER_LIMIT = 24;

export type QualitativeColorsControl = FormatControlBase & {
  kind: 'qualitativeColors';
  /** `color` is lowercase `#rrggbb`, or null for the palette default. */
  items: Array<{ key: string; label: string; color: string | null }>;
  truncated: boolean;
};

export type FormatControl =
  | ToggleFormatControl
  | ChoiceFormatControl
  | SliderFormatControl
  | RangeFormatControl
  | ColorFormatControl
  | QualitativeColorsControl
  | ContinuousColorsControl;

export type WorksheetFormatControls = {
  worksheetId: string;
  worksheetName?: string;
  controls: FormatControl[];
};

type DatasourceReads = {
  inventory?: ReturnType<ExternalApiToolExecutor['listWorkbookDatasources']>;
  documents: Map<string, ReturnType<ExternalApiToolExecutor['getDatasourceDocument']>>;
};

export const getGetFormatOptionsTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'get-format-options',
    title: 'Get Format Options',
    description:
      'List the formatting format-workbook can set on each worksheet, with current values.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ session, worksheetIds }, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<{ worksheets: WorksheetFormatControls[] }>({
        extra,
        args: { session, worksheetIds },
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const executor = await extra.getExecutor(sessionResult.value);
          const listed = await executor.listWorksheets(extra.signal);
          if (listed.isErr()) return new DesktopCommandExecutionError(listed.error).toErr();

          const datasourceReads: DatasourceReads = { documents: new Map() };
          const results: WorksheetFormatControls[] = [];
          for (const worksheetId of worksheetIds) {
            const worksheet = (listed.value.worksheets ?? []).find(({ id }) => id === worksheetId);
            if (worksheet === undefined) {
              results.push({ worksheetId, controls: [] });
              continue;
            }
            const document = await executor.getWorksheetDocument(worksheet.id, extra.signal);
            if (document.isErr()) return new DesktopCommandExecutionError(document.error).toErr();
            const { showLabels, continuousColors, markColor, numberFormats } = readFormatOptions(
              document.value.xml,
            );
            const colors =
              continuousColors ??
              markColor ??
              (await readMemberColorsControl({
                executor,
                worksheetId: worksheet.id,
                worksheetXml: document.value.xml,
                datasourceReads,
                signal: extra.signal,
              }));
            results.push({
              worksheetId: worksheet.id,
              worksheetName: worksheet.name,
              controls: [
                ...(showLabels === undefined ? [] : [showLabels]),
                ...(colors === undefined ? [] : [colors]),
                ...numberFormats,
              ],
            });
          }
          return new Ok({ worksheets: results });
        },
      });
    },
  });
  return tool;
};

async function readMemberColorsControl({
  executor,
  worksheetId,
  worksheetXml,
  datasourceReads,
  signal,
}: {
  executor: ExternalApiToolExecutor;
  worksheetId: string;
  worksheetXml: string;
  datasourceReads: DatasourceReads;
  signal: AbortSignal;
}): Promise<QualitativeColorsControl | undefined> {
  const colorRef = [...worksheetXml.matchAll(/<color\s(?:[^>'"]|'[^']*'|"[^"]*")*>/g)]
    .map(([tag]) => attrOf(tag, 'column'))
    .find((column) => column !== undefined);
  if (colorRef === undefined) return undefined;

  const disabled = (disabledReason: string): QualitativeColorsControl => {
    const { instance } = splitColumnRef(colorRef);
    return {
      id: `memberColors:${instance}`,
      kind: 'qualitativeColors',
      label: parseCanonicalColumnRef(colorRef)?.localFieldName ?? instance,
      group: { id: 'colors', label: 'Colors' },
      target: { property: 'memberColors', field: instance },
      items: [],
      truncated: false,
      disabledReason,
    };
  };

  const resolved = resolveColorTarget(worksheetXml);
  if (!resolved.ok) return disabled(resolved.message);
  const { target } = resolved;

  datasourceReads.inventory ??= executor.listWorkbookDatasources(signal);
  const inventory = await datasourceReads.inventory;
  if (inventory.isErr()) return disabled(new DesktopCommandExecutionError(inventory.error).message);
  const datasourceId = (inventory.value.datasources ?? []).find(
    (item) => typeof item.id === 'string' && decodedId(item.id) === target.datasource,
  )?.id;
  if (datasourceId === undefined) {
    return disabled(`Datasource "${target.datasource}" is not in the workbook.`);
  }

  const data =
    target.datatype === 'string'
      ? await readDataMembers({ executor, worksheetId, target, signal })
      : undefined;
  const documentRead =
    datasourceReads.documents.get(datasourceId) ??
    executor.getDatasourceDocument(datasourceId, signal);
  datasourceReads.documents.set(datasourceId, documentRead);
  const document = await documentRead;
  if (document.isErr()) return disabled(new DesktopCommandExecutionError(document.error).message);

  const current =
    (extractColorMaps(document.value.xml, { winner: 'first' }) ?? []).find(
      (map) => map.datasource === target.datasource && map.field === target.instance,
    )?.members ?? new Map<string, string>();
  const members = [...new Set([...(data?.values ?? []), ...current.keys()])];
  return {
    id: `memberColors:${target.instance}`,
    kind: 'qualitativeColors',
    label: target.label,
    group: { id: 'colors', label: 'Colors' },
    target: { property: 'memberColors', field: target.instance },
    items: members
      .slice(0, MEMBER_LIMIT)
      .map((member) => ({ key: member, label: member, color: current.get(member) ?? null })),
    truncated: members.length > MEMBER_LIMIT || data?.complete === false,
  };
}
