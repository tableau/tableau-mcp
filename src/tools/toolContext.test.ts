import { z } from 'zod';

import { MISSING_ARGUMENT_MESSAGE, toInputJsonSchema, toToolInputSchema } from './toolContext.js';

describe('toToolInputSchema', () => {
  const schema = toToolInputSchema({
    datasourceName: z.string().min(1),
    logicalTable: z.string().min(1),
    maxRows: z.number().optional(),
  })!;

  it('names each missing required argument as missing', async () => {
    const result = await schema['~standard'].validate({ datasourceName: 'Superstore' });

    expect(result.issues).toEqual([{ message: MISSING_ARGUMENT_MESSAGE, path: ['logicalTable'] }]);
  });

  it('keeps the standard message for a present argument of the wrong type', async () => {
    const result = await schema['~standard'].validate({
      datasourceName: 'Superstore',
      logicalTable: 7,
    });

    expect(result.issues).toEqual([
      { message: 'Invalid input: expected string, received number', path: ['logicalTable'] },
    ]);
  });

  it('returns parsed arguments when the call is valid', async () => {
    const args = { datasourceName: 'Superstore', logicalTable: 'Orders' };

    expect(await schema['~standard'].validate(args)).toEqual({ value: args });
  });

  it('advertises the same input schema as z.object over the raw shape', () => {
    const shape = { logicalTable: z.string() };

    expect(toInputJsonSchema(toToolInputSchema(shape))).toEqual(toInputJsonSchema(z.object(shape)));
  });

  it('passes a full schema and an absent schema through unchanged', () => {
    const full = z.object({ logicalTable: z.string() });

    expect(toToolInputSchema(full)).toBe(full);
    expect(toToolInputSchema(undefined)).toBeUndefined();
  });
});
