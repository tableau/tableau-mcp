import { registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { McpServer, ReadResourceResult } from '@modelcontextprotocol/server';
import { readFile } from 'fs/promises';
import { join } from 'path';

import { readSeaAssetText, runningAsSea } from '../../utils/sea.js';

export function registerAppHtmlResource(
  server: McpServer,
  name: string,
  resourceUri: string,
  htmlPath: string,
  cspDomains?: string[],
  onRead?: (uri: string) => void,
): void {
  registerAppResource(
    // @ts-expect-error -- ext-apps and CommonJS use incompatible SDK ResourceTemplate declarations.
    server,
    name,
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async (): Promise<ReadResourceResult> => {
      const text = runningAsSea()
        ? readSeaAssetText(htmlPath)
        : await readFile(join(__dirname, htmlPath), 'utf-8');
      if (text === null) {
        throw new Error(`SEA app resource '${htmlPath}' is missing or unreadable`);
      }

      onRead?.(resourceUri);
      const csp = cspDomains && {
        connectDomains: cspDomains,
        resourceDomains: cspDomains,
        frameDomains: cspDomains,
      };
      return {
        contents: [
          {
            uri: resourceUri,
            mimeType: RESOURCE_MIME_TYPE,
            text,
            ...(csp ? { _meta: { ui: { csp } } } : {}),
          },
        ],
      };
    },
  );
}
