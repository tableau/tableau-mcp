import { ZodiosError } from '@zodios/core';
import { AxiosError } from 'axios';
import { Ok } from 'ts-results-es';
import { z, ZodError } from 'zod';

import pkg from '../../../package.json';
import { QueryValidationSubtype } from '../../errors/errorSubtypes.js';
import {
  AdminOnlyError,
  ArgsValidationError,
  DatasourceNotAllowedError,
  QueryValidationError,
  ServiceUnavailableError,
  ZodiosValidationError,
} from '../../errors/mcpToolError.js';
import * as loggerModule from '../../logging/logger.js';
import { notifier } from '../../logging/notification.js';
import { RouteSafetyError } from '../../sdks/routeSafety/core.js';
import { SiteRole } from '../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../server.web.js';
import { TableauAuthInfo } from '../../server/oauth/schemas.js';
import invariant from '../../utils/invariant.js';
import { WebTool } from './tool.js';
import { getMockRequestHandlerExtra, MOCK_SITE_LUID, MOCK_USER_LUID } from './toolContext.mock.js';

// Mock for product telemetry - tracks calls to send()
const mockTelemetrySend = vi.hoisted(() => vi.fn());
vi.mock('../../telemetry/productTelemetry/telemetryForwarder.js', () => ({
  getProductTelemetry: vi.fn().mockReturnValue({
    send: mockTelemetrySend,
  }),
}));

// Mock for MonCloud telemetry - tracks calls to recordMetric()
const mockRecordMetric = vi.hoisted(() => vi.fn());
vi.mock('../../telemetry/init.js', () => ({
  getTelemetryProvider: vi.fn().mockReturnValue({
    initialize: vi.fn(),
    recordMetric: mockRecordMetric,
    recordHistogram: vi.fn(),
  }),
}));

