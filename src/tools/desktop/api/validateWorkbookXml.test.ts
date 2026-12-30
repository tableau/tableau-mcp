import { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import * as episodeEvents from '../../../desktop/episode-events.js';
import { ExternalApiToolExecutor } from '../../../desktop/externalApi/externalApiToolExecutor.js';
import {
  MockExternalApiServer,
  startMockExternalApiServer,
} from '../../../desktop/externalApi/mockExternalApiServer.js';
import { ExternalApiInstance } from '../../../desktop/externalApi/types.js';
import { DesktopMcpServer } from '../../../server.desktop.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import type { TableauDesktopToolContext } from '../toolContext.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getValidateWorkbookXmlTool } from './validateWorkbookXml.js';

const validationResultSchema = z.object({
  isValid: z.boolean(),
  issues: z
    .array(
      z.object({
        severity: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
});

describe('validateWorkbookXmlTool', () => {
  it('should create a tool instance with correct properties', () => {
    const tool = getValidateWorkbookXmlTool(new DesktopMcpServer());
    expect(tool.name).toBe('validate-workbook-xml');
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool.paramsSchema).toMatchObject({
      session: expect.any(Object),
      xml: expect.any(Object),
    });
  });

  it('should return error for malformed workbook content', async () => {
    const eventSpy = vi.spyOn(episodeEvents, 'emitEpisodeEvent');
    const errorSpy = vi.spyOn(episodeEvents, 'emitToolErrorEvent');
    try {
      const result = await getResult('<workbook><worksheets></workbook>');

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Workbook structure has');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'validate-workbook-xml',
          error: 'Tool returned an error result.',
        }),
      );
      expect(eventSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          type: 'tool_end',
          tool: 'validate-workbook-xml',
          success: false,
          outcome: 'failed',
        }),
      );
    } finally {
      errorSpy.mockRestore();
      eventSpy.mockRestore();
    }
  });

  it('should include fix suggestion referencing apply-workbook', async () => {
    const result = await getResult('<bad xml');

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('apply-workbook');
  });

  it('should list numbered errors when multiple issues exist', async () => {
    const result = await getResult('<a><b></a></c>');

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toMatch(/\d+\./);
  });
});

describe('validateWorkbookXmlTool with External Client API transport', () => {
  let server: MockExternalApiServer;

  beforeEach(async () => {
    vi.clearAllMocks();
    server = await startMockExternalApiServer();
  });

  afterEach(async () => {
    await server.close();
  });

  it('calls the server-side validation endpoint for well-formed XML', async () => {
    const executor = new ExternalApiToolExecutor({ discover: () => [instanceFor(server)] });
    await executor.start();

    const result = await getResult('<?xml version="1.0"?><workbook><worksheets/></workbook>', {
      session: '999',
      getExecutor: vi.fn<GetExecutor>().mockResolvedValue(executor),
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(validationResultSchema.parse(JSON.parse(result.content[0].text))).toEqual({
      isValid: true,
      issues: [],
    });
    expect(server.requests.map((request) => request.path)).toEqual([
      '/v0/workbook/document:validate',
    ]);
  });

  it('surfaces server validation issues as the authoritative result', async () => {
    server.setOverride('POST /v0/workbook/document:validate', {
      status: 200,
      body: JSON.stringify({
        isValid: false,
        issues: [
          {
            severity: 'error',
            message: 'Dashboard zone references missing worksheet "Missing Sheet"',
          },
        ],
      }),
    });
    const executor = new ExternalApiToolExecutor({ discover: () => [instanceFor(server)] });
    await executor.start();

    const result = await getResult('<?xml version="1.0"?><workbook><worksheets/></workbook>', {
      session: '999',
      getExecutor: vi.fn<GetExecutor>().mockResolvedValue(executor),
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(validationResultSchema.parse(JSON.parse(result.content[0].text))).toEqual({
      isValid: false,
      issues: [
        {
          severity: 'error',
          message: 'Dashboard zone references missing worksheet "Missing Sheet"',
        },
      ],
    });
  });

  it('adds dashboard size warnings beside the server result without changing isError', async () => {
    const executor = new ExternalApiToolExecutor({ discover: () => [instanceFor(server)] });
    await executor.start();

    const result = await getResult(
      '<?xml version="1.0"?><workbook><worksheets/><dashboards>' +
        "<dashboard name='Overview'><size maxwidth='1400' minheight='2400' minwidth='1400' sizing-mode='vscroll'/><zones/></dashboard>" +
        '</dashboards></workbook>',
      { session: '999', getExecutor: vi.fn<GetExecutor>().mockResolvedValue(executor) },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(2);
    invariant(result.content[0].type === 'text');
    expect(validationResultSchema.parse(JSON.parse(result.content[0].text))).toEqual({
      isValid: true,
      issues: [],
    });
    invariant(result.content[1].type === 'text');
    expect(result.content[1].text).toContain('Dashboard size warning(s) (1):');
    expect(result.content[1].text).toContain(
      'Dashboard "Overview" has an invalid size <size minwidth="1400" maxwidth="1400" minheight="2400" sizing-mode="vscroll"/>',
    );
    expect(result.content[1].text).toContain(
      'Applying repairs it to <size minheight="2400" maxheight="2400" sizing-mode="vscroll"/>.',
    );
  });

  it('returns only the server result when every dashboard size is valid', async () => {
    const executor = new ExternalApiToolExecutor({ discover: () => [instanceFor(server)] });
    await executor.start();

    const result = await getResult(
      '<?xml version="1.0"?><workbook><worksheets/><dashboards>' +
        "<dashboard name='Overview'><size minheight='800' maxheight='800' sizing-mode='vscroll'/><zones/></dashboard>" +
        '</dashboards></workbook>',
      { session: '999', getExecutor: vi.fn<GetExecutor>().mockResolvedValue(executor) },
    );

    expect(result.content).toHaveLength(1);
  });

  it('keeps the local well-formed check as a preflight before calling the server', async () => {
    const executor = new ExternalApiToolExecutor({ discover: () => [instanceFor(server)] });
    await executor.start();

    const result = await getResult('<workbook><worksheets></workbook>', {
      session: '999',
      getExecutor: vi.fn<GetExecutor>().mockResolvedValue(executor),
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toContain('Workbook structure has');
    expect(server.requests).toEqual([]);
  });
});

type GetExecutor = TableauDesktopToolContext['getExecutor'];

function getResult(
  xml: string,
  options?: { session?: string; getExecutor?: GetExecutor },
): Promise<CallToolResult> {
  const tool = getValidateWorkbookXmlTool(new DesktopMcpServer());
  return Provider.from(tool.callback).then((callback) =>
    callback(
      { session: options?.session, xml },
      {
        ...getMockRequestHandlerExtra(),
        ...(options?.getExecutor
          ? {
              getExecutor: options.getExecutor,
            }
          : {}),
      },
    ),
  );
}

const instanceFor = (server: MockExternalApiServer): ExternalApiInstance => ({
  baseUrl: server.baseUrl,
  token: 'valid-token',
  pid: 999,
  instanceId: 'inst-tool-validate',
  apiVersion: '1.0',
});
