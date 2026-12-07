import { CallToolResult } from '@modelcontextprotocol/server';
import { AxiosError } from 'axios';
import { Err, Ok } from 'ts-results-es';

import { WorkbookDatasourceNotEnabledError } from '../../../errors/mcpToolError.js';
import * as loggerModule from '../../../logging/logger.js';
import { ProductVersion } from '../../../sdks/tableau/types/serverInfo.js';
import { WebMcpServer } from '../../../server.web.js';
import {
  stubDefaultEnvVars,
  testProductVersion,
  testProductVersion2025_3,
} from '../../../testShared.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getVizqlDataServiceDisabledError } from '../getVizqlDataServiceDisabledError.js';
import { exportedForTesting as resourceAccessCheckerExportedForTesting } from '../resourceAccessChecker.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { FieldsResult, fieldsResultSchema } from './datasourceMetadataUtils.js';
import { getGetDatasourceMetadataTool } from './getDatasourceMetadata.js';

const { resetResourceAccessCheckerSingleton } = resourceAccessCheckerExportedForTesting;
const testProductVersion2025_2 = {
  value: '2025.2.0',
  build: '20252.25.0101.0001',
} satisfies ProductVersion;

const mockReadMetadataResponses = vi.hoisted(() => ({
  success: {
    data: [
      {
        fieldName: 'Calculation_123456789',
        fieldCaption: 'Profit Ratio',
        columnClass: 'CALCULATION',
        dataType: 'REAL',
        defaultAggregation: 'SUM',
        logicalTableId: '',
        formula: 'SUM([Profit])/SUM([Sales])',
      },
      {
        fieldName: 'Product Name',
        fieldCaption: 'Product Name',
        dataType: 'STRING',
        defaultAggregation: 'COUNT',
        logicalTableId: 'Orders_123456789',
        columnClass: 'COLUMN',
      },
      {
        fieldName: 'Quantity',
        fieldCaption: 'Quantity',
        dataType: 'INTEGER',
        defaultAggregation: 'SUM',
        logicalTableId: 'Orders_123456789',
        columnClass: 'COLUMN',
      },
    ],
    extraData: {
      parameters: [
        {
          parameterType: 'QUANTITATIVE_DATE',
          parameterName: 'Parameter 1',
          parameterCaption: 'Test Date',
          dataType: 'DATE',
          value: '2025-10-17',
          minDate: '2024-01-01',
          maxDate: '2026-01-01',
          periodType: null,
          periodValue: null,
        },
        {
          parameterType: 'QUANTITATIVE_RANGE',
          parameterName: 'Parameter 2',
          parameterCaption: 'Test Float',
          dataType: 'REAL',
          value: 2.5,
          min: 1.5,
          max: null,
          step: 1,
        },
        {
          parameterType: 'LIST',
          parameterName: 'Parameter 3',
          parameterCaption: 'Test Int',
          dataType: 'INTEGER',
          value: 1,
          members: [1, 2, 3],
        },
        {
          parameterType: 'ANY_VALUE',
          parameterName: 'Parameter 4',
          parameterCaption: 'Test String',
          dataType: 'STRING',
          value: 'Hello World!',
        },
      ],
    },
  },
  empty: {
    data: [],
  },
  nullData: {
    data: null,
  },
}));

const mockDatasourceModelResponses = vi.hoisted(() => ({
  success: {
    logicalTables: [
      {
        logicalTableId: 'Orders_123456789',
        caption: 'Orders',
        description: 'Orders logical table',
      },
      {
        logicalTableId: 'Returns_987654321',
        caption: 'Returns',
        description: 'Returns logical table',
      },
    ],
    logicalTableRelationships: [
      {
        fromLogicalTable: { logicalTableId: 'Orders_123456789' },
        toLogicalTable: { logicalTableId: 'Returns_987654321' },
        expression: {
          op: 'and',
          relationships: [
            {
              operator: '=',
              fromField: 'Order ID',
              toField: 'Order ID',
            },
          ],
        },
      },
    ],
  },
  // Reproduces tableau/tableau-mcp#364: relationships without an `expression` key.
  noExpression: {
    logicalTables: [
      { logicalTableId: 'Orders_123456789', caption: 'Orders' },
      { logicalTableId: 'Returns_987654321', caption: 'Returns' },
    ],
    logicalTableRelationships: [
      {
        fromLogicalTable: { logicalTableId: 'Orders_123456789' },
        toLogicalTable: { logicalTableId: 'Returns_987654321' },
      },
    ],
  },
}));

const mockListFieldsResponses = vi.hoisted(() => ({
  success: {
    data: {
      publishedDatasources: [
        {
          name: 'Test Datasource',
          description: 'Test Description',
          owner: {
            name: 'Test Owner',
          },
          fields: [
            {
              name: 'Profit Ratio',
              isHidden: false,
              description: 'Calculated profit ratio field',
              descriptionInherited: [
                {
                  attribute: 'description',
                  value: 'Inherited profit description',
                },
              ],
              fullyQualifiedName: '[Profit Ratio]',
              __typename: 'CalculatedField',
              upstreamTables: [{ name: 'Orders' }],
              dataCategory: 'QUANTITATIVE',
              role: 'MEASURE',
              dataType: 'REAL',
              defaultFormat: 'p2',
              semanticRole: null,
              aggregation: 'Sum',
              aggregationParam: null,
              formula: 'SUM([Sales] - [Cost])',
              isAutoGenerated: false,
              hasUserReference: true,
            },
            {
              name: 'Product Name',
              isHidden: false,
              description: 'Name of the product',
              descriptionInherited: [],
              fullyQualifiedName: '[Product Name]',
              __typename: 'ColumnField',
              upstreamTables: [{ name: 'Orders' }],
              dataCategory: 'NOMINAL',
              role: 'DIMENSION',
              dataType: 'STRING',
              defaultFormat: null,
              semanticRole: null,
              aggregation: null,
              aggregationParam: null,
            },
            {
              name: 'Quantity',
              isHidden: false,
              description: 'Quantity ordered',
              descriptionInherited: [],
              fullyQualifiedName: '[Quantity]',
              __typename: 'ColumnField',
              upstreamTables: [{ name: 'Orders' }],
              dataCategory: 'QUANTITATIVE',
              role: 'MEASURE',
              dataType: 'INTEGER',
              defaultFormat: '#,##0',
              semanticRole: null,
              aggregation: 'Sum',
              aggregationParam: null,
            },
            {
              name: 'Binned Field',
              isHidden: false,
              description: 'A binned field',
              descriptionInherited: [],
              fullyQualifiedName: '[Binned Field]',
              __typename: 'BinField',
              upstreamTables: [{ name: 'Orders' }],
              dataCategory: 'ORDINAL',
              role: 'DIMENSION',
              dataType: 'INTEGER',
              formula: 'BIN([Some Field])',
              binSize: 10,
            },
          ],
        },
      ],
    },
  },
  empty: {
    data: {
      publishedDatasources: [],
    },
  },
  emptyFields: {
    data: {
      publishedDatasources: [
        {
          name: 'Test Datasource',
          fields: [],
        },
      ],
    },
  },
}));

