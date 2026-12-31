/**
 * Common mutation-tool safety layer for the TMCP server (W-23125362).
 *
 * Every in-scope mutation tool (delete-content, update-cloud-extract-refresh-task) routes its
 * mutation through `guardMutation` instead of
 * re-implementing its own admin check, identity resolution, confirmation gate, and audit. The guard:
 *
 *   1. Enforces the admin gate (assertAdmin) uniformly.
 *   2. Resolves the actor identity and the mutation target.
 *   3. For preview→confirm tools, runs the pluggable EvidenceStrategy: `establish` proof in the
 *      preview phase, and on confirm `verify` it against live server state — rejecting precomputed or
 *      forged confirmations exactly as #414's tag gate does.
 *   4. Emits a single authoritative AuditRecord (allowed OR denied) to the durable log sink.
 *
 * A tool that rejects an attempt BEFORE calling the guard (MCP-Apps model-confirm block, bounded-
 * context denial, argument rule) records it with `auditDeniedAttempt`, which writes the same single
 * `denied` record through the same sink (W-25330959).
 *
 * DURABILITY CONTRACT (AC-5, honest note): the authoritative audit records emitted below are
 * structured JSON written to the dedicated `audit` logger, which bypasses the LOG_LEVEL severity
 * filter (see AUDIT_LOGGER) so an operator cannot suppress them by raising LOG_LEVEL. DURABILITY
 * itself is the DEPLOYMENT's responsibility: this server emits the records to its log stream
 * (stderr/stdout/file); operators MUST ship that audit stream to their durable/immutable log store
 * (SIEM, log archive, etc.) for retention. There is no built-in durable sink here.
 *
 * AC-5 — RESIDUAL GAP (code-enforced human approval): the MCP SDK shipped with this server
 * (@modelcontextprotocol/server v2) DOES expose an elicitation primitive
 * (server.elicitInput(...)), but it is not wired in here and host/client support for it is uneven —
 * many clients do not yet implement elicitation, so the server cannot rely on it to block on an
 * interactive human approval at call time. HITL therefore remains a prompt-text contract
 * (centralized in src/prompts/_lib/confirm.ts) reinforced by the server-authoritative evidence gate
 * below — a confirmed mutation is rejected unless a preview genuinely ran. Adopting a true
 * elicitation handshake (or the app-only confirmation tool described in confirm.ts) is tracked as
 * follow-up.
 *
 * Every token-gated mutation tool uses SignedTokenEvidence (via signedConfirmation.ts, or
 * appApproval.ts for the MCP-Apps confirm panels): its HMAC-signed token verifies on any replica
 * sharing MUTATION_TOKEN_SECRET.
 */
import { Ok, Result } from 'ts-results-es';

import {
  AdminOnlyError,
  ConfirmationPreStateForbiddenError,
  McpToolError,
  PreviewNotRunError,
} from '../../../errors/mcpToolError.js';
import { AUDIT_LOGGER, log } from '../../../logging/logger.js';
import { LUID_PATTERN } from '../../../sdks/routeSafety/core.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { assertAdmin } from '../adminGate.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';
import { WebToolName } from '../toolName.js';
import { AuditRecord, auditRecordSchema } from './auditRecord.js';
import { EvidenceContext, EvidenceStrategy } from './evidence.js';
import { renderPreviewNotRunMessage } from './hitlText.js';

/** Identity of the principal attempting the mutation, captured for the audit record. */
export interface MutationActor {
  username?: string;
  userLuid?: string;
  siteLuid: string;
  siteName: string;
}

/** The resolved target of the mutation, captured for the audit record. */
export interface MutationTarget {
  id: string;
  name?: string;
  project?: string;
  owner?: string;
  kind: 'datasource' | 'workbook' | 'extract-refresh-task' | 'user';
  /**
   * Optional server-derived snapshot of the target's mutable state (e.g. a user's current site role,
   * a hash of a task's current schedule). Passed to the evidence strategy so a signed confirmation
   * token is rejected if the target changed between preview and confirm. Not written to the audit.
   */
  state?: string;
}

