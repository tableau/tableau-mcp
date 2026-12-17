import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { querySchema } from '../../../sdks/tableau/apis/vizqlDataServiceApi.js';
import { compactQueryDatasourceSchema } from './compactQueryDatasourceSchema.js';

const NAMED_DEFINITIONS = [
  'DIFFERENCE_FROM',
  'DatePeriodType',
  'FieldFunction',
  'FilterField',
  'PERCENTILE',
  'PERCENT_DIFFERENCE_FROM',
  'PERCENT_FROM',
  'PERCENT_OF_TOTAL',
  'RANK',
  'SecondaryTableCalculation',
  'TableCalculation',
  'TableCalculationCustomSort',
  'TableCalculationField',
];

const paramsSchema = z.object({
  datasourceLuid: z.string(),
  query: querySchema.describe('The query to run.'),
  limit: z.number().optional(),
});

function stubSchema(input: Record<string, unknown>): StandardSchemaWithJSON {
  const standard = paramsSchema['~standard'];
  return {
    '~standard': { ...standard, jsonSchema: { ...standard.jsonSchema, input: () => input } },
  };
}

describe('compactQueryDatasourceSchema', () => {
  it('names the shared query definitions and keeps the envelope inline', () => {
    const inline = paramsSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
    const compact = compactQueryDatasourceSchema(paramsSchema)['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    });
    const properties = compact.properties as Record<string, Record<string, unknown>>;
    const inlineProperties = inline.properties as Record<string, unknown>;

    expect(Object.keys(compact.$defs as object).sort()).toEqual(NAMED_DEFINITIONS);
    expect(compact.required).toEqual(inline.required);
    expect(properties.datasourceLuid).toEqual(inlineProperties.datasourceLuid);
    expect(properties.limit).toEqual(inlineProperties.limit);
    expect(properties.query.description).toBe('The query to run.');
    expect(properties.query).not.toHaveProperty('$schema');
    expect(properties.query).not.toHaveProperty('$defs');
    expect(JSON.stringify(properties.query)).toContain('"$ref":"#/$defs/FieldFunction"');
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(inline).length / 2);
  });

  it('builds the named query definitions once and reuses them', () => {
    const first = compactQueryDatasourceSchema(paramsSchema)['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    });
    const second = compactQueryDatasourceSchema(paramsSchema)['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    });

    expect(second).toEqual(first);
    expect(second.$defs).toBe(first.$defs);
  });

  it('keeps the original validator and output schema', () => {
    const standard = paramsSchema['~standard'];
    const compact = compactQueryDatasourceSchema(paramsSchema)['~standard'];

    expect(compact.validate).toBe(standard.validate);
    expect(compact.vendor).toBe(standard.vendor);
    expect(compact.jsonSchema.output).toBe(standard.jsonSchema.output);
  });

  it.each(['draft-07', 'openapi-3.0'] as const)(
    'returns the inline schema for target %s',
    (target) => {
      const options = { target };
      const compact =
        compactQueryDatasourceSchema(paramsSchema)['~standard'].jsonSchema.input(options);

      expect(compact).toEqual(paramsSchema['~standard'].jsonSchema.input(options));
      expect(compact).not.toHaveProperty('$defs');
    },
  );

  it('returns a schema that already has $defs unchanged', () => {
    const inline = {
      type: 'object',
      properties: { query: { $ref: '#/$defs/Query' } },
      $defs: { Query: { type: 'object' } },
    };

    expect(
      compactQueryDatasourceSchema(stubSchema(inline))['~standard'].jsonSchema.input({
        target: 'draft-2020-12',
      }),
    ).toBe(inline);
  });
});
