import { readFileSync } from 'fs';
import { resolve } from 'path';
import { z } from 'zod';

import type { Config } from './config.js';

export const MAX_SERVER_LIST_ENTRIES = 50;

export type ServerListEntry = {
  id: string;
  /** Normalized with {@link normalizeServerUrl}. */
  url: string;
  description?: string;
};

export type ServerList = {
  servers: ReadonlyArray<ServerListEntry>;
};

/**
 * The canonical form of a Tableau server URL: its origin. Lowercases scheme and host, and drops the
 * default port and any trailing slash. Throws if `url` is not a valid URL.
 */
export function normalizeServerUrl(url: string): string {
  return new URL(url).origin;
}

export function tryNormalizeServerUrl(url: string): string | undefined {
  try {
    return normalizeServerUrl(url);
  } catch {
    return undefined;
  }
}

// Messages name the rule, never the value: the file's contents must stay out of logs.
const serverUrlSchema = z.string().superRefine((value, ctx) => {
  if (!/^https?:\/\//i.test(value)) {
    ctx.addIssue({ code: 'custom', message: 'must start with "http://" or "https://"' });
    return;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be a valid URL' });
    return;
  }

  if (url.username || url.password) {
    ctx.addIssue({ code: 'custom', message: 'must not contain a username or password' });
  }
  // `new URL` drops an empty "?" or "#", so check the raw string too.
  if (url.search || value.includes('?')) {
    ctx.addIssue({ code: 'custom', message: 'must not contain a query' });
  }
  if (url.hash || value.includes('#')) {
    ctx.addIssue({ code: 'custom', message: 'must not contain a fragment' });
  }
  if (url.pathname !== '/') {
    ctx.addIssue({ code: 'custom', message: 'must not contain a path' });
  }
});

const serverListEntrySchema = z
  .object({
    id: z.string({ error: 'must be a string' }).regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, {
      error: 'must be 1-64 letters, digits, "_" or "-", starting with a letter or digit',
    }),
    url: serverUrlSchema,
    description: z
      .string({ error: 'must be a string' })
      .min(1, { error: 'must not be empty' })
      .max(200, { error: 'must be at most 200 characters' })
      .optional(),
  })
  .strict();

const serverListFileSchema = z
  .object({
    servers: z
      .array(serverListEntrySchema, { error: 'must be an array' })
      .min(1, { error: 'must contain at least one server' })
      .max(MAX_SERVER_LIST_ENTRIES, {
        error: `must contain at most ${MAX_SERVER_LIST_ENTRIES} servers`,
      }),
  })
  .strict()
  .superRefine(({ servers }, ctx) => {
    const firstIndexById = new Map<string, number>();
    const firstIndexByUrl = new Map<string, number>();

    servers.forEach((entry, index) => {
      const id = entry.id.toLowerCase();
      const firstIdIndex = firstIndexById.get(id);
      if (firstIdIndex === undefined) {
        firstIndexById.set(id, index);
      } else {
        ctx.addIssue({
          code: 'custom',
          path: ['servers', index, 'id'],
          message: `duplicates servers[${firstIdIndex}].id (ids are case-insensitive)`,
        });
      }

      // Entries with an invalid url already have an issue; skip them here.
      const url = tryNormalizeServerUrl(entry.url);
      if (url === undefined) {
        return;
      }
      const firstUrlIndex = firstIndexByUrl.get(url);
      if (firstUrlIndex === undefined) {
        firstIndexByUrl.set(url, index);
      } else {
        ctx.addIssue({
          code: 'custom',
          path: ['servers', index, 'url'],
          message: `duplicates servers[${firstUrlIndex}].url after normalization`,
        });
      }
    });
  });

function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  return path.reduce<string>((acc, key) => {
    if (typeof key === 'number') {
      return `${acc}[${key}]`;
    }
    return acc ? `${acc}.${String(key)}` : String(key);
  }, '');
}

function formatIssue(issue: z.core.$ZodIssue): string {
  const path = formatIssuePath(issue.path) || '(root)';
  if (issue.code === 'unrecognized_keys') {
    return `${path}: unknown key(s) ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}`;
  }
  return `${path}: ${issue.message}`;
}

/**
 * Parses the contents of a server list file. `path` is only used in error messages, which never
 * include the file's contents.
 */
export function parseServerList(contents: string, path: string): ServerList {
  let json: unknown;
  try {
    json = JSON.parse(contents);
  } catch {
    // V8's SyntaxError quotes part of the input, so it is not included.
    throw new Error(`SERVER_LIST_PATH is not valid JSON: ${path}`);
  }

  const result = serverListFileSchema.safeParse(json);
  if (!result.success) {
    const details = result.error.issues.map(formatIssue).join('; ');
    throw new Error(`SERVER_LIST_PATH is invalid: ${path} -- ${details}`);
  }

  return {
    servers: result.data.servers.map(({ id, url, description }) => ({
      id,
      url: normalizeServerUrl(url),
      ...(description === undefined ? {} : { description }),
    })),
  };
}

const serverListCache = new Map<string, ServerList>();

/**
 * Reads and parses the server list file once per resolved path for the life of the process, so the
 * allowlist can't change under in-flight requests and a bad edit can't fail every request. Editing
 * the file requires a restart.
 */
export function loadServerList(path: string): ServerList {
  const resolvedPath = resolve(path);
  const cached = serverListCache.get(resolvedPath);
  if (cached) {
    return cached;
  }

  let contents: string;
  try {
    contents = readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      throw new Error(`SERVER_LIST_PATH points to a file that does not exist: ${path}`);
    }
    throw new Error(`SERVER_LIST_PATH could not be read: ${path} (${code ?? 'unknown error'})`);
  }

  const serverList = parseServerList(contents, path);
  serverListCache.set(resolvedPath, serverList);
  return serverList;
}

export function resetServerListCacheForTests(): void {
  serverListCache.clear();
}

/**
 * Whether the user's external JWT may be sent to `url`. With no server list only `SERVER` is
 * allowed; with one, only its entries. Never throws: an unparseable `url` is not allowed.
 */
export function isAllowedServer(
  config: Pick<Config, 'server' | 'serverList'>,
  url: string,
): boolean {
  const normalizedUrl = tryNormalizeServerUrl(url);
  if (normalizedUrl === undefined) {
    return false;
  }

  if (config.serverList === null) {
    return normalizedUrl === tryNormalizeServerUrl(config.server);
  }

  return config.serverList.servers.some((entry) => entry.url === normalizedUrl);
}
