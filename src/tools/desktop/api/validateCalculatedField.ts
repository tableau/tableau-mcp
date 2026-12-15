import { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { qualifyDatasourceColumn } from '../../../desktop/wrappers/qualifyDatasourceColumn.js';
import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../params.js';
import { DesktopTool } from '../tool.js';
import { isDatasourceQualified } from './qualifyColumnField.js';
import { resolveDatasourceRef } from './resolveDatasourceRef.js';

const title = 'Validate Calculated Field';

const paramsSchema = {
  session: sessionParam(),
  datasourceId: objectIdParam('datasource', { min: 1 }),
  formula: z.string().min(1).describe('Calculated field formula to check.'),
  caption: z
    .string()
    .min(1)
    .optional()
    .describe('Caption the field would have; duplicates are errors.'),
  fieldName: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Internal name of the calc being edited, e.g. Calculation_123. Omit for a new field.',
    ),
};

export const getValidateCalculatedFieldTool = (
  server: DesktopMcpServer,
): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'validate-calculated-field',
    title,
    description:
      'Check a new or edited calculated field against a datasource without changing the workbook. Returns isValid, errors (position, length, message), and if valid dataType and isAggregate.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (
      { session, datasourceId, formula, caption, fieldName },
      extra,
    ): Promise<CallToolResult> => {
      return await tool.logAndExecute({
        extra,
        args: { session, datasourceId, formula, caption, fieldName },
        callback: async () => {
          const resolved = await resolveDatasourceRef({
            session,
            datasourceName: datasourceId,
            extra,
          });
          if (resolved.isErr()) {
            return resolved;
          }
          const { id: resolvedDatasourceId, name: internalName } = resolved.value;

          return await runExternalApiReadTool({
            session: resolved.value.resolvedSession,
            extra,
            callback: async (activeExecutor, _signal, read) => {
              const field = fieldName?.trim();
              const qualifiedFieldName =
                field === undefined || isDatasourceQualified(field)
                  ? field
                  : qualifyDatasourceColumn(internalName, field);
              return await read(
                'calculated field validation',
                async (executor, signal) =>
                  await executor.validateDatasourceCalculatedField(
                    resolvedDatasourceId,
                    {
                      formula,
                      ...(caption !== undefined ? { caption } : {}),
                      ...(qualifiedFieldName !== undefined
                        ? { fieldName: qualifiedFieldName }
                        : {}),
                    },
                    signal,
                  ),
              );
            },
          });
        },
      });
    },
  });

  return tool;
};