/** What the guard hands back to the tool on success so it can build its tool-specific response. */
export interface GuardOutcome {
  actor: MutationActor;
  target: MutationTarget;
  /**
   * Records the TERMINAL outcome of a confirmed mutation's REST call. On a confirm the guard emits NO
   * 'allowed' record (that would double-log the attempt); this terminal 'completed'/'failed' record
   * is the SOLE audit entry for the confirm, so the caller MUST invoke it once the REST result is
   * known or the attempt goes unaudited. No-op on the preview phase (nothing mutates, and the preview
   * already logged its single 'allowed' record), so callers can invoke it unconditionally.
   *
   * On a failed confirm, pass `httpStatus` when the REST call's status is known. A DEFINITE client
   * error (4xx other than 408: the request was rejected, nothing was applied) releases the evidence
   * verify consumed, so the caller can retry with the same token on the same replica. A 5xx, 408,
   * timeout, network error or omitted status leaves the token consumed — the outcome is unknown (a
   * run may have been enqueued), so a retry needs a new preview.
   */
  recordOutcome: (outcome: MutationOutcome) => void;
}

/** The terminal result of a confirmed mutation's REST call, reported via recordOutcome. */
export type MutationOutcome =
  | { ok: true }
  | {
      ok: false;
      failureDetail?: string;
      /** HTTP status of the failed REST call, when known (see recordOutcome). */
      httpStatus?: number;
    };

/**
 * True for a status that proves the request was rejected without being applied: any 4xx except
 * 408 Request Timeout (where the server may have started processing).
 */
export function isDefiniteNotAppliedStatus(httpStatus: number | undefined): boolean {
  return httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408;
}

/**
 * Thrown by a `resolveTarget()` that has PROVED the target does not exist on the site (e.g. the
 * delete-content task branch's list-and-find, which has no single-get endpoint). Opt-in: the guard
 * audits it as DENIED with `denyReason: 'target-not-found'` and returns the wrapped `toolError` as a
 * clean Err, so the caller-facing error (type, message, status) is exactly what the tool chose. On
 * the not-admin path it is swallowed like any other resolve failure (placeholder target, 'not-admin').
 * Every other resolveTarget() throw keeps its existing semantics.
 */
export class MutationTargetNotFoundError extends Error {
  constructor(readonly toolError: McpToolError) {
    super(toolError.message);
    this.name = 'MutationTargetNotFoundError';
  }
}

/**
 * Routes a mutation through the common safety layer. Emits exactly one audit record (allowed or
 * denied) and returns Ok(GuardOutcome) only when the mutation is permitted to proceed.
 *
 * @param mode - 'preview-confirm' tools establish/verify evidence; 'confirm-only' tools just require
 *   `confirm: true` (resolved by the caller via `phase`) and skip establish/verify.
 * @param phase - 'preview' for the non-destructive first call, 'confirm' for the destructive call.
 */
