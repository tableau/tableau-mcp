import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { querySchema } from '../../../sdks/tableau/apis/vizqlDataServiceApi.js';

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
          if (options.target !== 'draft-2020-12' || inline.$defs !== undefined) {
            return inline;
          }

          // Keep the envelope inline so clients can see the types of common arguments directly.
          const properties = inline.properties as Record<string, object>;
          const {
            $defs,
            $schema: _dialect,
            ...query
          } = z.toJSONSchema(querySchema, {
            target: options.target,
            io: 'input',
            reused: 'ref',
          });

          return {
            ...inline,
            properties: { ...properties, query: { ...properties.query, ...query } },
            $defs,
          };
        },
      },
    },
  };
}
