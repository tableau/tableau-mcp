import { z } from 'zod';

import { AUDIT_LOGGER, log } from '../../../logging/logger.js';

/**
 * Authoritative audit record for a mutation attempt (allowed or denied) on any in-scope TMCP
 * mutation tool. Emitted by the shared mutation guard exactly once per attempt to a durable log
 * sink — not just the tool-response text the model reads back — so the record survives regardless
 * of what the model does with the response.
 *
 * `schemaVersion` is a literal so downstream consumers can branch on the shape if it ever changes.
 * Bumped to 2 when the `result` enum was widened from `allowed|denied` to
 * `allowed|denied|completed|failed` (terminal-outcome records): a consumer pinned to the v1 strict
 * enum would zod-fail on a `completed`/`failed` record, so the version bump signals that parsers
 * must be updated rather than silently dropping the outcome data.
 *
 * SECURITY: `confirmationEvidence.detail` is a non-sensitive description of the evidence (e.g. the
 * tag label, or that a registry nonce matched) — it MUST NEVER carry the raw confirmation token, which
 * would let a reader of the audit log forge a confirmation.
 *
 * DURABILITY CONTRACT (AC-5): these records are emitted as structured JSON on the dedicated `audit`
 * logger (see AUDIT_LOGGER), which bypasses the LOG_LEVEL severity filter so they can't be suppressed
 * by raising LOG_LEVEL. DURABILITY is the DEPLOYMENT's responsibility: the server writes the records
 * to its log stream (stderr/stdout/file); operators MUST ship that audit stream to their
 * durable/immutable log store for retention. There is no built-in durable sink in this server.
 */
export const auditRecordSchema = z.object({
  schemaVersion: z.literal(2),
  timestamp: z.string().datetime(),
  actor: z.object({
    username: z.string().optional(),
    userLuid: z.string().optional(),
    siteLuid: z.string(),
    siteName: z.string(),
  }),
  // The WebToolName of the tool that attempted the mutation.
  tool: z.string(),
  action: z.enum(['delete', 'update']),
  phase: z.enum(['preview', 'confirm']),
  target: z.object({
    id: z.string(),
    name: z.string().optional(),
    project: z.string().optional(),
    owner: z.string().optional(),
    // 'user' is reserved/forward-looking — no user-mutation tool emits it yet. Retained so this
    // audit schema stays stable (and version 1 valid) when one is added; dropping it would be a
    // breaking change for audit-log consumers parsing this enum.
    kind: z.enum(['datasource', 'workbook', 'extract-refresh-task', 'user']),
  }),
  confirmationEvidence: z.object({
    // 'signed-token': an HMAC-signed, short-lived confirmation / app-approval token (W-25002517) —
    // verifiable on any replica, NOT strictly single-use across replicas. 'registry-nonce' (the former
    // per-process single-use nonce) is no longer emitted but stays valid so consumers parsing older
    // records keep working; removing it would be a breaking change for audit-log consumers.
    kind: z.enum(['tag', 'signed-token', 'registry-nonce', 'none']),
    // Non-sensitive description only — NEVER the raw nonce.
    detail: z.string().optional(),
  }),
  // Lifecycle of a mutation attempt — a preview emits exactly ONE record, and so does a confirm:
  //   - 'denied'    — authorization/evidence gate rejected the attempt; nothing mutated. The SOLE
  //                   record for a denied attempt (preview or confirm).
  //   - 'allowed'   — a PREVIEW passed the gate; terminal for a preview (nothing mutates). A confirm
  //                   NEVER emits 'allowed' — its authorization is folded into the terminal
  //                   'completed'/'failed' record below so a confirm logs exactly once.
  //   - 'completed' — the confirmed mutation's REST call succeeded. The SOLE record for a successful
  //                   confirm.
  //   - 'failed'    — the confirmed mutation was authorized but its REST call failed; the target is
  //                   unchanged. The SOLE record for a failed confirm. Distinguishing this from
  //                   'completed' is what an incident responder needs.
  result: z.enum(['allowed', 'denied', 'completed', 'failed']),
  denyReason: z.string().optional(),
  // Non-sensitive summary of why a 'failed' outcome failed (e.g. the Tableau status/code). Never set
  // for other results.
  failureDetail: z.string().optional(),
});

export type AuditRecord = z.infer<typeof auditRecordSchema>;

/**
 * Authoritative audit record for flow mutation attempts (`run-flow`, `run-flow-task`,
 * `cancel-flow-run`). Emitted by `auditFlowMutation` exactly once per attempt to the dedicated
 * `audit` logger.
 *
 * `schemaVersion` is bumped to 3 so downstream consumers routing by version can distinguish flow
 * mutation records from v2 admin records. Flow records use strict field shapes and omit raw tokens,
 * token IDs, parameters, and upstream error messages.
 */
export const flowMutationAuditRecordSchema = z.strictObject({
  ...auditRecordSchema.pick({ timestamp: true, actor: true, phase: true, result: true }).shape,
  schemaVersion: z.literal(3),
  tool: z.enum(['run-flow', 'run-flow-task', 'cancel-flow-run']),
  action: z.enum(['run', 'cancel']),
  target: z.strictObject({
    id: z.string(),
    kind: z.enum(['flow', 'flow-task', 'flow-run']),
  }),
  confirmationEvidence: z.strictObject({
    kind: z.literal('signed-token'),
    // No token ID is available when the attempt had no well-formed token.
    tokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  denyReason: z.string().optional(),
  failureDetail: z.string().optional(),
  // The REST call was sent, so a failure here does not prove Tableau rejected it.
  mutationSubmitted: z.literal(true).optional(),
  jobId: z.string().optional(),
  flowRunId: z.string().optional(),
});

export type FlowMutationAuditRecord = z.infer<typeof flowMutationAuditRecordSchema>;

/** Validates and writes a record to the audit logger, which bypasses LOG_LEVEL filtering. */
export function emitAuditRecord(
  record:
    Omit<AuditRecord, 'schemaVersion' | 'timestamp'> | Omit<FlowMutationAuditRecord, 'timestamp'>,
): void {
  const timestamp = new Date().toISOString();
  const fullRecord =
    'schemaVersion' in record
      ? flowMutationAuditRecordSchema.parse({ ...record, timestamp })
      : auditRecordSchema.parse({ ...record, schemaVersion: 2, timestamp });
  log({ message: 'mutation-audit', level: 'notice', logger: AUDIT_LOGGER, data: fullRecord });
}
