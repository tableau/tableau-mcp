import { Result } from 'ts-results-es';

import { ConfirmationIdentityMissingError, McpToolError } from '../../../errors/mcpToolError.js';
import { log } from '../../../logging/logger.js';
import { RunFlowJob } from '../../../sdks/tableau/types/job.js';
import { emitAuditRecord, FlowMutationAuditRecord } from '../_lib/auditRecord.js';
import { isDefiniteNotAppliedStatus } from '../_lib/mutationGuard.js';
import {
  getConfirmationTokenAuditHashes,
  SignedTokenEvidence,
} from '../_lib/signedTokenEvidence.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';

const targets = {
  'run-flow': { action: 'run', kind: 'flow' },
  'run-flow-task': { action: 'run', kind: 'flow-task' },
  'cancel-flow-run': { action: 'cancel', kind: 'flow-run' },
} as const satisfies Record<
  FlowMutationAuditRecord['tool'],
  { action: FlowMutationAuditRecord['action']; kind: FlowMutationAuditRecord['target']['kind'] }
>;

type Attempt = {
  tool: FlowMutationAuditRecord['tool'];
  targetId: string;
  extra: TableauWebRequestHandlerExtra;
  confirm?: boolean;
  confirmationToken?: string;
};

type AuditControls = {
  trackConfirmation: (evidence: SignedTokenEvidence) => void;
  markMutationStarted: () => void;
};

type Outcome =
  | { result: 'allowed' }
  | { result: 'denied'; denyReason: NonNullable<FlowMutationAuditRecord['denyReason']> }
  | { result: 'failed'; failureDetail: string; mutationSubmitted?: true }
  | { result: 'completed'; jobId?: string; flowRunId?: string };

export function auditFlowMutation<T extends string | { mcp: unknown; job?: RunFlowJob }>({
  tool,
  targetId,
  extra,
  confirm,
  confirmationToken,
}: Attempt) {
  return (execute: (audit: AuditControls) => Promise<Result<T, McpToolError>>) =>
    async (): Promise<Result<T, McpToolError>> => {
      let evidence: SignedTokenEvidence | undefined;
      let mutationStarted = false;
      const { action, kind } = targets[tool];
      const record = (outcome: Outcome): void => {
        try {
          emitAuditRecord({
            schemaVersion: 3,
            actor: {
              username: extra.tableauAuthInfo?.username,
              userLuid: extra.getUserLuid(),
              siteLuid: extra.getSiteLuid(),
              siteName: extra.getSiteName(),
            },
            tool,
            action,
            phase: confirm ? 'confirm' : 'preview',
            target: { id: targetId, kind },
            confirmationEvidence: {
              kind: 'signed-token',
              ...getConfirmationTokenAuditHashes(
                confirm ? confirmationToken : evidence?.getEstablishedNonce(),
              ),
            },
            ...outcome,
          });
        } catch {
          // Keep the tool outcome even after a write, and omit the record and exception details.
          try {
            log({
              message: 'mutation-audit-emit-failed',
              level: 'error',
              logger: 'tool',
              data: { tool, result: outcome.result },
            });
          } catch {
            // The diagnostic can hit the same unavailable sink.
          }
        }
      };
      const recordError = (error: unknown): void => {
        const denyReason =
          error instanceof ConfirmationIdentityMissingError
            ? 'missing-identity'
            : evidence?.getRejectionReason();
        if (!mutationStarted && denyReason) {
          record({ result: 'denied', denyReason });
          return;
        }

        // Error messages and upstream details can echo requested parameter values.
        const rejected =
          error instanceof McpToolError && isDefiniteNotAppliedStatus(error.statusCode);
        record({
          result: 'failed',
          failureDetail: error instanceof McpToolError ? error.type : 'unexpected-error',
          // A definite 4xx means Tableau rejected the call, so nothing applied.
          ...(mutationStarted && !rejected && { mutationSubmitted: true as const }),
        });
      };

      let result: Result<T, McpToolError>;
      try {
        result = await execute({
          trackConfirmation: (confirmationEvidence) => {
            evidence = confirmationEvidence;
          },
          markMutationStarted: () => {
            mutationStarted = true;
          },
        });
      } catch (error) {
        recordError(error);
        throw error;
      }

      if (result.isErr()) {
        recordError(result.error);
      } else if (!confirm) {
        record({ result: 'allowed' });
      } else {
        const job = typeof result.value === 'string' ? undefined : result.value.job;
        const flowRunId = tool === 'cancel-flow-run' ? targetId : job?.runFlowJobType?.flowRunId;
        record({
          result: 'completed',
          ...(job && { jobId: job.id }),
          ...(flowRunId && { flowRunId }),
        });
      }

      return result;
    };
}
