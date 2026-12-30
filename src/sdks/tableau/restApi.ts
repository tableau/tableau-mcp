import { SignInRedirectedError } from '../../errors/mcpToolError.js';
import { isAxiosError } from '../../utils/axios.js';
import { formatZodError } from '../../utils/formatZodError.js';
import { getSiteLuidFromAccessToken } from '../../utils/getSiteLuidFromAccessToken.js';
import {
  AxiosInterceptor,
  ErrorInterceptor,
  getRequestInterceptorConfig,
  getResponseInterceptorConfig,
  RequestInterceptor,
  ResponseInterceptor,
} from '../interceptors.js';
import { assertSafeRequestUrl } from '../routeSafety/core.js';
import { AuthConfig } from './authConfig.js';
import {
  AuthenticatedAuthenticationMethods,
  AuthenticationMethods,
} from './methods/authenticationMethods.js';
import CabuMethods from './methods/cabuMethods.js';
import ContentExplorationMethods from './methods/contentExplorationMethods.js';
import DatasourcesMethods from './methods/datasourcesMethods.js';
import FlowDocumentMethods from './methods/flowDocumentMethods.js';
import FlowsMethods from './methods/flowsMethods.js';
import JobsMethods from './methods/jobsMethods.js';
import KnowledgeMethods from './methods/knowledgeMethods.js';
import McpSettingsMethods from './methods/mcpSettingsMethods.js';
import MetadataMethods from './methods/metadataMethods.js';
import PackagesMethods from './methods/packagesMethods.js';
import PersonalSpaceMethods from './methods/personalSpaceMethods.js';
import ProjectsMethods from './methods/projectsMethods.js';
import PublishingMethods from './methods/publishingMethods.js';
import PulseMethods from './methods/pulseMethods.js';
import { AuthenticatedServerMethods, ServerMethods } from './methods/serverMethods.js';
import TasksMethods from './methods/tasksMethods.js';
import UsersMethods from './methods/usersMethods.js';
import ViewsMethods from './methods/viewsMethods.js';
import VizqlDataServiceMethods from './methods/vizqlDataServiceMethods.js';
import WorkbooksMethods from './methods/workbooksMethods.js';
import { sanitizeTableauError } from './sanitizeError.js';
import { BearerToken, bearerTokenSchema } from './types/bearerToken.js';
import { Credentials } from './types/credentials.js';

export type RestApiCredentials =
  ({ type: 'X-Tableau-Auth' } & Credentials) | { type: 'Bearer'; token: string };

// Origin of a 3xx Location (resolved against base), or undefined for any other error.
function getRedirectTarget(error: unknown, base: string): string | undefined {
  if (!isAxiosError(error) || !error.response) return undefined;
  const { status, headers } = error.response;
  if (status < 300 || status >= 400) return undefined;
  const location: unknown = headers?.location;
  if (typeof location !== 'string' || location === '') return 'an unspecified location';
  try {
    return new URL(location, base).origin;
  } catch {
    return 'an invalid location';
  }
}

/**
 * Interface for the Tableau REST APIs
 *
 * @export
 * @class RestApi
 */
export class RestApi {
  private static _host: string;
  private static _version = '3.24';

  private _creds?: RestApiCredentials;
  private _maxRequestTimeoutMs: number;
  private _signal?: AbortSignal;
  private _requestInterceptor?: [RequestInterceptor, ErrorInterceptor?];
  private _responseInterceptor?: [ResponseInterceptor, ErrorInterceptor?];
  // Set only for a call that targets a server other than the default; otherwise the statics apply.
  private _host?: string;
  private _version?: string;

  constructor(
    options: { maxRequestTimeoutMs: number } & Partial<{
      signal: AbortSignal;
      requestInterceptor: [RequestInterceptor, ErrorInterceptor?];
      responseInterceptor: [ResponseInterceptor, ErrorInterceptor?];
      host: string;
      version: string;
    }>,
  ) {
    this._maxRequestTimeoutMs = options.maxRequestTimeoutMs;
    this._signal = options.signal;
    this._requestInterceptor = options.requestInterceptor;
    this._responseInterceptor = options.responseInterceptor;
    this._host = options.host;
    this._version = options.version;
  }

  public static get isHostSet(): boolean {
    return !!RestApi._host;
  }

  public static set host(host: string) {
    RestApi._host = host;
  }

  public static get host(): string {
    if (!RestApi._host) {
      throw new Error('Rest API host not set');
    }

    return RestApi._host;
  }

  public static get version(): string {
    return RestApi._version;
  }

  public static set version(version: string) {
    RestApi._version = version;
  }

  get host(): string {
    return this._host ?? RestApi.host;
  }

  get version(): string {
    return this._version ?? RestApi._version;
  }

  private get baseUrl(): string {
    return `${this.host}/api/${this.version}`;
  }

