import type { CallToolResult } from '@modelcontextprotocol/server';
import { randomUUID } from 'crypto';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { datasourceIdFromName } from '../../../../desktop/metadata/field-resolver.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import {
  buildTemplateWorksheetArtifact,
  type WorksheetTemplatePlan,
} from '../../../../desktop/templates/buildTemplateWorksheetArtifact.js';
import {
  getTemplateArtifactStore,
  type TemplateArtifactStore,
} from '../../../../desktop/templates/templateArtifactStore.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { ArgsValidationError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { objectIdParam } from '../../params.js';
import { jsonToolResult } from '../../structuredContent.js';
import { DesktopTool } from '../../tool.js';

export const worksheetAggregationSchema = z.enum([
  'sum',
  'avg',
  'min',
  'max',
  'cnt',
  'ctd',
  'med',
  'std',
  'stp',
  'var',
  'vrp',
]);

export const buildWorksheetsFromTemplatesParamsSchema = {
  session: z.string().optional().describe('Desktop PID.'),
  templateName: z.string().trim().min(1).max(128).describe('Template ID.'),
  title: z.string().trim().min(1).max(255).describe('Worksheet name.'),
  datasourceId: objectIdParam('datasource').trim().min(1).max(255),
  fieldMapping: z
    .record(z.string().trim().min(1).max(128), z.string().trim().min(1).max(255))
    .describe('Slot to columnRef.'),
  derivationOverrides: z
    .record(z.string(), worksheetAggregationSchema)
    .optional()
    .describe('Slot aggregations.'),
  topN: z.number().int().min(1).max(50).optional().describe('Rank limit.'),
};
const paramsSchema = buildWorksheetsFromTemplatesParamsSchema;

interface BuildWorksheetsFromTemplatesDependencies {
  store: TemplateArtifactStore;
  createId(): string;
}

export const getBuildWorksheetsFromTemplatesTool = (
  server: DesktopMcpServer,
  dependencies: Partial<BuildWorksheetsFromTemplatesDependencies> = {},
): DesktopTool<typeof paramsSchema> => {
  const store = dependencies.store ?? getTemplateArtifactStore(server);
  const createId = dependencies.createId ?? randomUUID;
  const tool = new DesktopTool({
    server,
    name: 'build-worksheets-from-templates',
    title: 'Building worksheet',
    description: 'Build worksheet.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    callback: async (
      { session, templateName, title, datasourceId, fieldMapping, derivationOverrides, topN },
      extra,
    ): Promise<CallToolResult> => {
      return await tool.logAndExecute({
        extra,
        args: {
          session,
          templateName,
          title,
          datasourceId,
          fieldMapping,
          derivationOverrides,
          topN,
        },
        getSuccessResult: (payload) => jsonToolResult(payload, { isError: false }),
        callback: async () => {
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const resolvedSession = sessionResult.value;
          const executor = await extra.getExecutor(resolvedSession);
          const workbookResult = await executor.getWorkbookDocument(extra.signal);
          if (workbookResult.isErr()) {
            return new DesktopCommandExecutionError(workbookResult.error).toErr();
          }
          const workbookXml = workbookResult.value.xml;
          const instanceId = workbookResult.value.instanceId;
          if (!instanceId) {
            return new DesktopCommandExecutionError({
              type: 'invalid-response',
              error: new Error('Workbook read did not identify its External Client API instance.'),
            }).toErr();
          }

          const artifactId = createId();
          const plan: WorksheetTemplatePlan = {
            templateName,
            title,
            datasourceId,
            fieldMapping,
            derivationOverrides,
            topN,
          };
          const built = buildTemplateWorksheetArtifact({
            artifactId,
            sessionId: resolvedSession,
            instanceId,
            workbookXml,
            plan,
          });
          if (built.isErr()) return built.error.toErr();

          const stored = store.put(built.value.artifact);
          if (!stored.ok) {
            return new ArgsValidationError(
              'Template artifact capacity is busy. Apply or release an in-use artifact, then retry.',
            ).toErr();
          }

          return Ok({
            artifactId,
            templateName,
            title,
            datasourceId: datasourceIdFromName(built.value.artifact.datasource),
            provenance: built.value.provenance,
            bindings: built.value.bindings,
            ...(topN !== undefined ? { topN } : {}),
          });
        },
      });
    },
  });
  return tool;
};
