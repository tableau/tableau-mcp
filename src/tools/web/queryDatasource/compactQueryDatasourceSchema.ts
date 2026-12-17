import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  filterFieldSchema,
  functionSchema,
  periodTypeSchema,
  querySchema,
  secondaryTableCalcSpecificationSchema,
  tableCalcCustomSortSchema,
  tableCalcFieldReferenceSchema,
  tableCalcSpecificationSchema,
} from '../../../sdks/tableau/apis/vizqlDataServiceApi.js';

// Inlined, the query schema repeats these shared rules many times and dominates tools/list.
// The names live here, not on the SDK schemas, so shared VDS validators keep their inline schema.
function buildNamedQueryInputSchema(): z.core.JSONSchema.BaseSchema {
  const metadata = z
    .registry<{ id: string }>()
    .add(functionSchema, { id: 'FieldFunction' })
    .add(tableCalcSpecificationSchema, { id: 'TableCalculation' })
    .add(filterFieldSchema, { id: 'FilterField' })
    .add(tableCalcFieldReferenceSchema, { id: 'TableCalculationField' })
    .add(tableCalcCustomSortSchema, { id: 'TableCalculationCustomSort' })
    .add(secondaryTableCalcSpecificationSchema, { id: 'SecondaryTableCalculation' })
    .add(periodTypeSchema, { id: 'DatePeriodType' });
  for (const calculation of secondaryTableCalcSpecificationSchema.options) {
    metadata.add(calculation, { id: calculation.shape.tableCalcType.value });
  }
  return z.toJSONSchema(querySchema, { target: 'draft-2020-12', io: 'input', metadata });
}

// The query schema is static, and HTTP builds a server per request or session, so convert it once.
let namedQueryInputSchema: z.core.JSONSchema.BaseSchema | undefined;

function getNamedQueryInputSchema(): z.core.JSONSchema.BaseSchema {
  namedQueryInputSchema ??= buildNamedQueryInputSchema();
  return namedQueryInputSchema;
}

/**
 * Advertises the query-datasource input schema with the query's shared rules as named $defs.
 * Discovery only: validation and the output schema stay the wrapped schema's own.
 */
export function compactQueryDatasourceSchema(
  schema: StandardSchemaWithJSON,
): StandardSchemaWithJSON {
  const standard = schema['~standard'];

  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        ...standard.jsonSchema,
        input: (options) => {
          const inline = standard.jsonSchema.input(options);
          // The named definitions are draft 2020-12, and an existing $defs would be overwritten.
          if (options.target !== 'draft-2020-12' || inline.$defs !== undefined) {
            return inline;
          }

          // Keep the envelope inline so clients can see the types of common arguments directly.
          const properties = inline.properties as Record<string, object>;
          const { $defs, $schema: _dialect, ...namedQuery } = getNamedQueryInputSchema();

          return {
            ...inline,
            properties: { ...properties, query: { ...properties.query, ...namedQuery } },
            $defs,
          };
        },
      },
    },
  };
}
