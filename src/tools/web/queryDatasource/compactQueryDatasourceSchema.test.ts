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

const draft = { target: 'draft-2020-12' } as const;
const original = paramsSchema['~standard'];
const compact = compactQueryDatasourceSchema(paramsSchema)['~standard'];

describe('compactQueryDatasourceSchema', () => {
  it('names shared query rules at the root and preserves the inline arguments', () => {
    const inline = original.jsonSchema.input(draft);
    const schema = compact.jsonSchema.input(draft);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    const inlineProperties = inline.properties as Record<string, unknown>;

    expect(Object.keys(schema.$defs as object).sort()).toEqual(NAMED_DEFINITIONS);
    expect(schema.required).toEqual(inline.required);
    expect(properties.datasourceLuid).toEqual(inlineProperties.datasourceLuid);
    expect(properties.limit).toEqual(inlineProperties.limit);
    expect(properties.query.description).toBe('The query to run.');
    expect(properties.query).not.toHaveProperty('$schema');
    expect(properties.query).not.toHaveProperty('$defs');
  });

  it('reuses the definitions across wrappers without caching the outer arguments', () => {
    const first = compact.jsonSchema.input(draft);
    const other = paramsSchema.omit({ limit: true });
    const second = compactQueryDatasourceSchema(other)['~standard'].jsonSchema.input(draft);

    expect(second.$defs).toBe(first.$defs);
    expect(first.properties).toHaveProperty('limit');
    expect(second.properties).not.toHaveProperty('limit');
  });

  it('keeps the original validator and output schema', () => {
    expect(compact.validate).toBe(original.validate);
    expect(compact.vendor).toBe(original.vendor);
    expect(compact.jsonSchema.output).toBe(original.jsonSchema.output);
  });

  it.each(['draft-07', 'openapi-3.0'] as const)('leaves %s schemas unchanged', (target) => {
    expect(compact.jsonSchema.input({ target })).toEqual(original.jsonSchema.input({ target }));
  });

  it('does not overwrite definitions supplied by the original schema', () => {
    const inline = {
      type: 'object',
      properties: { query: { $ref: '#/$defs/Query' } },
      $defs: { Query: { type: 'object' } },
    };
    const schema: StandardSchemaWithJSON = {
      '~standard': { ...original, jsonSchema: { ...original.jsonSchema, input: () => inline } },
    };

    expect(compactQueryDatasourceSchema(schema)['~standard'].jsonSchema.input(draft)).toBe(inline);
  });
});