const mockRecordToolCall = vi.hoisted(() => vi.fn());
vi.mock('../../activityLog/init.js', () => ({
  recordToolCall: mockRecordToolCall,
}));

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('Tool', () => {
  const mockExtra = getMockRequestHandlerExtra();

  const mockParams = {
    server: new WebMcpServer(),
    name: 'get-datasource-metadata',
    minRequiredRole: SiteRole.VIEWER,
    description: 'A test tool',
    paramsSchema: {
      param1: z.string(),
    },
    annotations: {
      title: 'Get Datasource Metadata',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: vi.fn(),
  } as const;

  it('should create a tool instance with correct properties', () => {
    const tool = new WebTool(mockParams);

    expect(tool.name).toBe(mockParams.name);
    expect(tool.description).toBe(mockParams.description);
    expect(tool.paramsSchema).toBe(mockParams.paramsSchema);
    expect(tool.callback).toBe(mockParams.callback);
  });

  it('should log invocation with provided args', () => {
    const spy = vi.spyOn(notifier, 'debug');

    const tool = new WebTool(mockParams);
    const testArgs = { param1: 'test' };

    tool.notifyInvocation({ requestId: '2', args: testArgs, username: 'test-user' });

    const server = expect.any(Object);
    expect(spy).toHaveBeenCalledExactlyOnceWith(server, {
      type: 'tool',
      requestId: '2',
      username: 'test-user',
      tool: {
        name: 'get-datasource-metadata',
        args: testArgs,
      },
    });
  });

  it('redacts confirmation / approval tokens from the invocation notification', () => {
    const spy = vi.spyOn(notifier, 'debug');

    const tool = new WebTool(mockParams);
    tool.notifyInvocation({
      requestId: '3',
      args: { param1: 'test', confirmationToken: 'v1.1.SECRET.x.y', approvalToken: 'APPROVAL' },
    });

    expect(spy).toHaveBeenCalledExactlyOnceWith(expect.any(Object), {
      type: 'tool',
      requestId: '3',
      username: undefined,
      tool: {
        name: 'get-datasource-metadata',
        args: { param1: 'test', confirmationToken: '<redacted>', approvalToken: '<redacted>' },
      },
    });
  });

  it('never writes a confirmation token into the debug log line', async () => {
    const tool = new WebTool(mockParams);
    const logSpy = vi.spyOn(loggerModule, 'log').mockImplementation(() => {});

    await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test', confirmationToken: 'v1.1.SECRET.x.y' } as { param1: string },
      callback: async () => new Ok({ ok: true }),
      constrainSuccessResult: (result) => ({ type: 'success', result }),
    });

    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).not.toContain('SECRET');
    expect(logged).toContain('<redacted>');
  });

  it('should return successful result when callback succeeds', async () => {
    const tool = new WebTool(mockParams);
    const successResult = { data: 'success' };
    const callback = vi
      .fn()
      .mockImplementation(async (_requestId: string) => new Ok(successResult));

    const spy = vi.spyOn(tool, 'notifyInvocation');
    const logSpy = vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
    const result = await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test' },
      callback,
      constrainSuccessResult: (result) => {
        return {
          type: 'success',
          result,
        };
      },
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toEqual(successResult);

    expect(spy).toHaveBeenCalledExactlyOnceWith({
      requestId: 2,
      args: {
        param1: 'test',
      },
    });

    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('get-datasource-metadata'),
        level: 'debug',
        logger: 'tool',
        tool_name: 'get-datasource-metadata',
        request_id: '2',
      }),
      mockExtra,
    );

    logSpy.mockRestore();
  });

  it('should return error result when callback throws', async () => {
    const tool = new WebTool(mockParams);
    const errorMessage = 'Test error';
    const callback = vi.fn().mockImplementation(async (_requestId: string) => {
      throw new Error(errorMessage);
    });

    const logSpy = vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
    const result = await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test' },
      callback,
      constrainSuccessResult: (result) => {
        return {
          type: 'success',
          result,
        };
      },
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('requestId: 2, error: Test error');

    // The error log must identify which tool failed and the request id as structured fields,
    // since the debug-level invocation log that carries them may be gated off in prod.
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Tool execution failed',
        level: 'error',
        logger: 'tool',
        tool_name: 'get-datasource-metadata',
        request_id: '2',
        data: expect.objectContaining({ message: errorMessage }),
      }),
      mockExtra,
    );

    logSpy.mockRestore();
  });

  it('should map a thrown RouteSafetyError to an args-validation error and log a warning', async () => {
    const tool = new WebTool(mockParams);
    const logSpy = vi.spyOn(loggerModule, 'log').mockImplementation(() => {});

    const result = await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test' },
      callback: () => {
        throw new RouteSafetyError("Path parameter 'viewId' is not a valid route segment");
      },
      constrainSuccessResult: (result) => ({ type: 'success', result }),
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe("Path parameter 'viewId' is not a valid route segment");

    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        logger: 'tool',
        tool_name: 'get-datasource-metadata',
        request_id: '2',
      }),
      mockExtra,
    );
    // A route-safety rejection is not an unexpected failure: no error-level log.
    expect(logSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error' }),
      expect.anything(),
    );
    expect(mockTelemetrySend).toHaveBeenCalledWith(
      'tool_call',
      expect.objectContaining({ success: false, error_code: '400' }),
    );

    logSpy.mockRestore();
  });

  it('should constrain the success result', async () => {
    const tool = new WebTool(mockParams);
    const successResult = { data: 'success' };

    const result = await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test' },
      callback: () => Promise.resolve(Ok(successResult)),
      constrainSuccessResult: (result) => {
        return {
          type: 'success',
          result: {
            ...result,
            additionalField: 'extra',
          },
        };
      },
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      ...successResult,
      additionalField: 'extra',
    });
  });

  it('should return empty result when the constrained result is empty', async () => {
    const tool = new WebTool(mockParams);
    const successResult = { data: 'success' };

    const result = await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test' },
      callback: () => Promise.resolve(Ok(successResult)),
      constrainSuccessResult: (_result) => {
        return {
          type: 'empty',
          message: 'No data found',
        };
      },
    });

    expect(result.isError).toBe(false);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('No data found');
  });

  it('should return error result when the constrained result is error', async () => {
    const tool = new WebTool(mockParams);
    const successResult = { data: 'success' };

    const result = await tool.logAndExecute({
      extra: mockExtra,
      args: { param1: 'test' },
      callback: () => Promise.resolve(Ok(successResult)),
      constrainSuccessResult: (_result) => {
        return {
          type: 'error',
          message: 'An error occurred',
        };
      },
    });

    expect(result.isError).toBe(true);
    invariant(result.content[0].type === 'text');
    expect(result.content[0].text).toBe('An error occurred');
  });

  // W-23757363: a bare "Request failed with status code 401" was being paraphrased by the model
  // into a misleading "feature not configured" message. A raw REST 401/403 thrown from the callback
  // must be classified into clear, self-explanatory guidance naming the targeted site + pod.
  describe('auth error classification (W-23757363)', () => {
    it('should return clear authentication guidance naming site + pod on a raw 401', async () => {
      const tool = new WebTool(mockParams);
      const axiosError = new AxiosError('Request failed with status code 401');
      axiosError.response = { status: 401 } as AxiosError['response'];

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => {
          throw axiosError;
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      const text = result.content[0].text;
      expect(text).toContain('Authentication failed (401)');
      expect(text).toContain('missing, invalid, or expired');
      expect(text).toContain('site "tc25"');
      expect(text).toContain('pod "https://my-tableau-server.com"');
      expect(text).toContain('verify the request targeted the intended server');
      // Never leaks the raw axios message the model was misreading.
      expect(text).not.toBe('requestId: 2, error: Request failed with status code 401');
    });

    it('should return clear permission guidance on a raw 403', async () => {
      const tool = new WebTool(mockParams);
      const axiosError = new AxiosError('Request failed with status code 403');
      axiosError.response = { status: 403 } as AxiosError['response'];

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => {
          throw axiosError;
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      const text = result.content[0].text;
      expect(text).toContain('Permission denied (403)');
      expect(text).toContain('may lack the required site role or permission');
      expect(text).toContain('site "tc25"');
    });

    it('should NOT reclassify a curated McpToolError that carries its own 403 message', async () => {
      const tool = new WebTool(mockParams);
      const message =
        'This tool requires site administrator permissions. Your site role is: Viewer';

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => {
          throw new AdminOnlyError(message);
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toBe(`requestId: 2, error: ${message}`);
    });

    it('should leave a non-auth McpToolError (503) with its generic result', async () => {
      const tool = new WebTool(mockParams);

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => {
          throw new ServiceUnavailableError('Temporarily unavailable');
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toBe('requestId: 2, error: Temporarily unavailable');
    });

    it('should leave a plain Error (no HTTP status) with its generic result', async () => {
      const tool = new WebTool(mockParams);

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => {
          throw new Error('Something unexpected happened');
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toBe('requestId: 2, error: Something unexpected happened');
    });
  });

  describe('product telemetry', () => {
    beforeEach(() => {
      mockTelemetrySend.mockClear();
    });

    it.each(['2025-11-25', '2026-07-28', undefined])(
      'includes the protocol version on failed tool calls (%s)',
      async (protocolVersion) => {
        await new WebTool(mockParams).logAndExecute({
          extra: getMockRequestHandlerExtra({ protocolVersion }),
          args: { param1: 'test' },
          callback: async () => {
            throw new Error('Callback failed');
          },
          constrainSuccessResult: (result) => ({ type: 'success', result }),
        });

        expect(mockTelemetrySend).toHaveBeenCalledExactlyOnceWith(
          'tool_call',
          expect.objectContaining({
            mcp_protocol_version: protocolVersion ?? 'unknown',
            success: false,
          }),
        );
      },
    );

    it('should send telemetry with success=true and empty error_code on success', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          tool_name: 'get-datasource-metadata',
          request_id: '2',
          session_id: '',
          site_luid: MOCK_SITE_LUID,
          user_luid: MOCK_USER_LUID,
          success: true,
          error_code: '',
          error_message: '',
        }),
      );
    });

    it('should send telemetry with success=false on callback error', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => {
          throw new Error('Callback failed');
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '500',
          error_message: 'unknown',
        }),
      );
    });

    it('should send only the McpToolError type slug as error_message, never the message text', async () => {
      const tool = new WebTool(mockParams);

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () =>
          Promise.resolve(
            new ArgsValidationError(
              "Field 'SecretFieldXYZ' was not found in the datasource.",
            ).toErr(),
          ),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      // The client still sees the full message.
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('SecretFieldXYZ');
      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '400',
          error_message: 'args-validation',
        }),
      );
      expect(JSON.stringify(mockTelemetrySend.mock.calls)).not.toContain('SecretFieldXYZ');
    });

    it('sends the stable type slug (not the message) as error_message, leaving tool output unchanged', async () => {
      const tool = new WebTool(mockParams);

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () =>
          Promise.resolve(
            new DatasourceNotAllowedError('Datasource "Secret Sales" is not allowed').toErr(),
          ),
        constrainSuccessResult: (r) => ({ type: 'success', result: r }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '403',
          error_message: 'datasource-not-allowed',
          error_subtype: '',
        }),
      );

      // The error text returned to the client is unchanged
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toBe('Datasource "Secret Sales" is not allowed');
    });

    it('sends the hand-assigned sub-code as error_subtype for a generic-bucket error', async () => {
      const tool = new WebTool(mockParams);

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () =>
          Promise.resolve(
            new QueryValidationError(
              'Filter validation failed for field "Secret Sales".',
              QueryValidationSubtype.FilterValueInvalid,
            ).toErr(),
          ),
        constrainSuccessResult: (r) => ({ type: 'success', result: r }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '400',
          error_message: 'query-validation',
          error_subtype: 'filter-value-invalid',
        }),
      );

      // The same slug is surfaced on the result's _meta so the app's record-event path can forward
      // it to telemetry instead of the raw message — which stays in content for the user, unchanged.
      // The HTTP status rides along too (PII-free), for the untyped-bucket fallback.
      expect(result._meta).toEqual({
        'tableau/errorType': 'query-validation',
        'tableau/errorSubtype': 'filter-value-invalid',
        'tableau/errorCode': '400',
      });
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Secret Sales');
    });

    it('should send telemetry with actual HTTP status code on API error', async () => {
      const tool = new WebTool(mockParams);
      const axiosError = new AxiosError('Unauthorized');
      axiosError.response = { status: 401 } as AxiosError['response'];

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => {
          throw axiosError;
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '401',
        }),
      );
    });

    it('leaves error_code empty on a constrained error that carries no HTTP status', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: () => ({ type: 'error', message: 'Constrained error' }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '',
          error_message: 'unknown',
        }),
      );
    });

    it('should send the constrained error type slug as error_message, never the message text', async () => {
      const tool = new WebTool(mockParams);
      const message = 'The following fields have sort priorities that are duplicated: "Gene Name"';

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: () => ({
          type: 'error',
          message,
          error: new DatasourceNotAllowedError(message),
        }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_code: '403',
          error_message: 'datasource-not-allowed',
        }),
      );
      expect(JSON.stringify(mockTelemetrySend.mock.calls)).not.toContain('Gene Name');
    });

    it('should send telemetry with success=true on constrained empty result', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: () => ({ type: 'empty', message: 'No data' }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: true,
          error_code: '',
        }),
      );
    });

    const bearerAuthInfo = (clientId: string | undefined): TableauAuthInfo => ({
      type: 'Bearer',
      username: 'user@example.com',
      server: 'https://my-tableau.example.com',
      siteId: 'abc123',
      siteName: 'my-site',
      userId: 'uid-1',
      raw: 'fake-token',
      clientId,
    });

    it('should include raw oauth_client_id and mapped display name for a known Bearer client', async () => {
      const tool = new WebTool(mockParams);
      const clientId = 'https://claude.ai/.well-known/oauth/client-metadata.json';

      await tool.logAndExecute({
        extra: { ...mockExtra, tableauAuthInfo: bearerAuthInfo(clientId) },
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          oauth_client_id: clientId,
          oauth_client_display_name: 'Claude',
          auth_type: 'tableau-oauth',
        }),
      );
    });

    it('should fall back oauth_client_display_name to the raw client_id for an unknown Bearer client', async () => {
      const tool = new WebTool(mockParams);
      const clientId = 'https://www.unknown-client.com/.well-known/oauth/client-metadata.json';

      await tool.logAndExecute({
        extra: { ...mockExtra, tableauAuthInfo: bearerAuthInfo(clientId) },
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          oauth_client_id: clientId,
          oauth_client_display_name: clientId,
        }),
      );
    });

    it('should emit empty oauth client fields when there is no Bearer client id', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          oauth_client_id: '',
          oauth_client_display_name: '',
          // mockExtra has no tableauAuthInfo, so auth_type falls through to config.auth ('pat' in tests).
          auth_type: 'pat',
        }),
      );
    });

    // Embedded OAuth normalizes tableauAuthInfo to 'X-Tableau-Auth' (see
    // accessTokenValidator), but the MCP-level authInfo still carries the client id. This
    // constructs that production shape rather than a synthetic Bearer.
    const embeddedTableauAuthInfo: TableauAuthInfo = {
      type: 'X-Tableau-Auth',
      username: 'user@example.com',
      server: 'https://my-tableau.example.com',
      siteName: 'my-site',
      userId: 'uid-1',
    };

    it('should populate oauth client telemetry from authInfo.clientId on the embedded-OAuth path', async () => {
      const tool = new WebTool(mockParams);
      const clientId = 'https://claude.ai/.well-known/oauth/client-metadata.json';

      await tool.logAndExecute({
        extra: {
          ...mockExtra,
          tableauAuthInfo: embeddedTableauAuthInfo,
          authInfo: {
            token: 'fake-mcp-access-token',
            clientId,
            scopes: [],
            extra: embeddedTableauAuthInfo,
          },
        },
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          oauth_client_id: clientId,
          oauth_client_display_name: 'Claude',
        }),
      );
    });

    it('should sanitize an attacker-influenceable Bearer client_id before emitting telemetry', async () => {
      const tool = new WebTool(mockParams);
      const rawClientId =
        'https://user:secret@claude.ai/.well-known/oauth/client-metadata.json?token=abc#frag';

      await tool.logAndExecute({
        extra: { ...mockExtra, tableauAuthInfo: bearerAuthInfo(rawClientId) },
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          oauth_client_id: 'https://claude.ai/.well-known/oauth/client-metadata.json',
          oauth_client_display_name: 'Claude',
        }),
      );
    });

    it('should tag tool_call with the server version and the MCP clientInfo name and version', async () => {
      const tool = new WebTool({
        ...mockParams,
        server: new WebMcpServer({ clientInfo: { name: 'claude-ai', version: '0.1.0' } }),
      });

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          mcp_version: pkg.version,
          client_name: 'claude-ai',
          client_version: '0.1.0',
        }),
      );
    });

    it('should send empty client_name and client_version when the client sent no clientInfo', async () => {
      const server = new WebMcpServer();
      vi.mocked(server.mcpServer.server.getClientVersion).mockReturnValue(undefined);
      const tool = new WebTool({ ...mockParams, server });

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          mcp_version: pkg.version,
          client_name: '',
          client_version: '',
        }),
      );
    });

    it('should cap client_name and client_version at 200 characters', async () => {
      const tool = new WebTool({
        ...mockParams,
        server: new WebMcpServer({
          clientInfo: { name: 'n'.repeat(500), version: 'v'.repeat(500) },
        }),
      });

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          client_name: 'n'.repeat(200),
          client_version: 'v'.repeat(200),
        }),
      );
    });

    it('should still return the tool result when reading clientInfo throws', async () => {
      const server = new WebMcpServer();
      Object.defineProperty(server, 'clientInfo', {
        get: () => {
          throw new Error('clientInfo unavailable');
        },
      });
      const tool = new WebTool({ ...mockParams, server });

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(false);
      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: true,
          client_name: '',
          client_version: '',
        }),
      );
    });
  });

  describe('Activity Log', () => {
    beforeEach(() => {
      mockRecordToolCall.mockClear();
    });

    it('should record an mcp_tool_call with the call details on success', async () => {
      const tool = new WebTool(mockParams);
      const extra = getMockRequestHandlerExtra({
        tableauAuthInfo: {
          type: 'Bearer',
          clientId: 'https://claude.ai/client',
        } as TableauAuthInfo,
        requestInfo: { headers: new Headers({ 'user-agent': 'test-agent/1.0' }) },
      });

      await tool.logAndExecute({
        extra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledTimes(1);
      expect(mockRecordToolCall).toHaveBeenCalledWith({
        toolName: 'get-datasource-metadata',
        siteLuid: MOCK_SITE_LUID,
        userLuid: MOCK_USER_LUID,
        success: true,
        errorCode: '',
        oauthClientId: 'https://claude.ai/client',
        clientName: 'Claude',
        userAgent: 'test-agent/1.0',
        mcpRequestId: '2',
        object: undefined,
      });
    });

    it('should record the object the tool name maps to for the call arguments', async () => {
      const tool = new WebTool({
        ...mockParams,
        paramsSchema: { datasourceLuid: z.string() },
      });

      await tool.logAndExecute({
        extra: mockExtra,
        args: { datasourceLuid: '11111111-2222-3333-4444-555555555555' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledWith(
        expect.objectContaining({
          object: { type: 'datasource', luid: '11111111-2222-3333-4444-555555555555' },
        }),
      );
    });

    it('should record the failure and its HTTP status when the callback throws', async () => {
      const tool = new WebTool(mockParams);
      const axiosError = new AxiosError('Request failed with status code 403');
      axiosError.response = { status: 403 } as AxiosError['response'];

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => {
          throw axiosError;
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, errorCode: '403', userAgent: undefined }),
      );
    });

    it('should default a thrown error with no HTTP status to 500', async () => {
      const tool = new WebTool(mockParams);

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => {
          throw new Error('Something unexpected happened');
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, errorCode: '500' }),
      );

      // Untyped error: _meta carries the generic 'unknown' type plus the HTTP status, so the app's
      // record-event path can forward 'unknown/500' rather than a bare, signal-free 'unknown'.
      expect(result._meta).toEqual({
        'tableau/errorType': 'unknown',
        'tableau/errorCode': '500',
      });
    });

    it('should record the failure of a typed Err result', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(new DatasourceNotAllowedError('Not allowed').toErr()),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, errorCode: '403' }),
      );
    });

    it('should record a constrained error result as a failure', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: () => ({ type: 'error', message: 'Not allowed' }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, errorCode: '' }),
      );
    });

    it('should record the ZodiosValidationError passthrough as a success, since the client gets its data', async () => {
      const tool = new WebTool(mockParams);
      const zodiosError = new ZodiosError(
        'Zodios: Invalid Response',
        undefined,
        { fields: [] },
        new ZodError([]),
      );

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(new ZodiosValidationError(zodiosError).toErr()),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(false);
      expect(mockRecordToolCall).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('should read the LUIDs after the callback, once sign-in has set them', async () => {
      const tool = new WebTool(mockParams);
      const extra = getMockRequestHandlerExtra({ _siteLuid: undefined, _userLuid: undefined });

      await tool.logAndExecute({
        extra,
        args: { param1: 'test-value' },
        callback: () => {
          extra._siteLuid = 'signed-in-site-luid';
          extra._userLuid = 'signed-in-user-luid';
          return Promise.resolve(Ok({ data: 'success' }));
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordToolCall).toHaveBeenCalledWith(
        expect.objectContaining({
          siteLuid: 'signed-in-site-luid',
          userLuid: 'signed-in-user-luid',
        }),
      );
    });

    describe('tool_call parameters', () => {
      const DATASOURCE_LUID = '11111111-2222-3333-4444-555555555555';
      const datasourceParams = { ...mockParams, paramsSchema: { datasourceLuid: z.string() } };

      function sentParameters(): unknown {
        const [, event] = mockTelemetrySend.mock.calls.find(([type]) => type === 'tool_call') ?? [];
        return event?.parameters;
      }

      beforeEach(() => {
        mockTelemetrySend.mockClear();
      });

      it('sends the object as JSON on success, as the last field', async () => {
        await new WebTool(datasourceParams).logAndExecute({
          extra: mockExtra,
          args: { datasourceLuid: DATASOURCE_LUID },
          callback: () => Promise.resolve(Ok({ data: 'success' })),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
        });

        expect(JSON.parse(sentParameters() as string)).toEqual({
          object_type: 'datasource',
          object_luid: DATASOURCE_LUID,
        });
        const [, event] = mockTelemetrySend.mock.calls[0];
        expect(Object.keys(event).at(-1)).toBe('parameters');
      });

      it('sends the object as JSON on error', async () => {
        await new WebTool(datasourceParams).logAndExecute({
          extra: mockExtra,
          args: { datasourceLuid: DATASOURCE_LUID },
          callback: () => {
            throw new Error('Something unexpected happened');
          },
          constrainSuccessResult: (result) => ({ type: 'success', result }),
        });

        expect(JSON.parse(sentParameters() as string)).toEqual({
          object_type: 'datasource',
          object_luid: DATASOURCE_LUID,
        });
      });

      it('sends an empty string when the call has no object', async () => {
        await new WebTool(mockParams).logAndExecute({
          extra: mockExtra,
          args: { param1: 'test-value' },
          callback: () => Promise.resolve(Ok({ data: 'success' })),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
        });

        expect(sentParameters()).toBe('');
      });

      it('merges getTelemetryExtras from a successful result', async () => {
        await new WebTool(mockParams).logAndExecute({
          extra: mockExtra,
          args: { param1: 'test-value' },
          callback: () => Promise.resolve(Ok({ id: DATASOURCE_LUID })),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
          getTelemetryExtras: (result) => ({ object_type: 'workbook', object_luid: result.id }),
        });

        expect(JSON.parse(sentParameters() as string)).toEqual({
          object_type: 'workbook',
          object_luid: DATASOURCE_LUID,
        });
      });

      it('does not call getTelemetryExtras when the call fails', async () => {
        const getTelemetryExtras = vi.fn(() => ({ object_luid: 'x' }));
        await new WebTool(mockParams).logAndExecute({
          extra: mockExtra,
          args: { param1: 'test-value' },
          callback: () => Promise.resolve(new DatasourceNotAllowedError('Not allowed').toErr()),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
          getTelemetryExtras,
        });

        expect(getTelemetryExtras).not.toHaveBeenCalled();
        expect(sentParameters()).toBe('');
      });

      it('still returns the tool result and sends telemetry when getTelemetryExtras throws', async () => {
        const result = await new WebTool(datasourceParams).logAndExecute({
          extra: mockExtra,
          args: { datasourceLuid: DATASOURCE_LUID },
          callback: () => Promise.resolve(Ok({ data: 'success' })),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
          getTelemetryExtras: () => {
            throw new Error('boom');
          },
        });

        expect(result).toEqual({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ data: 'success' }) }],
        });
        expect(mockTelemetrySend).toHaveBeenCalledTimes(1);
        expect(JSON.parse(sentParameters() as string)).toEqual({
          object_type: 'datasource',
          object_luid: DATASOURCE_LUID,
        });
      });

      it('never sends raw argument text', async () => {
        const secretQuery = 'SELECT secret_customer_name FROM orders';
        const secretName = 'Q4 Layoffs Plan';
        await new WebTool({
          ...mockParams,
          paramsSchema: { datasourceLuid: z.string(), query: z.string(), name: z.string() },
        }).logAndExecute({
          extra: mockExtra,
          args: { datasourceLuid: secretName, query: secretQuery, name: secretName },
          callback: () => Promise.resolve(Ok({ data: 'success' })),
          constrainSuccessResult: (result) => ({ type: 'success', result }),
        });

        const sent = JSON.stringify(mockTelemetrySend.mock.calls);
        expect(sent).not.toContain(secretQuery);
        expect(sent).not.toContain(secretName);
        expect(sentParameters()).toBe('');
      });
    });
  });

  describe('recordMetric telemetry', () => {
    beforeEach(() => {
      mockRecordMetric.mockClear();
    });

    it('should record no error on success', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordMetric).toHaveBeenCalledWith('mcp.tool.calls', 1, {
        tool_name: 'get-datasource-metadata',
        request_id: '2',
        error_code: '',
      });
    });

    it('should record tableau_api category when callback throws AxiosError', async () => {
      const tool = new WebTool(mockParams);
      const axiosError = new AxiosError('Forbidden');
      axiosError.response = { status: 403 } as AxiosError['response'];

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => {
          throw axiosError;
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordMetric).toHaveBeenCalledWith('mcp.tool.calls', 1, {
        tool_name: 'get-datasource-metadata',
        request_id: '2',
        error_code: '403',
      });
    });

    it('should record error_code of 500 when callback throws a plain Error with no HTTP status', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => {
          throw new Error('Something unexpected happened');
        },
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordMetric).toHaveBeenCalledWith('mcp.tool.calls', 1, {
        tool_name: 'get-datasource-metadata',
        request_id: '2',
        error_code: '500',
      });
    });

    it('should record business_logic category when callback returns typed Err object', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(new DatasourceNotAllowedError('Not allowed').toErr()),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(mockRecordMetric).toHaveBeenCalledWith('mcp.tool.calls', 1, {
        tool_name: 'get-datasource-metadata',
        request_id: '2',
        error_code: '403',
      });
    });

    it('should record no error on empty constrained result', async () => {
      const tool = new WebTool(mockParams);

      await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test-value' },
        callback: () => Promise.resolve(Ok({ data: 'success' })),
        constrainSuccessResult: () => ({ type: 'empty', message: 'No data' }),
      });

      expect(mockRecordMetric).toHaveBeenCalledWith('mcp.tool.calls', 1, {
        tool_name: 'get-datasource-metadata',
        request_id: '2',
        error_code: '',
      });
    });
  });

  describe('ZodiosError handling', () => {
    it('should return isError: false with data and validation warning for ZodiosError with valid ZodError cause', async () => {
      const tool = new WebTool(mockParams);
      const rawApiData = { fields: [], parameters: [{ unexpected: 'data' }] };
      const zodError = new ZodError([
        {
          code: 'invalid_type',
          expected: 'string',
          input: {},
          path: ['parameters', 0, 'members', 0],
          message: 'Expected string, received object',
        },
      ]);

      const zodiosError = new ZodiosError(
        'Zodios: Invalid Response',
        undefined,
        rawApiData,
        zodError,
      );

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => Promise.resolve(new ZodiosValidationError(zodiosError).toErr()),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data).toEqual(rawApiData.toString());
      expect(parsed.warning).toContain('Expected string, received object');

      // The passthrough result carries the full API payload but is isError: false, so it must
      // NOT leak into telemetry's error_message (keyed off isError, not the false `success`).
      expect(mockTelemetrySend).toHaveBeenCalledWith(
        'tool_call',
        expect.objectContaining({
          success: false,
          error_message: '',
        }),
      );
    });

    it('should return isError: false with validation warning for discriminatedUnion schema errors', async () => {
      const tool = new WebTool(mockParams);
      const rawApiData = {
        parameters: [{ parameterType: 'LIST', members: [{ value: '5', alias: 'Top 5' }] }],
      };

      const schema = z.discriminatedUnion('parameterType', [
        z.object({ parameterType: z.literal('LIST'), members: z.array(z.string()) }).strict(),
        z.object({ parameterType: z.literal('RANGE'), min: z.number(), max: z.number() }).strict(),
      ]);

      const parseResult = schema.safeParse(rawApiData.parameters[0]);
      expect(parseResult.success).toBe(false);
      if (parseResult.success) return;

      const zodiosError = new ZodiosError(
        'Zodios: Invalid Response',
        undefined,
        rawApiData,
        parseResult.error,
      );

      const result = await tool.logAndExecute({
        extra: mockExtra,
        args: { param1: 'test' },
        callback: () => Promise.resolve(new ZodiosValidationError(zodiosError).toErr()),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      });

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.data).toEqual(rawApiData.toString());
      expect(parsed.warning).toContain('Validation error');
    });
  });
});
