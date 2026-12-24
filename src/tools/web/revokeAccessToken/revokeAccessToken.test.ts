import { AuthInfo, CallToolResult } from '@modelcontextprotocol/server';

import * as loggerModule from '../../../logging/logger.js';
import { WebMcpServer } from '../../../server.web.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getRevokeAccessTokenTool } from './revokeAccessToken.js';

const MOCK_ISSUER = 'https://sso.online.tableau.com';
const MOCK_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.dGVzdC1wYXlsb2Fk.signature';
const MOCK_JWE_TOKEN = 'eyJhbGciOiJSU0EtT0FFUC0yNTYifQ.encrypted-key.iv.ciphertext.tag';
const MOCK_SERVER = 'https://my-tableau-server.com';
const MOCK_CLIENT_ID = 'https://client.dev/oauth/metadata.json';

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('revokeAccessTokenTool', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
  });

  it('should create a tool instance with correct properties', async () => {
    const tool = getRevokeAccessTokenTool(new WebMcpServer());
    const annotations = await Provider.from(tool.annotations);
    expect(tool.name).toBe('revoke-access-token');
    expect(tool.paramsSchema).toEqual({});
    expect(annotations?.readOnlyHint).toBe(false);
    expect(annotations?.destructiveHint).toBe(true);
    expect(annotations?.idempotentHint).toBe(true);
    expect(annotations?.openWorldHint).toBe(false);
  });

  describe('disabled property', () => {
    it('should be disabled when AUTH is not oauth (default PAT mode)', async () => {
      // Default test env uses PAT auth, not oauth
      vi.stubEnv('OAUTH_ISSUER', undefined);
      const tool = getRevokeAccessTokenTool(new WebMcpServer());
      expect(await Provider.from(tool.disabled)).toBe(true);
    });

    it('is disabled for an external IdP whose revocation endpoint is not managed here', async () => {
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', 'https://idp.example.com');
      vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
      vi.stubEnv('OAUTH_EXTERNAL_DISCOVERY', 'true');
      const tool = getRevokeAccessTokenTool(new WebMcpServer());

      expect(await Provider.from(tool.disabled)).toBe(true);
    });

    it('should be enabled when AUTH=oauth', async () => {
      // Use OAUTH_EMBEDDED_AUTHZ_SERVER=false to avoid the JWE private key requirement
      vi.stubEnv('AUTH', 'oauth');
      vi.stubEnv('OAUTH_ISSUER', MOCK_ISSUER);
      vi.stubEnv('OAUTH_EMBEDDED_AUTHZ_SERVER', 'false');
      const tool = getRevokeAccessTokenTool(new WebMcpServer());
      expect(await Provider.from(tool.disabled)).toBe(false);
    });
  });

  describe('Bearer auth (Tableau authZ server mode)', () => {
    function makeBearerExtra(): ReturnType<typeof getMockRequestHandlerExtra> {
      const extra = getMockRequestHandlerExtra();
      extra.config.oauth.issuer = MOCK_ISSUER;
      extra.tableauAuthInfo = {
        type: 'Bearer',
        raw: MOCK_TOKEN,
        username: 'test@example.com',
        server: MOCK_ISSUER,
        siteId: 'test-site-id',
        siteName: 'test-site',
        clientId: MOCK_CLIENT_ID, // OAuth client_id resolved from the Tableau JWT (client_id claim, or aud during compatibility window)
      };
      return extra;
    }

    it('should POST form-encoded body with client_id to the issuer revocation endpoint', async () => {
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
      await getToolResult(makeBearerExtra());

      const expectedBody = new URLSearchParams({
        token: MOCK_TOKEN,
        client_id: MOCK_CLIENT_ID,
      }).toString();

      expect(mockFetch).toHaveBeenCalledWith(
        `${MOCK_ISSUER}/oauth2/revoke`,
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: expectedBody,
        }),
      );
    });

    it('should use tableauAuthInfo.clientId as the client_id in the revocation request', async () => {
      const TABLEAU_DERIVED_CLIENT_ID = 'https://tableau-client-from-jwt.example.com';
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));

      const extra = makeBearerExtra();
      extra.tableauAuthInfo = {
        type: 'Bearer',
        raw: MOCK_TOKEN,
        username: 'test@example.com',
        server: MOCK_ISSUER,
        siteId: 'test-site-id',
        siteName: 'test-site',
        clientId: TABLEAU_DERIVED_CLIENT_ID,
      };
      await getToolResult(extra);

      expect(mockFetch).toHaveBeenCalledWith(
        `${MOCK_ISSUER}/oauth2/revoke`,
        expect.objectContaining({
          body: new URLSearchParams({
            token: MOCK_TOKEN,
            client_id: TABLEAU_DERIVED_CLIENT_ID,
          }).toString(),
        }),
      );
    });

    it('should return an error when tableauAuthInfo.clientId is missing', async () => {
      const extra = getMockRequestHandlerExtra();
      extra.config.oauth.issuer = MOCK_ISSUER;
      extra.tableauAuthInfo = {
        type: 'Bearer',
        raw: MOCK_TOKEN,
        username: 'test@example.com',
        server: MOCK_ISSUER,
        siteId: 'test-site-id',
        siteName: 'test-site',
        // clientId absent: no OAuth client_id could be resolved from the JWT
      };

      const result = await getToolResult(extra);

      expect(result.isError).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('client_id');
    });

    it('should return a success result on HTTP 200', async () => {
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
      const result = await getToolResult(makeBearerExtra());

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('submitted for revocation');
    });

    it('should return an error result when the revocation endpoint returns non-200', async () => {
      mockFetch.mockResolvedValue(new Response('unauthorized', { status: 401 }));
      const result = await getToolResult(makeBearerExtra());

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('401');
    });

    it('should return an error result on network failure', async () => {
      mockFetch.mockRejectedValue(new Error('fetch failed: connection refused'));
      const result = await getToolResult(makeBearerExtra());

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('connection refused');
    });

    it('should not expose the raw token in the success response', async () => {
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
      const result = await getToolResult(makeBearerExtra());

      const fullText = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      expect(fullText).not.toContain(MOCK_TOKEN);
      expect(fullText).not.toContain('eyJ'); // no JWT fragment in output
    });
  });

  describe('X-Tableau-Auth (embedded authZ mode)', () => {
    function makeEmbeddedExtra(
      rawMcpToken?: string,
    ): ReturnType<typeof getMockRequestHandlerExtra> & { authInfo?: AuthInfo } {
      const extra = getMockRequestHandlerExtra() as ReturnType<
        typeof getMockRequestHandlerExtra
      > & { authInfo?: AuthInfo };
      extra.config.oauth.issuer = MOCK_ISSUER;
      extra.tableauAuthInfo = {
        type: 'X-Tableau-Auth',
        username: 'test-user',
        server: MOCK_SERVER,
        siteId: 'site-id',
        siteName: 'test-site',
        accessToken: 'tableau-access-token',
        refreshToken: 'tableau-refresh-token',
      };
      if (rawMcpToken !== undefined) {
        extra.authInfo = {
          token: rawMcpToken,
          clientId: 'test-client',
          scopes: [],
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        };
      }
      return extra;
    }

    it('should POST the raw MCP JWE to the local revoke endpoint with token_type_hint', async () => {
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
      const extra = makeEmbeddedExtra(MOCK_JWE_TOKEN);
      await getToolResult(extra);

      expect(mockFetch).toHaveBeenCalledWith(
        `${MOCK_ISSUER}/oauth2/revoke`,
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: MOCK_JWE_TOKEN, token_type_hint: 'access_token' }),
        }),
      );
    });

    it('should return success on HTTP 200', async () => {
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
      const result = await getToolResult(makeEmbeddedExtra(MOCK_JWE_TOKEN));

      expect(result.isError).toBe(false);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('submitted for revocation');
    });

    it('should return an error result when the revocation endpoint returns non-200', async () => {
      mockFetch.mockResolvedValue(new Response('error', { status: 500 }));
      const result = await getToolResult(makeEmbeddedExtra(MOCK_JWE_TOKEN));

      expect(result.isError).toBe(true);
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('500');
    });

    it('should not expose the raw JWE token in the success response', async () => {
      mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
      const result = await getToolResult(makeEmbeddedExtra(MOCK_JWE_TOKEN));

      const fullText = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      expect(fullText).not.toContain(MOCK_JWE_TOKEN);
    });
  });

  describe('Passthrough auth (not supported)', () => {
    it('should return an error and make no fetch call for Passthrough auth', async () => {
      const extra = getMockRequestHandlerExtra();
      extra.tableauAuthInfo = {
        type: 'Passthrough',
        username: 'test-user',
        userId: 'user-id',
        server: MOCK_SERVER,
        siteId: 'site-id',
        siteName: 'test-site',
        raw: 'x-tableau-auth-session-token',
      };
      const result = await getToolResult(extra);

      expect(result.isError).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
      invariant(result.content[0].type === 'text');
      expect(result.content[0].text).toContain('Passthrough');
    });
  });
});

async function getToolResult(
  extra: ReturnType<typeof getMockRequestHandlerExtra>,
): Promise<CallToolResult> {
  const tool = getRevokeAccessTokenTool(new WebMcpServer());
  const callback = await Provider.from(tool.callback);
  return await callback({}, extra);
}
