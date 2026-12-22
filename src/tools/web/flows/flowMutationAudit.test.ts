import { CallToolResult } from '@modelcontextprotocol/server';

import { AUDIT_LOGGER, log } from '../../../logging/logger.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { FlowMutationAuditRecord, flowMutationAuditRecordSchema } from '../_lib/auditRecord.js';
import { readConfirmationTokenId } from '../_lib/confirmationTokenCodec.js';
import { exportedForTesting as signedTokenTesting } from '../_lib/signedTokenEvidence.js';
import { mutationTokenConfigFromEnv } from '../_lib/signedTokenEvidence.mock.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getCancelFlowRunTool } from './cancelFlowRun/cancelFlowRun.js';
import { mockRunFlowJob } from './runFlow/mockRunFlowJob.js';
import { getRunFlowTool } from './runFlow/runFlow.js';
import { getRunFlowTaskTool } from './runFlowTask/runFlowTask.js';

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  getFlowRuns: vi.fn(),
  getFlowRunTask: vi.fn(),
}));

vi.mock('../../../logging/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../logging/logger.js')>()),
  log: vi.fn(),
}));

vi.mock('../../../config.js', () => ({
  getConfig: () => ({
    ...mutationTokenConfigFromEnv(),
    flowWriteToolsEnabled: true,
    server: 'https://test.tableau.com',
  }),
}));

vi.mock('../resourceAccessChecker.js', () => ({
  resourceAccessChecker: { isFlowAllowed: async () => ({ allowed: true }) },
}));

vi.mock('../../../restApiInstance.js', () => ({
  useRestApi: async ({ callback }: { callback: (restApi: object) => unknown }) =>
    callback({
      siteId: 'test-site-id',
      flowsMethods: {
        runFlowNow: mocks.mutate,
        cancelFlowRun: mocks.mutate,
        getFlowRuns: mocks.getFlowRuns,
      },
      tasksMethods: { runFlowTask: mocks.mutate, getFlowRunTask: mocks.getFlowRunTask },
    }),
}));

const TARGET_ID = 'd00700fe-28a0-4ece-a7af-5543ddf38a82';
const SHARED_SECRET = 'synthetic-shared-test-secret-32-characters';
const ROTATED_SECRET = 'synthetic-rotated-test-secret-32-characters';
const PARAMETER_VALUE = 'sensitive-override-test-value';

type ConfirmationArgs = { confirm?: boolean; confirmationToken?: string };

const tools = [
  { name: 'run-flow', action: 'run', kind: 'flow' },
  { name: 'run-flow-task', action: 'run', kind: 'flow-task' },
  { name: 'cancel-flow-run', action: 'cancel', kind: 'flow-run' },
] as const;

async function callTool(
  name: (typeof tools)[number]['name'],
  args: ConfirmationArgs = {},
  extra = getMockRequestHandlerExtra(),
): Promise<CallToolResult> {
  switch (name) {
    case 'run-flow': {
      const callback = await Provider.from(getRunFlowTool(extra.server).callback);
      return callback(
        {
          flowId: TARGET_ID,
          parameterOverrides: [{ parameterId: 'test-param', overrideValue: PARAMETER_VALUE }],
          ...args,
        },
        extra,
      );
    }
    case 'run-flow-task': {
      const callback = await Provider.from(getRunFlowTaskTool(extra.server).callback);
      return callback({ taskId: TARGET_ID, ...args }, extra);
    }
    case 'cancel-flow-run': {
      const callback = await Provider.from(getCancelFlowRunTool(extra.server).callback);
      return callback({ flowRunId: TARGET_ID, ...args }, extra);
    }
  }
}

function getPreviewToken(result: CallToolResult): string {
  expect(result.isError).toBe(false);
  invariant(result.content[0].type === 'text');
  const token = (JSON.parse(result.content[0].text) as string).match(
    /confirmationToken: "([^"]+)"/,
  )?.[1];
  invariant(token, 'Expected a signed confirmation token');
  return token;
}

