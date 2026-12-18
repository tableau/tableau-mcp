import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import type { ExternalApiToolExecutor } from '../../../../desktop/externalApi/externalApiToolExecutor.js';
import { parseCanonicalColumnRef } from '../../../../desktop/metadata/field-resolver.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import { extractColorMaps } from '../../../../desktop/validation/colorMapReadback.js';
import { decodedId } from '../../../../desktop/wrappers/readColorMapsBack.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { McpToolError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { DistributiveOmit } from '../../../../utils/types.js';
import { objectIdParam, sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';
import {
  type ChoiceFormatControl,
  type ColorFormatControl,
  type ContinuousColorsControl,
  type FormatControlGroup,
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
const MEMBER_COLORS_OFFER_WHEN = 'this field was put on Color or its members were recolored';

export type FormatControl =
  | ToggleFormatControl
  | ChoiceFormatControl
  | SliderFormatControl
  | RangeFormatControl
  | ColorFormatControl
  | ContinuousColorsControl;

export type OfferedFormatControl = DistributiveOmit<FormatControl, 'target'>;

export type WorksheetFormatControls = {
  worksheetId: string;
  worksheetName?: string;
  controls: OfferedFormatControl[];
};

export type DatasourceReads = {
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
      'List the formatting controls format-workbook can set on each worksheet, with current values.',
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
            const controls = await readWorksheetControls({
              executor,
              worksheetId: worksheet.id,
              datasourceReads,
              signal: extra.signal,
            });
            if (controls.isErr()) return controls;
            results.push({
              worksheetId: worksheet.id,
              worksheetName: worksheet.name,
              controls: controls.value.map(({ target: _target, ...control }) => control),
            });
          }
          return new Ok({ worksheets: results });
        },
      });
    },
  });
  return tool;
};

export async function readWorksheetControls({
  executor,
  worksheetId,
  datasourceReads,
  signal,
}: {
  executor: ExternalApiToolExecutor;
  worksheetId: string;
  datasourceReads: DatasourceReads;
  signal: AbortSignal;
}): Promise<Result<FormatControl[], McpToolError>> {
  const document = await executor.getWorksheetDocument(worksheetId, signal);
  if (document.isErr()) return new DesktopCommandExecutionError(document.error).toErr();
  const worksheetXml = document.value.xml;
  const { showLabels, continuousColors, markColor, numberFormats } =
    readFormatOptions(worksheetXml);
  const colors = continuousColors
    ? [continuousColors]
    : markColor
      ? [markColor]
      : await readMemberColorsControls({
          executor,
          worksheetId,
          worksheetXml,
          datasourceReads,
          signal,
        });
  return new Ok([...(showLabels === undefined ? [] : [showLabels]), ...colors, ...numberFormats]);
}

async function readMemberColorsControls({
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
}): Promise<ColorFormatControl[]> {
  const colorRef = [...worksheetXml.matchAll(/<color\s(?:[^>'"]|'[^']*'|"[^"]*")*>/g)]
    .map(([tag]) => attrOf(tag, 'column'))
    .find((column) => column !== undefined);
  if (colorRef === undefined) return [];

  const disabled = (disabledReason: string): ColorFormatControl[] => {
    const { instance } = splitColumnRef(colorRef);
    const label = parseCanonicalColumnRef(colorRef)?.localFieldName ?? instance;
    return [
      {
        id: `memberColors:${instance}`,
        kind: 'color',
        textKey: 'memberColors',
        label,
        group: memberColorsGroup(instance, label),
        target: { property: 'memberColors', field: instance },
        value: null,
        disabledReason,
      },
    ];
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
  const group = {
    ...memberColorsGroup(target.instance, target.label),
    ...(members.length > MEMBER_LIMIT || data?.complete === false
      ? { note: 'Only some members are shown.' }
      : {}),
  };
  return members.slice(0, MEMBER_LIMIT).map((member) => ({
    id: `memberColors:${target.instance}:${member}`,
    kind: 'color',
    textKey: 'memberColors',
    label: member,
    group,
    target: { property: 'memberColors', field: target.instance, member },
    value: current.get(member) ?? null,
  }));
}

function memberColorsGroup(instance: string, label: string): FormatControlGroup {
  return {
    id: `memberColors:${instance}`,
    textKey: 'memberColors',
    label,
    offerWhen: MEMBER_COLORS_OFFER_WHEN,
  };
}
