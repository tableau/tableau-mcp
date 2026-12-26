import { generateKeyPairSync, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';

import { issuer, resource } from './testEnv.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }] };

export function sign(
  user: string,
  audience = [resource + '/tableau-mcp', 'tableau'],
): Promise<string> {
  return new SignJWT({
    client_id: 'test-client',
    scp: ['tableau:mcp:content:read', 'tableau:content:read', 'tableau:mcp_site_settings:read'],
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test', typ: 'at+jwt' })
    .setIssuer(issuer)
    .setSubject(user)
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

// Only the MCP client needs a real network connection.
const http = globalThis.fetch;
let mcpEndpoint: string | undefined;

export function setMcpEndpoint(url: URL | undefined): void {
  mcpEndpoint = url?.href;
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === mcpEndpoint) return http(input, { ...init, redirect: 'error' });
  switch (url.href) {
    case issuer + '/.well-known/openid-configuration':
      return Response.json({ issuer, jwks_uri: issuer + '/keys' });
    case issuer + '/keys':
      return Response.json(jwks);
    default:
      throw new Error('Unexpected fetch to ' + url.host);
  }
};
