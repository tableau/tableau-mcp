import { Agent as HttpsAgent } from 'node:https';

import type { Config } from '../config.js';
import type { AxiosRequestConfig } from '../utils/axios.js';

type TableauEndpointConfig = Pick<Config, 'server' | 'tableauPublicUrl' | 'tableauInternalUrl'>;

export type TableauApiRoute = {
  url: string;
  hostHeader?: string;
  tlsServerName?: string;
};

export function getTableauPublicUrl(config: TableauEndpointConfig, fallback = ''): string {
  return config.tableauPublicUrl || config.server || fallback;
}

export function getTableauApiRoute(config: TableauEndpointConfig, fallback = ''): TableauApiRoute {
  const url = config.tableauInternalUrl || config.tableauPublicUrl || config.server || fallback;
  if (!url || !config.tableauInternalUrl) {
    return { url };
  }

  const publicUrl = getTableauPublicUrl(config, fallback);
  if (!publicUrl) {
    return { url };
  }

  const internalEndpoint = new URL(url);
  const publicEndpoint = new URL(publicUrl);

  return {
    url,
    ...(internalEndpoint.host !== publicEndpoint.host ? { hostHeader: publicEndpoint.host } : {}),
    ...(internalEndpoint.hostname.toLowerCase() !== publicEndpoint.hostname.toLowerCase()
      ? { tlsServerName: publicEndpoint.hostname }
      : {}),
  };
}

export function getTableauAxiosRequestConfig(
  route: TableauApiRoute,
): Pick<AxiosRequestConfig, 'headers' | 'httpsAgent'> {
  return {
    ...(route.hostHeader ? { headers: { Host: route.hostHeader } } : {}),
    ...(route.tlsServerName
      ? {
          httpsAgent: new HttpsAgent({
            servername: route.tlsServerName,
            rejectUnauthorized: true,
          }),
        }
      : {}),
  };
}