const mocks = vi.hoisted(() => ({
  mockReadMetadata: vi.fn(),
  mockGetDatasourceModel: vi.fn(),
  mockGraphql: vi.fn(),
  mockTryQueryDatasource: vi.fn(),
  mockQueryDatasource: vi.fn(),
  mockListDatasources: vi.fn(),
  mockQueryWorkbookConnections: vi.fn(),
  mockGetWorkbook: vi.fn(),
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: vi.fn().mockImplementation(async ({ callback }) =>
    callback({
      siteId: 'test-site-id',
      vizqlDataServiceMethods: {
        readMetadata: mocks.mockReadMetadata,
        getDatasourceModel: mocks.mockGetDatasourceModel,
      },
      metadataMethods: {
        graphql: mocks.mockGraphql,
      },
      datasourcesMethods: {
        tryQueryDatasource: mocks.mockTryQueryDatasource,
        queryDatasource: mocks.mockQueryDatasource,
        listDatasources: mocks.mockListDatasources,
      },
      workbooksMethods: {
        queryWorkbookConnections: mocks.mockQueryWorkbookConnections,
        getWorkbook: mocks.mockGetWorkbook,
      },
    }),
  ),
}));

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('getDatasourceMetadataTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    stubDefaultEnvVars();
    resetResourceAccessCheckerSingleton();
    mocks.mockGetDatasourceModel.mockResolvedValue(new Ok(mockDatasourceModelResponses.success));
    // Default the REST classifier to a non-authoritative failure so tests that don't exercise the
    // published-vs-embedded disambiguation leave datasourceType unset unless they opt in.
    mocks.mockTryQueryDatasource.mockResolvedValue(Err('error'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('field selection', () => {
    beforeEach(() => {
      mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);
    });

    async function metadata(
      params: Parameters<typeof getToolResult>[0] = {},
    ): Promise<FieldsResult> {
      const result = await getToolResult(params);
      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      return fieldsResultSchema.parse(JSON.parse(result.content[0].text));
    }

    it('preserves full field details and non-field metadata when selecting captions', async () => {
      const baseline = await metadata();
      const selected = await metadata({ fieldNames: ['Profit Ratio', 'Missing'] });
      expect(selected.fieldGroups.flatMap((group) => group.fields)).toEqual(
        flattenResponseFields(baseline).filter((field) => field.name === 'Profit Ratio'),
      );
      expect({ ...selected, fieldGroups: baseline.fieldGroups, mcp: undefined }).toEqual(baseline);
      expect(selected.mcp?.resultInfo).toEqual({
        totalFields: 3,
        matchedFields: 1,
        unknownFieldNames: ['Missing'],
      });
      expect(baseline).not.toHaveProperty('mcp');
    });

    it.each([
      ['PROFIT RATIO', ['Profit Ratio']],
      ['ORDERED', ['Quantity']],
      ['not present', []],
    ])('searches captions and descriptions without case sensitivity: %s', async (search, names) => {
      const selected = await metadata({ search });
      expect(flattenResponseFields(selected).map((field) => field.name)).toEqual(names);
      expect(selected.fieldGroups.every((group) => group.fields.length)).toBe(true);
    });

    it('combines selectors with AND and distinguishes missing names from search exclusions', async () => {
      const selected = await metadata({
        fieldNames: ['Quantity', 'Product Name', 'Missing'],
        search: 'ordered',
      });
      expect(flattenResponseFields(selected).map((field) => field.name)).toEqual(['Quantity']);
      expect(selected.mcp?.resultInfo?.unknownFieldNames).toEqual(['Missing']);
    });

    it('matches exact captions case-sensitively and reports missing names once', async () => {
      const selected = await metadata({ fieldNames: ['quantity', 'quantity'] });
      expect(selected.fieldGroups).toEqual([]);
      expect(selected.mcp?.resultInfo?.unknownFieldNames).toEqual(['quantity']);
    });

    it('returns every duplicate-caption match across logical tables', async () => {
      const response = structuredClone(mockReadMetadataResponses.success);
      response.data.push({
        ...response.data[2],
        fieldName: 'Other Quantity',
        logicalTableId: 'other',
      });
      mocks.mockReadMetadata.mockResolvedValue(new Ok(response));
      const selected = await metadata({ fieldNames: ['Quantity'] });
      expect(flattenResponseFields(selected)).toHaveLength(2);
      expect(flattenResponseFields(selected).map((field) => field.fieldName)).toEqual([
        response.data[2].fieldName,
        'Other Quantity',
      ]);
      expect(selected.fieldGroups.map((group) => group.logicalTableId)).toEqual([
        'Orders_123456789',
        'other',
      ]);
    });

    it.each(['disabled', 'failed', 'empty'])(
      'selects fields on Metadata API %s paths',
      async (mode) => {
        if (mode === 'disabled') vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');
        if (mode === 'failed') mocks.mockGraphql.mockRejectedValue(new Error('unavailable'));
        if (mode === 'empty') mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
        const selected = await metadata({ fieldNames: ['Quantity'] });
        expect(flattenResponseFields(selected).map((field) => field.name)).toEqual(['Quantity']);
        expect(selected.parameters).toHaveLength(4);
      },
    );

    it('validates empty selectors and trims search input', async () => {
      const tool = getGetDatasourceMetadataTool(new WebMcpServer(), testProductVersion);
      const paramsSchema = await Provider.from(tool.paramsSchema);
      expect(paramsSchema.fieldNames.safeParse([]).success).toBe(false);
      expect(paramsSchema.fieldNames.safeParse(['']).success).toBe(false);
      expect(paramsSchema.search.safeParse('  ').success).toBe(false);
      expect(paramsSchema.search.parse(' Quantity ')).toBe('Quantity');
    });

    it('searches the Metadata API fallback when VDS returns no field data', async () => {
      mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.nullData));
      const selected = await metadata({ search: 'BINNED' });
      expect(flattenResponseFields(selected).map((field) => field.name)).toEqual(['Binned Field']);
      expect(selected.mcp?.resultInfo).toMatchObject({ totalFields: 4, matchedFields: 1 });
    });

    it('reduces a wide response through selection while leaving the full catalog available', async () => {
      const response = structuredClone(mockReadMetadataResponses.success);
      response.data = Array.from({ length: 553 }, (_, index) => ({
        ...response.data[0],
        fieldName: `internal_${index}`,
        fieldCaption: `Field ${index}`,
      }));
      mocks.mockReadMetadata.mockResolvedValue(new Ok(response));
      const baseline = await metadata();
      const selected = await metadata({ fieldNames: ['Field 0', 'Field 552'] });
      expect(flattenResponseFields(baseline)).toHaveLength(553);
      expect(flattenResponseFields(selected)).toHaveLength(2);
      expect(Buffer.byteLength(JSON.stringify(selected))).toBeLessThan(
        Buffer.byteLength(JSON.stringify(baseline)) / 10,
      );
    });
  });

  it('should create a tool instance with correct properties', () => {
    const getDatasourceMetadataTool = getGetDatasourceMetadataTool(
      new WebMcpServer(),
      testProductVersion,
    );
    expect(getDatasourceMetadataTool.name).toBe('get-datasource-metadata');
    expect(getDatasourceMetadataTool.description).toBeInstanceOf(Provider);
    expect(getDatasourceMetadataTool.paramsSchema).toMatchObject({
      datasourceLuid: expect.any(Object),
    });
    expect(getDatasourceMetadataTool.annotations).toMatchObject({
      title: 'Get Datasource Metadata',
      readOnlyHint: true,
      openWorldHint: false,
    });
  });

  it.each([
    [testProductVersion2025_2, false],
    [testProductVersion2025_3, true],
    [{ value: '2026.3.0', build: '20263.26.1001.1200' }, true],
  ] as const)(
    'advertises field-name guidance according to version %s',
    async (version, supported) => {
      const tool = getGetDatasourceMetadataTool(new WebMcpServer(), version);
      const description = await Provider.from(tool.description);
      expect(description.includes('interpretFieldCaptionsAsFieldNames')).toBe(supported);
      expect(description).toContain('metadata');
      if (version.value === '2026.3.0') {
        expect(description).toContain('embedded');
      }
    },
  );

  it('should successfully merge data from both APIs and return enriched metadata', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);

    expect(responseData.datasourceDescription).toBe('Test Description');
    // Metadata-API enrichment matched, so the LUID is labeled a published data source.
    expect(responseData.datasourceType).toBe('published');
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);
    expect(flattenResponseFields(responseData)).toMatchObject([
      {
        name: 'Profit Ratio',
        dataType: 'REAL',
        logicalTableId: null,
        defaultAggregation: 'SUM',
        description: 'Calculated profit ratio field',
        descriptionInherited: [
          {
            attribute: 'description',
            value: 'Inherited profit description',
          },
        ],
        dataCategory: 'QUANTITATIVE',
        role: 'MEASURE',
        defaultFormat: 'p2',
        formula: 'SUM([Sales] - [Cost])',
        isAutoGenerated: false,
        hasUserReference: true,
      },
      {
        name: 'Product Name',
        dataType: 'STRING',
        logicalTableId: 'Orders_123456789',
        description: 'Name of the product',
        dataCategory: 'NOMINAL',
        role: 'DIMENSION',
      },
      {
        name: 'Quantity',
        dataType: 'INTEGER',
        logicalTableId: 'Orders_123456789',
        defaultAggregation: 'SUM',
        description: 'Quantity ordered',
        dataCategory: 'QUANTITATIVE',
        role: 'MEASURE',
        defaultFormat: '#,##0',
      },
    ]);
    expect(responseData.parameters).toMatchObject([
      {
        dataType: 'DATE',
        maxDate: '2026-01-01',
        minDate: '2024-01-01',
        name: 'Test Date',
        parameterType: 'QUANTITATIVE_DATE',
        periodType: null,
        periodValue: null,
        value: '2025-10-17',
      },
      {
        dataType: 'REAL',
        min: 1.5,
        max: null,
        step: 1,
        name: 'Test Float',
        parameterType: 'QUANTITATIVE_RANGE',
        value: 2.5,
      },
      {
        dataType: 'INTEGER',
        members: [1, 2, 3],
        name: 'Test Int',
        parameterType: 'LIST',
        value: 1,
      },
      {
        dataType: 'STRING',
        name: 'Test String',
        parameterType: 'ANY_VALUE',
        value: 'Hello World!',
      },
    ]);
    expect(responseData.fieldGroups).toMatchObject([
      {
        logicalTableId: null,
        fields: [expect.objectContaining({ name: 'Profit Ratio' })],
      },
      {
        logicalTableId: 'Orders_123456789',
        fields: expect.arrayContaining([
          expect.objectContaining({ name: 'Product Name' }),
          expect.objectContaining({ name: 'Quantity' }),
        ]),
      },
    ]);

    expect(mocks.mockReadMetadata).toHaveBeenCalledWith({
      datasource: {
        datasourceLuid: 'test-luid',
      },
    });
    expect(mocks.mockGetDatasourceModel).toHaveBeenCalledWith({
      datasource: {
        datasourceLuid: 'test-luid',
      },
    });
    expect(mocks.mockGraphql).toHaveBeenCalledWith(expect.stringContaining('datasourceFieldInfo'));
  });

  it('should return metadata for a multi-table model whose relationships omit expression', async () => {
    // Regression test for tableau/tableau-mcp#364.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGetDatasourceModel.mockResolvedValue(
      new Ok(mockDatasourceModelResponses.noExpression),
    );
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);

    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.noExpression);
    // The missing expression must remain absent, not be synthesized into an empty object.
    expect(responseData.datasourceModel.logicalTableRelationships[0]).not.toHaveProperty(
      'expression',
    );
    expect(responseData.fieldGroups.length).toBeGreaterThan(0);
    expect(responseData.parameters.length).toBeGreaterThan(0);
  });

  it('should handle empty readMetadata response gracefully', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.empty));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData).toEqual({
      datasourceDescription: 'Test Description',
      datasourceType: 'published',
      datasourceModel: mockDatasourceModelResponses.success,
      fieldGroups: [],
      parameters: [],
    });
  });

  it('should handle null readMetadata data gracefully', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.nullData));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceDescription).toBe('Test Description');
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);
    expect(flattenResponseFields(responseData)).toMatchObject([
      {
        dataCategory: 'QUANTITATIVE',
        dataType: 'REAL',
        defaultAggregation: 'Sum',
        defaultFormat: 'p2',
        description: 'Calculated profit ratio field',
        descriptionInherited: [
          {
            attribute: 'description',
            value: 'Inherited profit description',
          },
        ],
        formula: 'SUM([Sales] - [Cost])',
        hasUserReference: true,
        isAutoGenerated: false,
        name: 'Profit Ratio',
        role: 'MEASURE',
        logicalTableId: null,
      },
      {
        dataCategory: 'NOMINAL',
        dataType: 'STRING',
        description: 'Name of the product',
        name: 'Product Name',
        role: 'DIMENSION',
        logicalTableId: null,
      },
      {
        dataCategory: 'QUANTITATIVE',
        dataType: 'INTEGER',
        defaultAggregation: 'Sum',
        defaultFormat: '#,##0',
        description: 'Quantity ordered',
        name: 'Quantity',
        role: 'MEASURE',
        logicalTableId: null,
      },
      {
        binSize: 10,
        dataCategory: 'ORDINAL',
        dataType: 'INTEGER',
        description: 'A binned field',
        formula: 'BIN([Some Field])',
        name: 'Binned Field',
        role: 'DIMENSION',
        logicalTableId: null,
      },
    ]);
    expect(responseData.parameters).toEqual([]);
    expect(responseData.fieldGroups).toEqual([
      {
        logicalTableId: null,
        fields: expect.arrayContaining([
          expect.objectContaining({ name: 'Profit Ratio', logicalTableId: null }),
          expect.objectContaining({ name: 'Product Name', logicalTableId: null }),
          expect.objectContaining({ name: 'Quantity', logicalTableId: null }),
          expect.objectContaining({ name: 'Binned Field', logicalTableId: null }),
        ]),
      },
    ]);
  });

  it('should label datasourceType embedded and return basic metadata when listFields is empty and REST reports not-found', async () => {
    // Legacy-server embedded path: the Metadata-API enrichment returns no match, so the tool falls
    // back to VDS-sourced metadata. On servers that don't serve embedded data sources via REST, the
    // Query Data Source lookup 404s; since the LUID is VizQL-resolvable, that means embedded.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
    mocks.mockTryQueryDatasource.mockResolvedValue(Err('not-found'));

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('embedded');
    expect(mocks.mockTryQueryDatasource).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      datasourceId: expect.any(String),
    });
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);

    // Should have basic fields from readMetadata without enrichment
    expect(flattenResponseFields(responseData)).toMatchObject([
      {
        name: 'Profit Ratio',
        dataType: 'REAL',
        defaultAggregation: 'SUM',
        columnClass: 'CALCULATION',
        formula: 'SUM([Profit])/SUM([Sales])',
      },
      {
        name: 'Product Name',
        dataType: 'STRING',
      },
      {
        name: 'Quantity',
        dataType: 'INTEGER',
        defaultAggregation: 'SUM',
      },
    ]);
    expect(responseData.parameters).toMatchObject([
      {
        dataType: 'DATE',
        maxDate: '2026-01-01',
        minDate: '2024-01-01',
        name: 'Test Date',
        parameterType: 'QUANTITATIVE_DATE',
        periodType: null,
        periodValue: null,
        value: '2025-10-17',
      },
      {
        dataType: 'REAL',
        min: 1.5,
        max: null,
        step: 1,
        name: 'Test Float',
        parameterType: 'QUANTITATIVE_RANGE',
        value: 2.5,
      },
      {
        dataType: 'INTEGER',
        members: [1, 2, 3],
        name: 'Test Int',
        parameterType: 'LIST',
        value: 1,
      },
      {
        dataType: 'STRING',
        name: 'Test String',
        parameterType: 'ANY_VALUE',
        value: 'Hello World!',
      },
    ]);

    // Ensure no enriched fields are present
    expect(flattenResponseFields(responseData)[0]).not.toHaveProperty('description');
    expect(flattenResponseFields(responseData)[0]).not.toHaveProperty('dataCategory');
  });

  it('should label datasourceType published when listFields is empty but REST resolves a datasource with a project (Metadata API indexing lag)', async () => {
    // The Metadata API hasn't indexed the published datasource yet (empty enrichment), but REST
    // Query Data Source resolves it with a `project` — the published signal — so it's published.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
    mocks.mockTryQueryDatasource.mockResolvedValue(
      new Ok({ id: 'test-datasource-luid', project: { id: 'test-project-id', name: 'Project' } }),
    );

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('published');
  });

  it('should label datasourceType embedded when listFields is empty and REST returns a workbook data source (HTTP 200)', async () => {
    // WBDS-enabled servers return embedded (workbook) data sources from Query Data Source too, with
    // `parentType: "Workbook"` and no `project`. Classify on that shape, not on a 404.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
    mocks.mockTryQueryDatasource.mockResolvedValue(
      new Ok({ id: 'test-datasource-luid', parentType: 'Workbook' }),
    );

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('embedded');
  });

  it('should leave datasourceType unset when listFields is empty and the REST lookup fails non-authoritatively', async () => {
    // A permissions/transient REST failure isn't authoritative, so we can't classify the datasource.
    // Labeling is best-effort — the metadata response still succeeds, just without a type.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
    mocks.mockTryQueryDatasource.mockResolvedValue(Err('error'));

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData).not.toHaveProperty('datasourceType');
  });

  it('should call REST exactly once when listFields matches a published datasource', async () => {
    // The match still decides the type; REST is consulted for the fresh data source description.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('published');
    expect(mocks.mockTryQueryDatasource).toHaveBeenCalledTimes(1);
  });

  it('should handle empty fields in listFields response', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.emptyFields);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);

    // Should have basic fields from readMetadata without enrichment
    expect(flattenResponseFields(responseData)).toHaveLength(3);
    expect(flattenResponseFields(responseData)[0]).not.toHaveProperty('description');
  });

  it('should handle partial field matching between APIs', async () => {
    // readMetadata has fields that aren't in listFields
    const partialReadMetadata = {
      data: [
        {
          fieldName: 'Existing Field',
          fieldCaption: 'Existing Field',
          dataType: 'STRING',
          logicalTableId: '',
        },
        {
          fieldName: 'Missing Field',
          fieldCaption: 'Missing Field',
          dataType: 'INTEGER',
          logicalTableId: '',
        },
      ],
    };

    const partialListFields = {
      data: {
        publishedDatasources: [
          {
            fields: [
              {
                name: 'Existing Field',
                description: 'This field exists in both',
                dataCategory: 'NOMINAL',
                role: 'DIMENSION',
              },
            ],
          },
        ],
      },
    };

    mocks.mockReadMetadata.mockResolvedValue(new Ok(partialReadMetadata));
    mocks.mockGraphql.mockResolvedValue(partialListFields);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);

    const flattenedFields = flattenResponseFields(responseData);
    expect(flattenedFields).toHaveLength(2);

    // First field should be enriched
    expect(flattenedFields[0]).toMatchObject({
      name: 'Existing Field',
      dataType: 'STRING',
      description: 'This field exists in both',
      dataCategory: 'NOMINAL',
      role: 'DIMENSION',
    });

    // Second field should only have basic data
    expect(flattenedFields[1]).toMatchObject({
      name: 'Missing Field',
      dataType: 'INTEGER',
    });
    expect(flattenedFields[1]).not.toHaveProperty('description');
  });

  it('should handle binSize property for BinField types', async () => {
    const readMetadataWithBin = {
      data: [
        {
          fieldName: 'Binned Field',
          fieldCaption: 'Binned Field',
          dataType: 'INTEGER',
          logicalTableId: '',
        },
      ],
    };

    mocks.mockReadMetadata.mockResolvedValue(new Ok(readMetadataWithBin));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);

    expect(flattenResponseFields(responseData)[0]).toMatchObject({
      name: 'Binned Field',
      dataType: 'INTEGER',
      binSize: 10,
    });
  });

  it('should handle readMetadata API errors gracefully', async () => {
    const errorMessage = 'ReadMetadata API Error';
    mocks.mockReadMetadata.mockRejectedValue(new Error(errorMessage));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('requestId: 2, error: ReadMetadata API Error');
  });

  it('should handle listFields API errors gracefully', async () => {
    const errorMessage = 'GraphQL API Error';
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockRejectedValue(new Error(errorMessage));

    const result = await getToolResult();
    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);
    expect(flattenResponseFields(responseData)).toMatchObject([
      {
        name: 'Profit Ratio',
        dataType: 'REAL',
        defaultAggregation: 'SUM',
      },
      {
        name: 'Product Name',
        dataType: 'STRING',
      },
      {
        name: 'Quantity',
        dataType: 'INTEGER',
        defaultAggregation: 'SUM',
      },
    ]);
  });

  it('should label datasourceType embedded when listFields throws and REST reports not-found', async () => {
    // GraphQL throwing (service unavailable) falls back to VDS-only metadata, but we still probe REST
    // to classify — a not-found there means embedded.
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockRejectedValue(new Error('GraphQL API Error'));
    mocks.mockTryQueryDatasource.mockResolvedValue(Err('not-found'));

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('embedded');
    expect(mocks.mockTryQueryDatasource).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      datasourceId: 'test-luid',
    });
  });

  it('should label datasourceType published when listFields throws and REST resolves a datasource with a project', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockRejectedValue(new Error('GraphQL API Error'));
    mocks.mockTryQueryDatasource.mockResolvedValue(
      new Ok({ id: 'test-luid', project: { id: 'test-project-id', name: 'Project' } }),
    );

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('published');
  });

  it('should label datasourceType embedded when listFields throws and REST returns a workbook data source (HTTP 200)', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockRejectedValue(new Error('GraphQL API Error'));
    mocks.mockTryQueryDatasource.mockResolvedValue(
      new Ok({ id: 'test-luid', parentType: 'Workbook' }),
    );

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('embedded');
  });

  it('should leave datasourceType unset when listFields throws and the REST lookup fails non-authoritatively', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockRejectedValue(new Error('GraphQL API Error'));
    mocks.mockTryQueryDatasource.mockResolvedValue(Err('error'));

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData).not.toHaveProperty('datasourceType');
  });

  it('should handle when both APIs fail', async () => {
    const readMetadataError = 'ReadMetadata API Error';
    const graphqlError = 'GraphQL API Error';

    mocks.mockReadMetadata.mockRejectedValue(new Error(readMetadataError));
    mocks.mockGraphql.mockRejectedValue(new Error(graphqlError));

    const result = await getToolResult();
    expect(result.isError).toBe(true);
    // Should fail with the first error (readMetadata is called first)
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('requestId: 2, error: ReadMetadata API Error');
  });

  it('should return only readMetadata result when disableMetadataApiRequests is true and readMetadata succeeds', async () => {
    vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceModel).toMatchObject(mockDatasourceModelResponses.success);
    // With the Metadata API disabled we still probe REST to classify, but the default mock returns a
    // non-authoritative error, so the type is left unset.
    expect(responseData).not.toHaveProperty('datasourceType');

    // Should only have basic fields from readMetadata without enrichment
    expect(flattenResponseFields(responseData)).toMatchObject([
      {
        name: 'Profit Ratio',
        dataType: 'REAL',
        defaultAggregation: 'SUM',
      },
      {
        name: 'Product Name',
        dataType: 'STRING',
      },
      {
        name: 'Quantity',
        dataType: 'INTEGER',
        defaultAggregation: 'SUM',
      },
    ]);

    // Ensure no enriched fields are present
    expect(flattenResponseFields(responseData)[0]).not.toHaveProperty('description');
    expect(flattenResponseFields(responseData)[0]).not.toHaveProperty('dataCategory');
    expect(flattenResponseFields(responseData)[0]).not.toHaveProperty('role');

    // Verify readMetadata was called but graphql was not
    expect(mocks.mockReadMetadata).toHaveBeenCalledWith({
      datasource: {
        datasourceLuid: 'test-luid',
      },
    });
    expect(mocks.mockGetDatasourceModel).toHaveBeenCalledWith({
      datasource: {
        datasourceLuid: 'test-luid',
      },
    });
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should label datasourceType embedded when disableMetadataApiRequests is true and REST reports not-found', async () => {
    vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockTryQueryDatasource.mockResolvedValue(Err('not-found'));

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('embedded');
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
    expect(mocks.mockTryQueryDatasource).toHaveBeenCalledWith({
      siteId: 'test-site-id',
      datasourceId: 'test-luid',
    });
  });

  it('should label datasourceType published when disableMetadataApiRequests is true and REST resolves a datasource with a project', async () => {
    vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockTryQueryDatasource.mockResolvedValue(
      new Ok({ id: 'test-luid', project: { id: 'test-project-id', name: 'Project' } }),
    );

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('published');
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should label datasourceType embedded when disableMetadataApiRequests is true and REST returns a workbook data source (HTTP 200)', async () => {
    vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockTryQueryDatasource.mockResolvedValue(
      new Ok({ id: 'test-luid', parentType: 'Workbook' }),
    );

    const result = await getToolResult();

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData.datasourceType).toBe('embedded');
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should return error when disableMetadataApiRequests is true and readMetadata fails', async () => {
    vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

    const errorMessage = 'ReadMetadata API Error';
    mocks.mockReadMetadata.mockRejectedValue(new Error(errorMessage));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult();

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('requestId: 2, error: ReadMetadata API Error');

    // Verify readMetadata was called but graphql was not
    expect(mocks.mockReadMetadata).toHaveBeenCalledWith({
      datasource: {
        datasourceLuid: 'test-luid',
      },
    });
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should return error when datasourceLuid is empty', async () => {
    const getDatasourceMetadataTool = getGetDatasourceMetadataTool(
      new WebMcpServer(),
      testProductVersion,
    );
    const callback = await Provider.from(getDatasourceMetadataTool.callback);

    const result = await callback(
      { datasourceLuid: '', workbookLuid: undefined, fieldNames: undefined, search: undefined },
      getMockRequestHandlerExtra(),
    );

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('datasourceLuid must be a non-empty string.');
    expect(mocks.mockReadMetadata).not.toHaveBeenCalled();
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should show feature-disabled error when VDS is disabled', async () => {
    mocks.mockReadMetadata.mockResolvedValue(Err('feature-disabled'));

    const result = await getToolResult();
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(getVizqlDataServiceDisabledError());
    expect(mocks.mockGetDatasourceModel).not.toHaveBeenCalled();
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should show the workbook-datasource-not-enabled gate error when readMetadata is gated', async () => {
    mocks.mockReadMetadata.mockResolvedValue(Err('workbook-datasource-not-enabled'));

    const result = await getToolResult();
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(new WorkbookDatasourceNotEnabledError().getErrorText());
    expect(result.content[0].text).toContain('not enabled on this Tableau site');
    // Gate short-circuits before model and enrichment calls.
    expect(mocks.mockGetDatasourceModel).not.toHaveBeenCalled();
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should show feature-disabled error when datasource model endpoint is disabled', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGetDatasourceModel.mockResolvedValue(Err('feature-disabled'));

    const result = await getToolResult();
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(getVizqlDataServiceDisabledError());
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  it('should skip datasource model for Tableau versions older than 2025.3', async () => {
    mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);

    const result = await getToolResult({ productVersion: testProductVersion2025_2 });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    const responseData = JSON.parse(result.content[0].text);
    expect(responseData).not.toHaveProperty('datasourceModel');
    expect(flattenResponseFields(responseData)).toHaveLength(3);
    expect(mocks.mockGetDatasourceModel).not.toHaveBeenCalled();
  });

  it('should return data source not allowed error when datasource is not allowed', async () => {
    vi.stubEnv('INCLUDE_DATASOURCE_IDS', 'some-other-datasource-luid');

    const result = await getToolResult();
    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe(
      [
        'The set of allowed data sources that can be queried is limited by the server configuration.',
        'Querying the datasource with LUID test-luid is not allowed.',
      ].join(' '),
    );

    expect(mocks.mockReadMetadata).not.toHaveBeenCalled();
    expect(mocks.mockGraphql).not.toHaveBeenCalled();
  });

  describe('description precedence', () => {
    // Same fields as `success`, but VDS carries its own (fresh) text for two of them. Quantity has
    // none, as VDS omits the key when a field has no description.
    const readMetadataWithDescriptions = {
      ...mockReadMetadataResponses.success,
      data: [
        { ...mockReadMetadataResponses.success.data[0], description: 'Fresh VDS profit ratio' },
        { ...mockReadMetadataResponses.success.data[1], description: 'Fresh VDS product name' },
        mockReadMetadataResponses.success.data[2],
      ],
    };
    const publishedRest = {
      id: 'test-luid',
      name: 'Test Datasource',
      project: { id: 'test-project-id', name: 'Project' },
      description: 'Fresh REST description',
    };

    async function metadata(
      params: Parameters<typeof getToolResult>[0] = {},
    ): Promise<FieldsResult> {
      const result = await getToolResult(params);
      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      return fieldsResultSchema.parse(JSON.parse(result.content[0].text));
    }

    const descriptions = (result: FieldsResult): Record<string, string | null | undefined> =>
      Object.fromEntries(
        result.fieldGroups.flatMap((g) => g.fields).map((f) => [f.name, f.description]),
      );

    beforeEach(() => {
      mocks.mockReadMetadata.mockResolvedValue(new Ok(readMetadataWithDescriptions));
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);
    });

    it('prefers VDS field descriptions and fills the rest from the Metadata API', async () => {
      const result = await metadata();
      expect(descriptions(result)).toEqual({
        'Profit Ratio': 'Fresh VDS profit ratio',
        'Product Name': 'Fresh VDS product name',
        Quantity: 'Quantity ordered',
      });
      // Other Catalog properties still apply to fields whose description came from VDS.
      expect(result.fieldGroups.flatMap((g) => g.fields)[0]).toMatchObject({
        role: 'MEASURE',
        descriptionInherited: [{ attribute: 'description', value: 'Inherited profit description' }],
      });
    });

    it.each([
      ['missing', {}],
      ['empty', { description: '' }],
      ['whitespace-only', { description: ' \n ' }],
    ])(
      'falls back to the Metadata API field description when VDS is %s',
      async (_, vdsDescription) => {
        const profitRatio = mockReadMetadataResponses.success.data[0];
        mocks.mockReadMetadata.mockResolvedValue(
          new Ok({
            ...readMetadataWithDescriptions,
            data: [{ ...profitRatio, ...vdsDescription }],
          }),
        );
        expect(descriptions(await metadata())['Profit Ratio']).toBe(
          'Calculated profit ratio field',
        );
      },
    );

    it('returns VDS field descriptions when the Metadata API is disabled', async () => {
      vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');
      expect(descriptions(await metadata())).toEqual({
        'Profit Ratio': 'Fresh VDS profit ratio',
        'Product Name': 'Fresh VDS product name',
        Quantity: undefined,
      });
      expect(mocks.mockGraphql).not.toHaveBeenCalled();
    });

    it('returns VDS field descriptions when the Metadata API throws', async () => {
      mocks.mockGraphql.mockRejectedValue(new Error('GraphQL API Error'));
      expect(descriptions(await metadata())).toEqual({
        'Profit Ratio': 'Fresh VDS profit ratio',
        'Product Name': 'Fresh VDS product name',
        Quantity: undefined,
      });
    });

    it('returns VDS field descriptions for an embedded data source', async () => {
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
      mocks.mockTryQueryDatasource.mockResolvedValue(Err('not-found'));
      const result = await metadata();
      expect(result.datasourceType).toBe('embedded');
      expect(descriptions(result)['Profit Ratio']).toBe('Fresh VDS profit ratio');
    });

    it('prefers the REST data source description for a published data source', async () => {
      mocks.mockTryQueryDatasource.mockResolvedValue(new Ok(publishedRest));
      const result = await metadata();
      expect(result.datasourceType).toBe('published');
      expect(result.datasourceDescription).toBe('Fresh REST description');
    });

    it.each([
      ['REST fails', Err('error')],
      ['REST has no description', new Ok({ ...publishedRest, description: undefined })],
      ['REST description is blank', new Ok({ ...publishedRest, description: '   ' })],
    ])('falls back to the Metadata API data source description when %s', async (_, restLookup) => {
      mocks.mockTryQueryDatasource.mockResolvedValue(restLookup);
      expect((await metadata()).datasourceDescription).toBe('Test Description');
    });

    it('returns an empty data source description when neither source has one', async () => {
      mocks.mockTryQueryDatasource.mockResolvedValue(new Ok({ ...publishedRest, description: '' }));
      mocks.mockGraphql.mockResolvedValue({
        data: {
          publishedDatasources: [
            { ...mockListFieldsResponses.success.data.publishedDatasources[0], description: ' ' },
          ],
        },
      });
      expect((await metadata()).datasourceDescription).toBe('');
    });

    it('uses the REST data source description when the Metadata API is disabled or throws', async () => {
      mocks.mockTryQueryDatasource.mockResolvedValue(new Ok(publishedRest));
      mocks.mockGraphql.mockRejectedValue(new Error('GraphQL API Error'));
      expect((await metadata()).datasourceDescription).toBe('Fresh REST description');

      vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');
      expect((await metadata()).datasourceDescription).toBe('Fresh REST description');
    });

    // Live REST omits description for embedded data sources; if one ever appears, it is used as-is.
    it('uses a REST description for an embedded data source when present', async () => {
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
      mocks.mockTryQueryDatasource.mockResolvedValue(
        new Ok({ id: 'test-luid', parentType: 'Workbook', description: 'Embedded REST text' }),
      );
      const result = await metadata();
      expect(result.datasourceType).toBe('embedded');
      expect(result.datasourceDescription).toBe('Embedded REST text');
    });

    it.each([
      ['REST returns a workbook data source', new Ok({ id: 'test-luid', parentType: 'Workbook' })],
      ['REST reports not-found', Err('not-found')],
    ])(
      'returns an empty description for an embedded data source without one (%s)',
      async (_, restLookup) => {
        mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
        mocks.mockTryQueryDatasource.mockResolvedValue(restLookup);
        const result = await metadata();
        expect(result.datasourceType).toBe('embedded');
        expect(result.datasourceDescription).toBe('');
      },
    );

    it('stays published and uses the REST description when GraphQL matches but REST looks embedded', async () => {
      mocks.mockTryQueryDatasource.mockResolvedValue(
        new Ok({ id: 'test-luid', parentType: 'Workbook', description: 'Fresh REST description' }),
      );
      const result = await metadata();
      expect(result.datasourceType).toBe('published');
      expect(result.datasourceDescription).toBe('Fresh REST description');
    });

    it('searches the resolved description, not the overridden Metadata API one', async () => {
      const vdsOnly = await metadata({ search: 'fresh vds profit' });
      expect(vdsOnly.fieldGroups.flatMap((g) => g.fields).map((f) => f.name)).toEqual([
        'Profit Ratio',
      ]);

      // 'Calculated profit ratio field' was replaced by the VDS text, so it no longer matches.
      const overridden = await metadata({ search: 'calculated profit' });
      expect(overridden.fieldGroups).toEqual([]);
    });

    it.each([
      ['a GraphQL match', {}],
      ['no GraphQL match', { graphql: mockListFieldsResponses.empty }],
      ['the Metadata API disabled', { disabled: true }],
      ['a GraphQL error', { graphqlError: true }],
    ] as const)('calls REST exactly once with %s', async (_, scenario) => {
      if ('graphql' in scenario) mocks.mockGraphql.mockResolvedValue(scenario.graphql);
      if ('graphqlError' in scenario) mocks.mockGraphql.mockRejectedValue(new Error('boom'));
      if ('disabled' in scenario) vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');

      await metadata();
      expect(mocks.mockTryQueryDatasource).toHaveBeenCalledTimes(1);
      expect(mocks.mockTryQueryDatasource).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        datasourceId: 'test-luid',
      });
    });

    it('does not call REST when VDS readMetadata fails', async () => {
      mocks.mockReadMetadata.mockResolvedValue(Err('feature-disabled'));
      const result = await getToolResult();
      expect(result.isError).toBe(true);
      expect(mocks.mockTryQueryDatasource).not.toHaveBeenCalled();
    });

    it('runs the REST lookup concurrently with the Metadata API', async () => {
      // Neither call settles until both have started, so a sequential order in either direction hangs
      // at waitFor and fails.
      let resolveGraphql: (value: unknown) => void = () => {};
      let resolveRest: (value: unknown) => void = () => {};
      mocks.mockGraphql.mockReturnValue(new Promise((resolve) => (resolveGraphql = resolve)));
      mocks.mockTryQueryDatasource.mockReturnValue(
        new Promise((resolve) => (resolveRest = resolve)),
      );

      const pending = metadata();
      await vi.waitFor(() => {
        expect(mocks.mockGraphql).toHaveBeenCalled();
        expect(mocks.mockTryQueryDatasource).toHaveBeenCalled();
      });

      resolveRest(new Ok(publishedRest));
      resolveGraphql(mockListFieldsResponses.success);
      expect((await pending).datasourceDescription).toBe('Fresh REST description');
    });

    it('reuses the scoping check fetch instead of calling REST again', async () => {
      const projectId = 'ae5e9374-2a58-40ab-93e4-a2fd1b07cf7d';
      vi.stubEnv('INCLUDE_PROJECT_IDS', projectId);
      mocks.mockQueryDatasource.mockResolvedValue({
        ...publishedRest,
        project: { id: projectId, name: 'Project' },
        description: 'Prefetched REST description',
        tags: {},
      });

      const result = await metadata();
      expect(mocks.mockQueryDatasource).toHaveBeenCalledTimes(1);
      expect(mocks.mockTryQueryDatasource).not.toHaveBeenCalled();
      expect(result.datasourceType).toBe('published');
      expect(result.datasourceDescription).toBe('Prefetched REST description');
    });

    it('reuses the scoping check List Data Sources result when Query Data Source is forbidden', async () => {
      const projectId = 'ae5e9374-2a58-40ab-93e4-a2fd1b07cf7d';
      vi.stubEnv('INCLUDE_PROJECT_IDS', projectId);
      const forbidden = new AxiosError('Request failed with status code 403');
      forbidden.response = { status: 403 } as AxiosError['response'];
      mocks.mockQueryDatasource.mockRejectedValue(forbidden);
      // The checker's name/tags lookup and the tool's field query share the graphql mock.
      mocks.mockGraphql.mockImplementation(async (query: string) =>
        query.includes('publishedDatasourcesConnection')
          ? {
              data: {
                publishedDatasourcesConnection: {
                  nodes: [{ luid: 'test-luid', name: 'Test Datasource', tags: [] }],
                },
              },
            }
          : mockListFieldsResponses.success,
      );
      mocks.mockListDatasources.mockResolvedValue({
        pagination: { pageNumber: 1, pageSize: 1000, totalAvailable: 1 },
        datasources: [
          {
            ...publishedRest,
            project: { id: projectId, name: 'Project' },
            description: 'Listed REST description',
          },
        ],
      });

      const result = await metadata();
      expect(mocks.mockListDatasources).toHaveBeenCalledTimes(1);
      // A fresh Query Data Source would 403 again, so none is made.
      expect(mocks.mockTryQueryDatasource).not.toHaveBeenCalled();
      expect(result.datasourceType).toBe('published');
      expect(result.datasourceDescription).toBe('Listed REST description');
    });
  });

  describe('embedded datasources under a project scope', () => {
    const workbookLuid = '96a43833-27db-40b6-aa80-751efc776b9a';
    const workbookProjectId = 'ae5e9374-2a58-40ab-93e4-a2fd1b07cf7d';

    beforeEach(() => {
      vi.stubEnv('INCLUDE_PROJECT_IDS', workbookProjectId);
      mocks.mockQueryDatasource.mockResolvedValue({
        id: 'test-luid',
        name: 'Embedded',
        parentType: 'Workbook',
        tags: {},
      });
      mocks.mockQueryWorkbookConnections.mockResolvedValue([
        { id: 'connection-1', datasource: { id: 'test-luid' } },
      ]);
      mocks.mockGetWorkbook.mockResolvedValue({
        id: workbookLuid,
        name: 'Workbook',
        project: { id: workbookProjectId, name: 'Project' },
        tags: {},
      });
      mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);
    });

    it('should return metadata for an embedded datasource when its workbook is allowed', async () => {
      // No Metadata API match, so classification can only come from the reused scoping fetch.
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
      const result = await getToolResult({ workbookLuid });

      expect(result.isError).toBe(false);
      expect(mocks.mockQueryWorkbookConnections).toHaveBeenCalledWith({
        siteId: 'test-site-id',
        workbookId: workbookLuid,
      });
      expect(mocks.mockReadMetadata).toHaveBeenCalled();
      // The scoping check already fetched the data source; it's reused for classification.
      expect(mocks.mockTryQueryDatasource).not.toHaveBeenCalled();
      invariant(result.content[0].type === 'text');
      expect(JSON.parse(result.content[0].text).datasourceType).toBe('embedded');
    });

    it('should not return metadata for an embedded datasource without a workbookLuid', async () => {
      const result = await getToolResult();

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain(
        'can only be queried by also providing the workbookLuid',
      );
      expect(mocks.mockReadMetadata).not.toHaveBeenCalled();
    });
  });

  describe('Metadata API unavailable reason', () => {
    beforeEach(() => {
      mocks.mockReadMetadata.mockResolvedValue(new Ok(mockReadMetadataResponses.success));
    });

    async function metadata(
      params: Parameters<typeof getToolResult>[0] = {},
    ): Promise<FieldsResult> {
      const result = await getToolResult(params);
      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      return fieldsResultSchema.parse(JSON.parse(result.content[0].text));
    }

    function warnings(): unknown[] {
      return vi
        .mocked(loggerModule.log)
        .mock.calls.map(([entry]) => entry)
        .filter((entry) => entry.level === 'warning');
    }

    it('omits mcp when the Metadata API enriches the result', async () => {
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.success);
      const result = await metadata();
      expect(result.mcp).toBeUndefined();
      expect(warnings()).toEqual([]);
    });

    it('reports the HTTP status and logs a warning when the Metadata API rejects the call', async () => {
      const forbidden = new AxiosError('Request failed with status code 403');
      forbidden.response = {
        status: 403,
        data: { error: { code: '403157' } },
      } as AxiosError['response'];
      mocks.mockGraphql.mockRejectedValue(forbidden);

      const result = await metadata();

      expect(result.mcp?.metadataApi).toEqual({ unavailableReason: 'http-error', httpStatus: 403 });
      expect(warnings()).toEqual([
        expect.objectContaining({
          logger: 'tool',
          tool_name: 'get-datasource-metadata',
          data: {
            datasourceLuid: 'test-luid',
            unavailableReason: 'http-error',
            httpStatus: 403,
            tableauErrorCode: '403157',
          },
        }),
      ]);
    });

    it('reports request-failed for an untyped error', async () => {
      mocks.mockGraphql.mockRejectedValue(new Error('boom'));
      const result = await metadata();
      expect(result.mcp?.metadataApi).toEqual({ unavailableReason: 'request-failed' });
      expect(warnings()).toHaveLength(1);
    });

    it('reports no-match when a published data source is missing from publishedDatasources', async () => {
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
      mocks.mockTryQueryDatasource.mockResolvedValue(
        Ok({ id: 'test-luid', name: 'Sales', project: { id: 'p', name: 'P' } }),
      );

      const result = await metadata();

      expect(result.datasourceType).toBe('published');
      expect(result.mcp?.metadataApi).toEqual({ unavailableReason: 'no-match' });
      expect(warnings()).toHaveLength(1);
    });

    it('does not report no-match for an embedded data source', async () => {
      mocks.mockGraphql.mockResolvedValue(mockListFieldsResponses.empty);
      mocks.mockTryQueryDatasource.mockResolvedValue(Err('not-found'));

      const result = await metadata();

      expect(result.datasourceType).toBe('embedded');
      expect(result.mcp).toBeUndefined();
      expect(warnings()).toEqual([]);
    });

    it('reports graphql-errors when a 200 response has errors and no match', async () => {
      mocks.mockGraphql.mockResolvedValue({
        data: { publishedDatasources: [] },
        errors: [{ message: 'Catalog ingestion incomplete' }],
      });
      mocks.mockTryQueryDatasource.mockResolvedValue(Err('not-found'));

      const result = await metadata();

      expect(result.mcp?.metadataApi).toEqual({ unavailableReason: 'graphql-errors' });
      expect(warnings()).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ graphqlErrors: ['Catalog ingestion incomplete'] }),
        }),
      ]);
    });

    it('reports disabled-by-config without logging a warning', async () => {
      vi.stubEnv('DISABLE_METADATA_API_REQUESTS', 'true');
      const result = await metadata();
      expect(result.mcp?.metadataApi).toEqual({ unavailableReason: 'disabled-by-config' });
      expect(mocks.mockGraphql).not.toHaveBeenCalled();
      expect(warnings()).toEqual([]);
    });

    it('keeps the reason alongside resultInfo when fields are selected', async () => {
      mocks.mockGraphql.mockRejectedValue(new Error('boom'));
      const result = await metadata({ search: 'profit' });
      expect(result.mcp?.metadataApi).toEqual({ unavailableReason: 'request-failed' });
      expect(result.mcp?.resultInfo?.matchedFields).toBeGreaterThan(0);
    });
  });
});

async function getToolResult(
  params: {
    productVersion?: ProductVersion;
    workbookLuid?: string;
    fieldNames?: [string, ...string[]];
    search?: string;
  } = {},
): Promise<CallToolResult> {
  const getDatasourceMetadataTool = getGetDatasourceMetadataTool(
    new WebMcpServer(),
    params.productVersion ?? testProductVersion,
  );
  const callback = await Provider.from(getDatasourceMetadataTool.callback);
  return await callback(
    {
      datasourceLuid: 'test-luid',
      workbookLuid: params.workbookLuid,
      fieldNames: params.fieldNames,
      search: params.search,
    },
    getMockRequestHandlerExtra(),
  );
}

function flattenResponseFields(responseData: Record<string, unknown>): Record<string, unknown>[] {
  const fieldGroups = responseData.fieldGroups;
  if (!Array.isArray(fieldGroups)) {
    return [];
  }

  return fieldGroups.flatMap((group) => {
    if (group && typeof group === 'object' && 'fields' in group && Array.isArray(group.fields)) {
      return group.fields as Record<string, unknown>[];
    }
    return [];
  });
}