export async function guardMutation<TTarget>({
  restApi,
  extra,
  tool,
  action,
  mode,
  phase,
  evidence,
  resolveTarget,
  confirmationToken,
  previewTool,
  binding,
  fallbackTargetKind,
  targetIdHint,
  precondition,
}: {
  restApi: RestApi;
  extra: TableauWebRequestHandlerExtra;
  tool: WebToolName;
  action: 'delete' | 'update';
  mode: 'preview-confirm' | 'confirm-only';
  phase: 'preview' | 'confirm';
  evidence: EvidenceStrategy<TTarget>;
  resolveTarget: () => Promise<MutationTarget>;
  confirmationToken?: string;
  // The model-visible preview tool whose preview establishes the evidence this confirm verifies. Set
  // ONLY by an app-only confirm tool (`tool` !== `previewTool`): the user re-previews by re-running
  // `previewTool` and approving in the rendered panel — they never pass `confirm` to this tool, which
  // is model-invisible and takes no `confirm` arg. When omitted (model-visible preview-confirm tools
  // where preview and confirm are the SAME tool name), the recovery is "re-run `tool` with confirm
  // omitted", which is what the message says.
  previewTool?: WebToolName;
  // Optional fingerprint of the caller-controlled parameters (see EvidenceContext.binding). Bound
  // into the evidence so a confirm applies exactly what was previewed, never a swapped-in payload.
  binding?: string;
  // Optional override for the `target.kind` used in the DENIED audit fallback when `resolveTarget()`
  // itself fails. Required for polymorphic tools like `delete-content` where the caller knows the
  // dispatched resource kind but `targetKindHint(tool)` cannot derive it from the tool name alone.
  fallbackTargetKind?: MutationTarget['kind'];
  // Optional caller-supplied target id (e.g. the `userId` arg, already zod-validated as a LUID by the
  // tool's paramsSchema). Names the target in the user-facing message of a confirm rejected before
  // resolveTarget() runs (malformed token), and is the audit `target.id` of every DENIED record
  // written without a resolved target (malformed token, resolveTarget() failure), so the record still
  // says which target the attempt was aimed at. The guard re-checks it against the LUID pattern
  // before auditing it; when absent or not a LUID the audit falls back to the 'unresolved' placeholder.
  targetIdHint?: string;
  // Optional state check the target must pass for the mutation to proceed (e.g. delete-content's
  // "still stale" re-evaluation, W-24311035). Runs on a PREVIEW before evidence is established (so a
  // rejected preview writes nothing) and on a CONFIRM after evidence verifies, immediately before
  // the caller mutates. An Err emits a DENIED audit whose denyReason is the error's `type`.
  precondition?: (target: MutationTarget) => Promise<Result<void, McpToolError>>;
}): Promise<Result<GuardOutcome, McpToolError>> {
  // (2) Build the actor identity up front so a denied attempt is still attributable in the audit.
  const actor = buildActor(extra);
  const evidenceDescriptor = evidence.describeEvidence();

  // Placeholder target for DENIED records written before (or instead of) a resolved target.
  const unresolvedTarget = buildUnresolvedTarget({ tool, targetIdHint, fallbackTargetKind });

  // (1) Uniform admin gate. On failure emit a DENIED audit before returning so even rejected
  // privilege escalations are recorded — but resolve the target first so the record names it.
  const adminResult = await assertAdmin(restApi, extra);
  if (adminResult.isErr()) {
    // resolveTarget() typically does a read (which may itself 403/404/network-fail). This is the
    // exact attempted-escalation event the audit surface most wants to preserve, so a lookup failure
    // must NOT swallow the DENIED record — fall back to a placeholder target instead.
    let deniedTarget: MutationTarget;
    try {
      deniedTarget = await resolveTarget();
    } catch {
      deniedTarget = unresolvedTarget;
    }
    emitAuditRecord({
      actor,
      tool,
      action,
      phase,
      target: deniedTarget,
      confirmationEvidence: evidenceDescriptor,
      result: 'denied',
      denyReason: 'not-admin',
    });
    return new AdminOnlyError(adminResult.error).toErr();
  }

  // (2b) Confirm phase: reject a missing or malformed confirmation value BEFORE resolveTarget(), so
  // an empty or garbage token costs no Tableau REST call (same short-circuit as the standalone
  // SignedConfirmation.confirm). Shape-only, I/O-free (EvidenceStrategy.precheck); the full MAC /
  // expiry / pre-state check still runs in verify() below, after the target (whose id the MAC binds)
  // is resolved.
  if (
    phase === 'confirm' &&
    mode === 'preview-confirm' &&
    evidence.precheck &&
    !evidence.precheck(confirmationToken)
  ) {
    emitAuditRecord({
      actor,
      tool,
      action,
      phase,
      target: unresolvedTarget,
      confirmationEvidence: evidenceDescriptor,
      result: 'denied',
      denyReason: 'preview-not-run',
    });
    return new PreviewNotRunError(
      renderPreviewNotRunMessage({
        tool,
        previewTool,
        targetKind: unresolvedTarget.kind,
        targetId: targetIdHint ?? 'unresolved',
      }),
    ).toErr();
  }

  // (3) Resolve the target so both the evidence gate and the audit record name exactly what was acted on.
  // Any failure is a DENIED attempt and is audited (fail closed: no evidence is established or
  // verified and nothing is mutated). A refused pre-state read (the token's pre-state is part of the
  // target, e.g. a task's schedule hash) is returned as the scope-naming clean tool error; any other
  // throw (5xx, timeout, network) is rethrown after the audit record.
  let target: MutationTarget;
  try {
    target = await resolveTarget();
  } catch (e) {
    const preStateForbidden = e instanceof ConfirmationPreStateForbiddenError;
    const targetNotFound = e instanceof MutationTargetNotFoundError;
    emitAuditRecord({
      actor,
      tool,
      action,
      phase,
      target: unresolvedTarget,
      confirmationEvidence: evidenceDescriptor,
      result: 'denied',
      // A fixed reason (the error type for typed errors), never the error message, token or params.
      denyReason: targetNotFound
        ? 'target-not-found'
        : e instanceof McpToolError
          ? e.type
          : 'target-unresolved',
    });
    if (preStateForbidden) {
      return e.toErr();
    }
    // Opt-in: a resolveTarget() that proved the target absent hands back the tool's own error, which
    // is returned unchanged as a clean tool error (no other throw is converted).
    if (targetNotFound) {
      return e.toolError.toErr();
    }
    throw e;
  }
  const evidenceCtx: EvidenceContext = {
    restApi,
    siteId: restApi.siteId,
    target,
    tool,
    userLuid: actor.userLuid ?? '',
    confirmationToken,
    binding,
  };

  // (4) Confirm phase of a preview→confirm tool: verify the evidence against live state. A
  // precomputed or forged confirmation fails here, uniformly with #414's tag gate.
  if (phase === 'confirm' && mode === 'preview-confirm') {
    const verified = await evidence.verify(evidenceCtx);
    if (!verified) {
      emitAuditRecord({
        actor,
        tool,
        action,
        phase,
        target,
        confirmationEvidence: evidenceDescriptor,
        result: 'denied',
        denyReason: 'preview-not-run',
      });
      // An app-only confirm tool (previewTool set) recovers by re-running the preview tool and
      // approving in the rendered panel — it is model-invisible and takes no `confirm` arg, so the
      // "run with confirm omitted" recovery does not apply to it. A model-visible preview-confirm
      // tool (no previewTool) previews and confirms under the SAME name, so it recovers in place.
      // Wording single-sourced in hitlText.ts (renderPreviewNotRunMessage).
      return new PreviewNotRunError(
        renderPreviewNotRunMessage({
          tool,
          previewTool,
          targetKind: target.kind,
          targetId: target.id,
          detail: evidence.explainRejection?.(),
        }),
      ).toErr();
    }
  }

  // (4b) Target-state precondition. On a preview it runs BEFORE establish so a rejected preview
  // leaves no evidence (no residue); on a confirm it runs after verify, right before the mutation.
  // A confirm rejected here mutates nothing, so the guard releases what verify consumed (e.g. a
  // signed token's replay-cache entry): the caller's token is not burned by a stale-reject.
  if (precondition) {
    const preconditionResult = await precondition(target);
    if (preconditionResult.isErr()) {
      if (phase === 'confirm' && mode === 'preview-confirm') {
        evidence.release?.();
      }
      emitAuditRecord({
        actor,
        tool,
        action,
        phase,
        target,
        confirmationEvidence: evidenceDescriptor,
        result: 'denied',
        denyReason: preconditionResult.error.type,
      });
      return preconditionResult.error.toErr();
    }
  }

  // (5) Preview phase: establish the server-side proof the confirm phase will verify.
  // A typed refusal from establish (e.g. no authenticated identity to bind a signed token to) is a
  // DENIED preview: audit it and return it as a clean tool error. Any other throw propagates as
  // before (fail closed: no evidence, no 'allowed' record).
  if (phase === 'preview') {
    try {
      await evidence.establish(evidenceCtx);
    } catch (e) {
      if (!(e instanceof McpToolError)) {
        throw e;
      }
      emitAuditRecord({
        actor,
        tool,
        action,
        phase,
        target,
        confirmationEvidence: evidenceDescriptor,
        result: 'denied',
        denyReason: e.type,
      });
      return e.toErr();
    }
  }

  // (6) Allowed: on a PREVIEW, emit the single terminal 'allowed' record — nothing mutates, so the
  // authorization decision is the whole story. On a CONFIRM this record is deliberately suppressed:
  // the caller reports the REST outcome via recordOutcome() below, and that terminal
  // 'completed'/'failed' record is the sole audit entry for the confirm (a confirm logs EXACTLY
  // once). Emitting 'allowed' here too would double-log every confirmed mutation.
  if (phase !== 'confirm') {
    emitAuditRecord({
      actor,
      tool,
      action,
      phase,
      target,
      confirmationEvidence: evidenceDescriptor,
      result: 'allowed',
    });
  }

  // Terminal-outcome recorder handed to the caller. Only a confirm phase mutates, so the preview
  // phase is a deliberate no-op — callers can invoke it unconditionally after their REST call. On a
  // confirm this emits the SOLE audit record for the attempt ('completed' or 'failed').
  const recordOutcome = (outcome: MutationOutcome): void => {
    if (phase !== 'confirm') {
      return;
    }
    // A definite client error means nothing was applied: reopen the token (same rationale as the
    // precondition release above). Unknown outcomes (5xx, timeouts, no status) keep it consumed.
    if (
      mode === 'preview-confirm' &&
      !outcome.ok &&
      isDefiniteNotAppliedStatus(outcome.httpStatus)
    ) {
      evidence.release?.();
    }
    emitAuditRecord({
      actor,
      tool,
      action,
      phase,
      target,
      confirmationEvidence: evidenceDescriptor,
      result: outcome.ok ? 'completed' : 'failed',
      ...(outcome.ok ? {} : { failureDetail: outcome.failureDetail }),
    });
  };

  return new Ok({ actor, target, recordOutcome });
}

