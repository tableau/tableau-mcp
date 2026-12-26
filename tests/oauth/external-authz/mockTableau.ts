import { randomUUID } from 'node:crypto';

import { AxiosAdapter, AxiosError, AxiosResponse } from 'axios';
import type { Mock } from 'vitest';

import { testProductVersion } from '../../../src/testShared.js';
import { axios } from '../../../src/utils/axios.js';

export type MockTableau = {
  users: Map<string, string>;
  projects: Mock<() => Promise<void>>;
  rejectSignIn: boolean;
  lastSessionFor: (user: string) => string;
  clearRequests: () => void;
  signInCredentials: () => { jwt: string; site: { contentUrl: string } };
  requests: () => Array<[string | undefined, unknown]>;
  restore: () => void;
};

export function mockTableau(): MockTableau {
  const originalAdapter = axios.defaults.adapter;
  const users = new Map<string, string>();
  const sessions = new Map<string, string>();
  const lastIssued = new Map<string, string>();
  const projects = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const tableau = vi.fn<AxiosAdapter>(async (config) => {
    const response = (data: unknown, status = 200): AxiosResponse => ({
      data,
      status,
      statusText: '',
      headers: { 'content-type': 'application/json' },
      config,
    });
    const session = String(config.headers.get('X-Tableau-Auth') ?? '');
    const user = sessions.get(session);
    switch (config.url) {
      case '/serverinfo':
        return response({
          serverInfo: { productVersion: testProductVersion, restApiVersion: '3.28' },
        });
      case '/auth/signin': {
        const id = users.get(JSON.parse(config.data).credentials.jwt);
        if (!id || mock.rejectSignIn) {
          throw new AxiosError('Rejected', undefined, config, undefined, response({}, 401));
        }
        const token = randomUUID();
        sessions.set(token, id);
        lastIssued.set(id, token);
        return response({ credentials: { token, site: { id: 'site' }, user: { id } } });
      }
      case '/sessions/current':
        return response({
          session: {
            site: { id: 'site', name: 'tc25' },
            user: { id: user, name: user, siteRole: 'Viewer' },
          },
        });
      case '/sites/site/projects':
        if (!user) throw new Error('Unknown Tableau session');
        await projects();
        if (!sessions.has(session)) throw new Error('Session closed during read');
        return response({
          pagination: { pageNumber: 1, pageSize: 1, totalAvailable: 1 },
          projects: { project: [{ id: 'project', name: 'project-' + user }] },
        });
      case '/auth/signout':
        sessions.delete(session);
        return response(undefined, 204);
      default:
        throw new Error('Unexpected Tableau endpoint: ' + config.url);
    }
  });
  axios.defaults.adapter = tableau;

  const mock: MockTableau = {
    users,
    projects,
    rejectSignIn: false,
    lastSessionFor: (user) => {
      const token = lastIssued.get(user);
      if (!token) throw new Error('No Tableau session issued for ' + user);
      return token;
    },
    clearRequests: () => tableau.mockClear(),
    signInCredentials: () => JSON.parse(tableau.mock.calls[0][0].data).credentials,
    requests: () =>
      tableau.mock.calls.map(([request]) => [request.url, request.headers.get('X-Tableau-Auth')]),
    restore: () => {
      axios.defaults.adapter = originalAdapter;
    },
  };
  return mock;
}