  private get baseUrlWithoutVersion(): string {
    return `${this.host}/api/-`;
  }

  private get creds(): RestApiCredentials {
    if (!this._creds) {
      throw new Error('No credentials found. Authenticate by calling signIn() first.');
    }

    return this._creds;
  }

  get siteId(): string {
    if (this.creds.type === 'X-Tableau-Auth') {
      return this.creds.site.id;
    }

    return getBearerTokenPayload(this.creds.token)['https://tableau.com/siteId'];
  }

  get userId(): string {
    if (this.creds.type === 'X-Tableau-Auth') {
      return this.creds.user.id;
    }

    return getBearerTokenPayload(this.creds.token)['https://tableau.com/userId'] ?? '';
  }

  private get authenticationMethods(): AuthenticationMethods {
    const authenticationMethods = new AuthenticationMethods(this.baseUrl, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, authenticationMethods.interceptors);
    return authenticationMethods;
  }

  private get authenticatedAuthenticationMethods(): AuthenticatedAuthenticationMethods {
    const authenticatedAuthenticationMethods = new AuthenticatedAuthenticationMethods(
      this.baseUrl,
      this.creds,
      {
        timeout: this._maxRequestTimeoutMs,
        signal: this._signal,
      },
    );
    this._addInterceptors(this.baseUrl, authenticatedAuthenticationMethods.interceptors);
    return authenticatedAuthenticationMethods;
  }