/**
 * Audits a mutation attempt a tool rejects BEFORE it reaches `guardMutation` (W-25330959) — e.g. the
 * MCP-Apps model-confirm block, a bounded-context access-checker denial, or an argument rule that
 * refuses the request before any target read. Without this, such an exit writes no audit row at all.
 *
 * Emits exactly ONE `denied` record through the same validated sink as the guard, with the same actor
 * identity and placeholder-target rules: pass a resolved `target` when the caller already has one, or
 * a `targetIdHint` (only a LUID-shaped value enters the record, else 'unresolved'). `denyReason` is a
 * fixed kebab-case reason (typically the returned error's `type`) — NEVER an error message, token or
 * other caller-supplied value. The caller still returns its own error; this only records the attempt.
 *
 * The site/user LUIDs come from the token when it carries them, else from `useRestApi`'s sign-in, so a
 * rejection that happens before `useRestApi` (argument / cleanupDate / batch-expiry checks) can carry
 * an empty `siteLuid`/`userLuid` — under PAT auth and under external-IdP OAuth, whose token has no
 * LUIDs.
 */
export function auditDeniedAttempt({
  extra,
  tool,
  action,
  phase,
  denyReason,
  target,
  targetIdHint,
  fallbackTargetKind,
  evidence,
}: {
  extra: TableauWebRequestHandlerExtra;
  tool: WebToolName;
  action: 'delete' | 'update';
  phase: 'preview' | 'confirm';
  denyReason: string;
  target?: MutationTarget;
  targetIdHint?: string;
  fallbackTargetKind?: MutationTarget['kind'];
  // The evidence the attempt would have been gated on, for the record's descriptor. Omitted ⇒ 'none'.
  evidence?: Pick<EvidenceStrategy<unknown>, 'describeEvidence'>;
}): void {
  emitAuditRecord({
    actor: buildActor(extra),
    tool,
    action,
    phase,
    // `target.state` (if any) is stripped by the schema parse in emitAuditRecord, as for the guard.
    target: target ?? buildUnresolvedTarget({ tool, targetIdHint, fallbackTargetKind }),
    confirmationEvidence: evidence?.describeEvidence() ?? { kind: 'none' },
    result: 'denied',
    denyReason,
  });
}

