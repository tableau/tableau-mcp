import { RequestInterceptorConfig, ResponseInterceptorConfig } from '../sdks/interceptors.js';
import { WebMcpServer } from '../server.web.js';
import { setNotificationLevel } from './notification.js';
import { maskRequest, maskResponse } from './secretMask.js';

describe('secretMask', () => {
  beforeEach(() => {
    setNotificationLevel(new WebMcpServer().mcpServer, 'debug', { silent: true });
  });

  it('should mask secrets in requests', () => {
    const maskedRequest = maskRequest({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {
        'X-Tableau-Auth': "Secret, secret, I've got a secret",
      },
      data: {
        credentials: {
          username: 'sponge',
          password: 'bob',
        },
      },
    });

    expect(maskedRequest).toEqual({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: { 'X-Tableau-Auth': '<redacted>' },
      data: { credentials: '<redacted>' },
    });
  });

  it('masks the business preferences on a Tableau Agent utterance', () => {
    const maskedRequest = maskRequest({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/content-exploration/analytics-assistant/cabu/conversations/conversation-1/utterances',
      headers: {},
      data: {
        utterance: { content: 'Total sales?', source: 'user' },
        businessPreferences: '# secret-sounding rule',
      },
    });

    expect(maskedRequest.data).toEqual({
      utterance: { content: 'Total sales?', source: 'user' },
      businessPreferences: '<redacted>',
    });
  });

  it('should mask secrets in datasource connections', () => {
    const maskedRequest = maskRequest({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {},
      data: {
        datasource: {
          connections: [
            {
              connectionLuid: 'ds1-connection-luid1',
              connectionUsername: 'username1',
              connectionPassword: 'password1',
            },
            {
              connectionLuid: 'ds1-connection-luid2',
              connectionUsername: 'username2',
              connectionPassword: 'password2',
            },
          ],
        },
      },
    });

    expect(maskedRequest).toEqual({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {},
      data: {
        datasource: {
          connections: [
            {
              connectionLuid: 'ds1-connection-luid1',
              connectionUsername: '<redacted>',
              connectionPassword: '<redacted>',
            },
            {
              connectionLuid: 'ds1-connection-luid2',
              connectionUsername: '<redacted>',
              connectionPassword: '<redacted>',
            },
          ],
        },
      },
    });
  });

  it('should mask secrets in responses', () => {
    const maskedResponse = maskResponse({
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/users',
      headers: { 'Some-Header': 'hamburgers' },
      data: {
        credentials: 'Hello, world!',
        data: 'Hello, world!',
      },
    });

    expect(maskedResponse).toEqual({
      status: 200,
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      params: {},
      headers: { 'Some-Header': 'hamburgers' },
      data: {
        credentials: '<redacted>',
        data: 'Hello, world!',
      },
    });
  });

  it('does not clone binary response data for debug notifications', () => {
    const data = Buffer.from('sensitive view data');

    const maskedResponse = maskResponse({
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/views/view-1/allData',
      headers: { 'content-type': 'multipart/form-data; boundary=example' },
      data,
    });

    expect(maskedResponse).toEqual({
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/views/view-1/allData',
      headers: { 'content-type': 'multipart/form-data; boundary=example' },
      data: { redacted: true, reason: 'binary-payload', byteLength: data.byteLength },
    });
  });

  it('should not include headers and data in the request if the log level is not debug', () => {
    setNotificationLevel(new WebMcpServer().mcpServer, 'info', { silent: true });

    const maskedRequest = maskRequest({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: { 'X-Tableau-Auth': "Secret, secret, I've got a secret" },
      data: {
        credentials: {
          username: 'sponge',
          password: 'bob',
        },
      },
    });

    expect(maskedRequest).toEqual({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
    });
  });

  it('should not include headers and data in the response if the log level is not debug', () => {
    setNotificationLevel(new WebMcpServer().mcpServer, 'info', { silent: true });

    const maskedResponse = maskResponse({
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/users',
      headers: { 'Some-Header': 'hamburgers' },
      data: {
        credentials: 'Hello, world!',
        data: 'Hello, world!',
      },
    });

    expect(maskedResponse).toEqual({
      status: 200,
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      params: {},
    });
  });

  it('does not include binary response metadata if the log level is not debug', () => {
    setNotificationLevel(new WebMcpServer().mcpServer, 'info', { silent: true });

    const maskedResponse = maskResponse({
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/views/view-1/allData',
      headers: { 'content-type': 'multipart/form-data; boundary=example' },
      data: Buffer.from('sensitive view data'),
    });

    expect(maskedResponse).toEqual({
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/views/view-1/allData',
    });
  });

  it('should not mask when request config cannot be cloned', () => {
    const request: RequestInterceptorConfig = {
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {
        'X-Tableau-Auth': "Secret, secret, I've got a secret",
      },
      // Functions can't be cloned by the structured clone algorithm.
      data: () => {},
    };

    const maskedRequest = maskRequest(request);
    expect(maskedRequest).toEqual(request);
  });

  it('should not mask when response config cannot be cloned', () => {
    const response: ResponseInterceptorConfig = {
      status: 200,
      baseUrl: 'https://example.com',
      params: {},
      url: '/api/v1/users',
      headers: { 'Some-Header': 'hamburgers' },
      // Functions can't be cloned by the structured clone algorithm.
      data: () => {},
    };

    const maskedResponse = maskResponse(response);
    expect(maskedResponse).toEqual(response);
  });

  it('should mask user_id in params in requests', () => {
    const maskedRequest = maskRequest({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {},
      params: {
        user_id: 'secret-user-id',
        other_param: 'not-secret',
      },
      data: {},
    });

    expect(maskedRequest).toEqual({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {},
      params: {
        user_id: '<redacted>',
        other_param: 'not-secret',
      },
      data: {},
    });
  });

  it('should not include params in the request if the log level is not debug', () => {
    setNotificationLevel(new WebMcpServer().mcpServer, 'info', { silent: true });

    const maskedRequest = maskRequest({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
      headers: {},
      params: {
        user_id: 'secret-user-id',
        other_param: 'not-secret',
      },
      data: {},
    });

    expect(maskedRequest).toEqual({
      method: 'POST',
      baseUrl: 'https://example.com',
      url: '/api/v1/users',
    });
  });
});