  get authenticatedServerMethods(): AuthenticatedServerMethods {
    const authenticatedServerMethods = new AuthenticatedServerMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, authenticatedServerMethods.interceptors);
    return authenticatedServerMethods;
  }

  get cabuMethods(): CabuMethods {
    // CABU lives directly under the CES voltron resource tree, not under the versioned REST API
    // or `contentExplorationMethods`'s unrelated `/api/-/search` content-exploration endpoint
    // (same name, different feature) -- see `.work/specs/W-24280234-cabu-tools.md`.
    const baseUrl = `${this.host}/content-exploration/analytics-assistant/cabu`;
    const cabuMethods = new CabuMethods(baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(baseUrl, cabuMethods.interceptors);
    return cabuMethods;
  }

  get contentExplorationMethods(): ContentExplorationMethods {
    const contentExplorationMethods = new ContentExplorationMethods(
      this.baseUrlWithoutVersion,
      this.creds,
      {
        timeout: this._maxRequestTimeoutMs,
        signal: this._signal,
      },
    );
    this._addInterceptors(this.baseUrlWithoutVersion, contentExplorationMethods.interceptors);
    return contentExplorationMethods;
  }

  get datasourcesMethods(): DatasourcesMethods {
    const datasourcesMethods = new DatasourcesMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, datasourcesMethods.interceptors);
    return datasourcesMethods;
  }

  get flowsMethods(): FlowsMethods {
    const flowsMethods = new FlowsMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, flowsMethods.interceptors);
    return flowsMethods;
  }

  get flowDocumentMethods(): FlowDocumentMethods {
    // Experimental endpoint lives under `/api/exp`, not the versioned `/api/3.x`
    // path used by the other flow methods.
    const baseUrl = `${this.host}/api/exp`;
    const flowDocumentMethods = new FlowDocumentMethods(baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(baseUrl, flowDocumentMethods.interceptors);
    return flowDocumentMethods;
  }

  get packagesMethods(): PackagesMethods {
    // Experimental endpoint lives under `/api/exp`, not the versioned `/api/3.x`
    // path, so it uses its own methods class with the `/api/exp` base URL.
    // TODO: switch to the versioned REST base URL once allowed-origins ships in a numbered version.
    const baseUrl = `${this.host}/api/exp`;
    const packagesMethods = new PackagesMethods(baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(baseUrl, packagesMethods.interceptors);
    return packagesMethods;
  }

  get metadataMethods(): MetadataMethods {
    const baseUrl = `${this.host}/api/metadata`;
    const metadataMethods = new MetadataMethods(baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(baseUrl, metadataMethods.interceptors);
    return metadataMethods;
  }

  get projectsMethods(): ProjectsMethods {
    const projectsMethods = new ProjectsMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, projectsMethods.interceptors);
    return projectsMethods;
  }

  get personalSpaceMethods(): PersonalSpaceMethods {
    const personalSpaceMethods = new PersonalSpaceMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, personalSpaceMethods.interceptors);
    return personalSpaceMethods;
  }

  get publishingMethods(): PublishingMethods {
    const publishingMethods = new PublishingMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, publishingMethods.interceptors);
    return publishingMethods;
  }

  get pulseMethods(): PulseMethods {
    const pulseMethods = new PulseMethods(this.baseUrlWithoutVersion, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrlWithoutVersion, pulseMethods.interceptors);
    return pulseMethods;
  }

  get serverMethods(): ServerMethods {
    const serverMethods = new ServerMethods(this.baseUrl, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, serverMethods.interceptors);
    return serverMethods;
  }

  get mcpSettingsMethods(): McpSettingsMethods {
    const mcpSettingsMethods = new McpSettingsMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, mcpSettingsMethods.interceptors);
    return mcpSettingsMethods;
  }

  get tasksMethods(): TasksMethods {
    const tasksMethods = new TasksMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, tasksMethods.interceptors);
    return tasksMethods;
  }

  get jobsMethods(): JobsMethods {
    const jobsMethods = new JobsMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, jobsMethods.interceptors);
    return jobsMethods;
  }

  get knowledgeMethods(): KnowledgeMethods {
    const baseUrl = `${this.host}/api/v1/knowledge`;
    const knowledgeMethods = new KnowledgeMethods(baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(baseUrl, knowledgeMethods.interceptors);
    return knowledgeMethods;
  }

  get usersMethods(): UsersMethods {
    const usersMethods = new UsersMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, usersMethods.interceptors);
    return usersMethods;
  }

  get vizqlDataServiceMethods(): VizqlDataServiceMethods {
    const baseUrl = `${this.host}/api/v1/vizql-data-service`;
    const vizqlDataServiceMethods = new VizqlDataServiceMethods(baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(baseUrl, vizqlDataServiceMethods.interceptors);

    return vizqlDataServiceMethods;
  }

  get viewsMethods(): ViewsMethods {
    const viewsMethods = new ViewsMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, viewsMethods.interceptors);
    return viewsMethods;
  }

  get workbooksMethods(): WorkbooksMethods {
    const workbooksMethods = new WorkbooksMethods(this.baseUrl, this.creds, {
      timeout: this._maxRequestTimeoutMs,
      signal: this._signal,
    });
    this._addInterceptors(this.baseUrl, workbooksMethods.interceptors);
    return workbooksMethods;
  }

  public static versionIsAtLeast = (version: `${number}.${number}`): boolean => {
    const [currentMajor, currentMinor] = RestApi._version.split('.').map(Number);
    const [major, minor] = version.split('.').map(Number);
    return currentMajor > major || (currentMajor === major && currentMinor >= minor);
  };

  signIn = async (authConfig: AuthConfig): Promise<void> => {
    try {
      this._creds = {
        type: 'X-Tableau-Auth',
        ...(await this.authenticationMethods.signIn(authConfig)),
      };
    } catch (error) {
      const redirectTarget = getRedirectTarget(error, this.host);
      if (redirectTarget !== undefined) {
        throw new SignInRedirectedError(this.host, redirectTarget);
      }
      throw sanitizeTableauError(error);
    }
  };

  signOut = async (): Promise<void> => {
    try {
      await this.authenticatedAuthenticationMethods.signOut();
    } catch (error) {
      throw sanitizeTableauError(error);
    }
    this._creds = undefined;
  };

  setBearerToken = (token: string): void => {
    this._creds = {
      type: 'Bearer',
      token,
    };
  };

  setCredentials = (accessToken: string, userId: string): void => {
    const siteId = getSiteLuidFromAccessToken(accessToken);
    if (!siteId) {
      throw new Error('Could not determine site ID. Access token must have 3 parts.');
    }

    this._creds = {
      type: 'X-Tableau-Auth',
      site: {
        id: siteId,
      },
      user: {
        id: userId,
      },
      token: accessToken,
    };
  };

  private _addInterceptors = (baseUrl: string, interceptors: AxiosInterceptor): void => {
    interceptors.request.use(
      (config) => {
        // Axios runs request interceptors in reverse registration order, so the route guard that
        // `createGuardedZodios` installed would run after this one. Check the URL here first so an
        // unsafe URL is never logged or sent to the client as a notification.
        assertSafeRequestUrl(config.url, config.baseURL);
        this._requestInterceptor?.[0]({
          baseUrl,
          ...getRequestInterceptorConfig(config),
        });
        return config;
      },
      (error) => {
        this._requestInterceptor?.[1]?.(error, baseUrl);
        return Promise.reject(error);
      },
    );

    interceptors.response.use(
      (response) => {
        this._responseInterceptor?.[0]({
          baseUrl,
          ...getResponseInterceptorConfig(response),
        });
        return response;
      },
      (error) => {
        this._responseInterceptor?.[1]?.(error, baseUrl);
        return Promise.reject(error);
      },
    );
  };
}

function getBearerTokenPayload(token: string): BearerToken {
  const [_header, payload, _signature] = token.split('.');
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const bearerToken = bearerTokenSchema.safeParse(decoded);
  if (!bearerToken.success) {
    throw new Error(`Invalid bearer token: ${formatZodError(bearerToken.error)}`);
  }

  return bearerToken.data;
}