/** Identity of the requesting principal, as recorded on every audit record. */
function buildActor(extra: TableauWebRequestHandlerExtra): MutationActor {
  return {
    username: extra.tableauAuthInfo?.username,
    userLuid: extra.getUserLuid(),
    siteLuid: extra.getSiteLuid(),
    siteName: extra.getSiteName(),
  };
}

/**
 * Placeholder target for DENIED records written before (or instead of) a resolved target. Its id is
 * the caller's LUID hint when it is one (only a validated id ever enters the record, never a token
 * or other caller value), else the fixed 'unresolved' placeholder.
 */
function buildUnresolvedTarget({
  tool,
  targetIdHint,
  fallbackTargetKind,
}: {
  tool: WebToolName;
  targetIdHint?: string;
  fallbackTargetKind?: MutationTarget['kind'];
}): MutationTarget {
  return {
    id: targetIdHint !== undefined && LUID_PATTERN.test(targetIdHint) ? targetIdHint : 'unresolved',
    kind: fallbackTargetKind ?? targetKindHint(tool),
  };
}

/**
 * Best-effort mapping from a mutation tool to the target `kind` it acts on, used only to label a
 * DENIED audit when target resolution itself failed (so the record still carries a meaningful kind).
 */
function targetKindHint(tool: WebToolName): MutationTarget['kind'] {
  switch (tool) {
    // Defensive default — callers pass fallbackTargetKind which takes precedence; this only fires
    // if that arg is ever dropped from a call site.
    case 'delete-content':
      return 'datasource';
    case 'update-cloud-extract-refresh-task':
      return 'extract-refresh-task';
    case 'update-user':
      return 'user';
    default:
      return 'datasource';
  }
}

/**
 * Validates and emits a single authoritative audit record to the durable log sink. Parsing through
 * the Zod schema guarantees every emitted record carries the required fields (and never the raw
 * nonce). Uses `notice` level on the dedicated `audit` logger so audit records are separable from
 * operational logs. That logger bypasses the LOG_LEVEL severity filter (see AUDIT_LOGGER) so an
 * operator cannot suppress security audit records by raising LOG_LEVEL above `notice`.
 */
function emitAuditRecord(record: Omit<AuditRecord, 'schemaVersion' | 'timestamp'>): void {
  const fullRecord = auditRecordSchema.parse({
    schemaVersion: 2,
    timestamp: new Date().toISOString(),
    ...record,
  });
  log({ message: 'mutation-audit', level: 'notice', logger: AUDIT_LOGGER, data: fullRecord });
}
