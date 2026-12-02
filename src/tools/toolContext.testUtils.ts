import { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import { toInputJsonSchema, ToolParamsSchema, toStandardSchema } from './toolContext.js';

export function expectAdvertisedInputSchema(paramsSchema: ToolParamsSchema | undefined): unknown {
  const expected = toInputJsonSchema(toStandardSchema(paramsSchema));
  return expect.toSatisfy(
    (registered: StandardSchemaWithJSON) =>
      JSON.stringify(toInputJsonSchema(registered)) === JSON.stringify(expected),
  );
}