function getAuditRecords(): FlowMutationAuditRecord[] {
  return vi
    .mocked(log)
    .mock.calls.map(([entry]) => entry)
    .filter(({ logger, message }) => logger === AUDIT_LOGGER && message === 'mutation-audit')
    .map(({ data }) => flowMutationAuditRecordSchema.parse(data));
}

describe('flow mutation audit records', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('MUTATION_TOKEN_SECRET', SHARED_SECRET);
    vi.stubEnv('MUTATION_TOKEN_SECRET_PREVIOUS', '');
    signedTokenTesting.reset();
    vi.spyOn(RestApi, 'versionIsAtLeast').mockReturnValue(true);
    mocks.mutate.mockResolvedValue(mockRunFlowJob);
    mocks.getFlowRuns.mockResolvedValue([]);
    mocks.getFlowRunTask.mockResolvedValue({ id: TARGET_ID, flow: { id: TARGET_ID } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    signedTokenTesting.reset();
  });

  it.each(tools)(
    '$name preserves success when the completed audit record fails',
    async ({ name }) => {
      const token = getPreviewToken(await callTool(name));
      const logSpy = vi.mocked(log).mockImplementation(({ message, data }) => {
        if (
          message === 'mutation-audit' &&
          (data as FlowMutationAuditRecord).result === 'completed'
        ) {
          throw new Error(PARAMETER_VALUE);
        }
      });

      try {
        expect((await callTool(name, { confirm: true, confirmationToken: token })).isError).toBe(
          false,
        );
        expect(mocks.mutate).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith({
          message: 'mutation-audit-emit-failed',
          level: 'error',
          logger: 'tool',
          data: { tool: name, result: 'completed' },
        });
      } finally {
        logSpy.mockReset();
      }
    },
  );

  it('preserves success when the audit schema rejects an invalid job ID', async () => {
    const token = getPreviewToken(await callTool('run-flow'));
    mocks.mutate.mockResolvedValueOnce({ ...mockRunFlowJob, id: 42 });

    expect((await callTool('run-flow', { confirm: true, confirmationToken: token })).isError).toBe(
      false,
    );
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    expect(getAuditRecords().map(({ result }) => result)).toEqual(['allowed']);
    expect(log).toHaveBeenCalledWith({
      message: 'mutation-audit-emit-failed',
      level: 'error',
      logger: 'tool',
      data: { tool: 'run-flow', result: 'completed' },
    });
  });

  it('preserves the original tool error when the failed audit record cannot be emitted', async () => {
    const token = getPreviewToken(await callTool('run-flow'));
    mocks.mutate.mockRejectedValueOnce(new Error('Tableau rejected the flow run'));
    const logSpy = vi.mocked(log).mockImplementation(({ message, data }) => {
      if (message === 'mutation-audit' && (data as FlowMutationAuditRecord).result === 'failed') {
        throw new Error('Audit sink unavailable');
      }
    });

    try {
      const result = await callTool('run-flow', { confirm: true, confirmationToken: token });
      expect(result.isError).toBe(true);
      const [content] = result.content;
      invariant(content.type === 'text');
      expect(content.text).toContain('Tableau rejected the flow run');
      expect(mocks.mutate).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith({
        message: 'mutation-audit-emit-failed',
        level: 'error',
        logger: 'tool',
        data: { tool: 'run-flow', result: 'failed' },
      });
    } finally {
      logSpy.mockReset();
    }
  });

  it.each(tools)(
    '$name records each phase and terminal outcome once',
    async ({ name, action, kind }) => {
      const token = getPreviewToken(await callTool(name));
      // Clear process-local state to model a second replica.
      signedTokenTesting.reset();
      expect((await callTool(name, { confirm: true, confirmationToken: token })).isError).toBe(
        false,
      );
      expect((await callTool(name, { confirm: true, confirmationToken: token })).isError).toBe(
        true,
      );

      const failureToken = getPreviewToken(await callTool(name));
      mocks.mutate.mockRejectedValueOnce(
        new Error(`Upstream echoed ${PARAMETER_VALUE} ${SHARED_SECRET} ${failureToken}`),
      );
      expect(
        (await callTool(name, { confirm: true, confirmationToken: failureToken })).isError,
      ).toBe(true);

      const records = getAuditRecords();
      expect(records.map(({ phase, result }) => [phase, result])).toEqual([
        ['preview', 'allowed'],
        ['confirm', 'completed'],
        ['confirm', 'denied'],
        ['preview', 'allowed'],
        ['confirm', 'failed'],
      ]);
      expect(mocks.mutate).toHaveBeenCalledTimes(2);
      const [preview, completed, denied, failurePreview, failed] = records;
      for (const record of records) {
        expect(record).toMatchObject({
          tool: name,
          action,
          target: { id: TARGET_ID, kind },
          actor: { siteLuid: expect.any(String), userLuid: expect.any(String) },
          confirmationEvidence: {
            kind: 'signed-token',
            tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        });
      }
      expect(completed.confirmationEvidence.tokenHash).toBe(preview.confirmationEvidence.tokenHash);
      expect(denied.confirmationEvidence.tokenHash).toBe(preview.confirmationEvidence.tokenHash);
      expect(denied.denyReason).toBe('replayed');
      expect(failed.confirmationEvidence.tokenHash).toBe(
        failurePreview.confirmationEvidence.tokenHash,
      );
      expect(failed.confirmationEvidence.tokenHash).not.toBe(
        preview.confirmationEvidence.tokenHash,
      );
      expect(failed.failureDetail).toMatch(/^(flow-write|cancel-flow-run)-failed$/);
      expect(failed.mutationSubmitted).toBe(true);
      expect(completed).not.toHaveProperty('mutationSubmitted');
      if (name === 'cancel-flow-run') {
        expect(completed.flowRunId).toBe(TARGET_ID);
        expect(completed).not.toHaveProperty('jobId');
      } else {
        expect(completed.jobId).toBe(mockRunFlowJob.id);
        expect(completed.flowRunId).toBe(mockRunFlowJob.runFlowJobType?.flowRunId);
      }
      const serialized = JSON.stringify(records);
      for (const value of [
        token,
        readConfirmationTokenId(token),
        failureToken,
        SHARED_SECRET,
        PARAMETER_VALUE,
      ]) {
        expect(serialized).not.toContain(value);
      }
    },
  );

  it.each(tools)('$name audits a denied confirm without a token ID', async ({ name }) => {
    expect((await callTool(name, { confirm: true })).isError).toBe(true);
    expect(getAuditRecords()).toMatchObject([
      {
        phase: 'confirm',
        result: 'denied',
        denyReason: 'malformed',
        confirmationEvidence: { tokenHash: null },
      },
    ]);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('records an evidence denial when a preview cannot bind to the user', async () => {
    const extra = getMockRequestHandlerExtra({ getUserLuid: () => '' });
    expect((await callTool('run-flow', {}, extra)).isError).toBe(true);
    expect(getAuditRecords()).toMatchObject([
      {
        phase: 'preview',
        result: 'denied',
        denyReason: 'missing-identity',
        confirmationEvidence: { tokenHash: null },
      },
    ]);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('correlates a rejected confirm after the live flow state changes', async () => {
    const token = getPreviewToken(await callTool('run-flow'));
    mocks.getFlowRuns.mockResolvedValue([{ id: 'new-flow-run' }]);
    expect((await callTool('run-flow', { confirm: true, confirmationToken: token })).isError).toBe(
      true,
    );
    const [preview, denied] = getAuditRecords();
    expect(denied).toMatchObject({
      result: 'denied',
      denyReason: 'state-changed',
      confirmationEvidence: preview.confirmationEvidence,
    });
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('correlates a rejected confirm after its token expires', async () => {
    const token = getPreviewToken(await callTool('cancel-flow-run'));
    const expiresAt = Number(token.split('.')[1]);
    vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
    expect(
      (await callTool('cancel-flow-run', { confirm: true, confirmationToken: token })).isError,
    ).toBe(true);
    const [preview, denied] = getAuditRecords();
    expect(denied).toMatchObject({
      result: 'denied',
      denyReason: 'expired',
      confirmationEvidence: preview.confirmationEvidence,
    });
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('correlates successful and expired confirms with a preview from before secret rotation', async () => {
    const token = getPreviewToken(await callTool('run-flow'));
    vi.stubEnv('MUTATION_TOKEN_SECRET', ROTATED_SECRET);
    vi.stubEnv('MUTATION_TOKEN_SECRET_PREVIOUS', SHARED_SECRET);
    signedTokenTesting.reset();

    const args = { confirm: true, confirmationToken: token };
    expect((await callTool('run-flow', args)).isError).toBe(false);
    vi.spyOn(Date, 'now').mockReturnValue(Number(token.split('.')[1]));
    expect((await callTool('run-flow', args)).isError).toBe(true);

    const [preview, completed, denied] = getAuditRecords();
    expect(preview.confirmationEvidence).not.toHaveProperty('tokenHashPrevious');
    expect(completed.confirmationEvidence.tokenHash).not.toBe(
      preview.confirmationEvidence.tokenHash,
    );
    expect(completed.confirmationEvidence.tokenHashPrevious).toBe(
      preview.confirmationEvidence.tokenHash,
    );
    expect(denied).toMatchObject({
      result: 'denied',
      denyReason: 'expired',
      confirmationEvidence: completed.confirmationEvidence,
    });
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 403, failureDetail: 'flow-write-forbidden', possiblyApplied: false },
    { status: 408, failureDetail: 'flow-write-failed', possiblyApplied: true },
  ])(
    'records whether a confirmed run may have been applied after HTTP $status',
    async ({ status, failureDetail, possiblyApplied }) => {
      const token = getPreviewToken(await callTool('run-flow'));
      mocks.mutate.mockRejectedValueOnce(
        Object.assign(new Error(PARAMETER_VALUE), { isAxiosError: true, response: { status } }),
      );
      expect(
        (await callTool('run-flow', { confirm: true, confirmationToken: token })).isError,
      ).toBe(true);
      const failed = getAuditRecords()[1];
      expect(failed).toMatchObject({ phase: 'confirm', result: 'failed', failureDetail });
      if (possiblyApplied) {
        expect(failed.mutationSubmitted).toBe(true);
      } else {
        expect(failed).not.toHaveProperty('mutationSubmitted');
      }
    },
  );

  it('records an unsupported REST version as a preview failure', async () => {
    vi.mocked(RestApi.versionIsAtLeast).mockReturnValue(false);
    expect((await callTool('run-flow')).isError).toBe(true);
    expect(getAuditRecords()).toMatchObject([
      {
        phase: 'preview',
        result: 'failed',
        failureDetail: 'flow-run-version-unsupported',
        confirmationEvidence: { tokenHash: null },
      },
    ]);
    expect(mocks.getFlowRuns).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it.each([
    {
      kind: 'network error',
      error: new Error(PARAMETER_VALUE),
      failureDetail: 'flow-write-failed',
    },
    {
      kind: 'HTTP 408',
      error: Object.assign(new Error(PARAMETER_VALUE), {
        isAxiosError: true,
        response: { status: 408 },
      }),
      failureDetail: 'flow-write-failed',
    },
    {
      kind: 'HTTP 404',
      error: Object.assign(new Error(PARAMETER_VALUE), {
        isAxiosError: true,
        response: { status: 404 },
      }),
      failureDetail: 'flow-write-not-found',
    },
  ])(
    'records an upstream preview failure before token creation ($kind)',
    async ({ error, failureDetail }) => {
      mocks.getFlowRuns.mockRejectedValueOnce(error);
      expect((await callTool('run-flow')).isError).toBe(true);
      const records = getAuditRecords();
      expect(records).toMatchObject([
        {
          phase: 'preview',
          result: 'failed',
          failureDetail,
          confirmationEvidence: { tokenHash: null },
        },
      ]);
      expect(records[0]).not.toHaveProperty('mutationSubmitted');
      expect(JSON.stringify(records)).not.toContain(PARAMETER_VALUE);
      expect(mocks.mutate).not.toHaveBeenCalled();
    },
  );
});
