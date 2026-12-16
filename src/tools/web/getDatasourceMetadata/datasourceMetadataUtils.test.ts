import { GraphQLResponse } from '../../../sdks/tableau/apis/metadataApi.js';
import { MetadataResponse } from '../../../sdks/tableau/apis/vizqlDataServiceApi.js';
import { combineFields, nonEmpty, simplifyReadMetadataResult } from './datasourceMetadataUtils.js';

const graphWithFields = (
  fields: Array<{ name: string; description?: string; role?: string }>,
  description = 'Catalog DS description',
): GraphQLResponse =>
  ({
    data: { publishedDatasources: [{ name: 'DS', description, fields }] },
  }) as unknown as GraphQLResponse;

it('keeps captions, distinct internal names and table scope without repeating them per field', () => {
  const metadata: MetadataResponse = {
    data: [
      { fieldCaption: 'Month', fieldName: 'Month (HEADCOUNT)', logicalTableId: 'headcount' },
      { fieldCaption: 'Month', fieldName: 'Month', logicalTableId: 'costs' },
    ],
    extraData: {
      parameters: [
        {
          parameterCaption: 'Period',
          parameterName: 'Parameter 1',
          parameterType: 'ANY_VALUE',
          dataType: 'INTEGER',
          value: 1,
        },
      ],
    },
  };
  const graph = { data: { publishedDatasources: [] } } as unknown as GraphQLResponse;
  for (const result of [
    simplifyReadMetadataResult(metadata, undefined, undefined, ''),
    combineFields(metadata, graph, undefined, undefined, ''),
  ]) {
    // toEqual: fields carry no logicalTableId, and fieldName only when it differs from name.
    expect(result.fieldGroups).toEqual([
      { logicalTableId: 'headcount', fields: [{ name: 'Month', fieldName: 'Month (HEADCOUNT)' }] },
      { logicalTableId: 'costs', fields: [{ name: 'Month' }] },
    ]);
    expect(result.parameters).toMatchObject([{ name: 'Period', parameterName: 'Parameter 1' }]);
  }
});

describe('nonEmpty', () => {
  it.each([
    [undefined, undefined],
    [null, undefined],
    ['', undefined],
    ['  \n\t ', undefined],
    ['a', 'a'],
    [' padded ', ' padded '],
  ])('nonEmpty(%j) -> %j', (input, expected) => {
    expect(nonEmpty(input)).toBe(expected);
  });
});

describe('field description precedence', () => {
  it('prefers the VDS description over the Metadata API one', () => {
    const metadata: MetadataResponse = {
      data: [{ fieldCaption: 'Sales', fieldName: 'Sales', description: 'Fresh VDS text' }],
    };
    const result = combineFields(
      metadata,
      graphWithFields([{ name: 'Sales', description: 'Stale Catalog text', role: 'MEASURE' }]),
      undefined,
      'published',
      '',
    );
    expect(result.fieldGroups[0].fields[0]).toMatchObject({
      description: 'Fresh VDS text',
      // Other Catalog properties still apply.
      role: 'MEASURE',
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('falls back to the Metadata API description when VDS is %s', (_, vdsDescription) => {
    const metadata: MetadataResponse = {
      data: [{ fieldCaption: 'Sales', fieldName: 'Sales', description: vdsDescription }],
    };
    const result = combineFields(
      metadata,
      graphWithFields([{ name: 'Sales', description: 'Catalog text' }]),
      undefined,
      'published',
      '',
    );
    expect(result.fieldGroups[0].fields[0].description).toBe('Catalog text');
  });

  it('omits the description when neither source has a non-empty one', () => {
    const metadata: MetadataResponse = {
      data: [{ fieldCaption: 'Sales', fieldName: 'Sales', description: ' ' }],
    };
    const result = combineFields(
      metadata,
      graphWithFields([{ name: 'Sales', description: '  ' }]),
      undefined,
      'published',
      '',
    );
    expect(result.fieldGroups[0].fields[0]).not.toHaveProperty('description');
  });

  it('keeps VDS descriptions when the Metadata API has no matching data source', () => {
    const metadata: MetadataResponse = {
      data: [{ fieldCaption: 'Sales', fieldName: 'Sales', description: 'VDS text' }],
    };
    const graph = { data: { publishedDatasources: [] } } as unknown as GraphQLResponse;
    const result = combineFields(metadata, graph, undefined, 'embedded', '');
    expect(result.fieldGroups[0].fields[0].description).toBe('VDS text');
  });

  it('returns VDS descriptions without the Metadata API', () => {
    const metadata: MetadataResponse = {
      data: [
        { fieldCaption: 'Sales', fieldName: 'Sales', description: 'VDS text' },
        { fieldCaption: 'Profit', fieldName: 'Profit', description: '   ' },
      ],
    };
    const [sales, profit] = simplifyReadMetadataResult(metadata, undefined, undefined, '')
      .fieldGroups[0].fields;
    expect(sales.description).toBe('VDS text');
    expect(profit).not.toHaveProperty('description');
  });

  it('uses Metadata API descriptions on the GraphQL-only fallback (no VDS fields)', () => {
    const result = combineFields(
      {} as MetadataResponse,
      graphWithFields([{ name: 'Sales', description: 'Catalog text' }]),
      undefined,
      'published',
      '',
    );
    expect(result.fieldGroups[0].fields[0].description).toBe('Catalog text');
  });
});

describe('datasourceDescription', () => {
  it('uses the caller-resolved description, not the Metadata API one', () => {
    const metadata: MetadataResponse = { data: [{ fieldCaption: 'Sales', fieldName: 'Sales' }] };
    expect(
      combineFields(metadata, graphWithFields([], 'Catalog DS'), undefined, 'published', 'REST DS')
        .datasourceDescription,
    ).toBe('REST DS');
    expect(
      simplifyReadMetadataResult(metadata, undefined, undefined, 'REST DS').datasourceDescription,
    ).toBe('REST DS');
  });

  it('passes the description through when VDS returns no fields', () => {
    expect(
      simplifyReadMetadataResult({} as MetadataResponse, undefined, undefined, 'REST DS')
        .datasourceDescription,
    ).toBe('REST DS');
  });
});
