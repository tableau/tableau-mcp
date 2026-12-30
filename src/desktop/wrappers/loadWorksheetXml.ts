import { Err, Ok, Result } from 'ts-results-es';

import { throwIfSessionFatalError } from '../../errors/mcpToolError.desktop.js';
import { log } from '../../logging/logger.js';
import { sanitizeValue } from '../../logging/sanitize.js';
import {
  ExecuteCommandError,
  ExecuteCommandWarning,
  WithExecutorAndAbortSignal,
} from '../externalApi/executorTypes.js';
import type { WorkbookDiagnostics } from '../externalApi/types.js';
import { normalizeArray, parseXML } from '../metadata/parser.js';
import {
  extractSheetXml,
  upsertSheetIntoWorkbook,
  upsertWorksheetAndWindowIntoWorkbook,
  worksheetFragmentSimpleId,
} from '../metadata/sheets.js';
import {
  compareTargetWorksheetState,
  type TargetWorksheetState,
} from '../metadata/targetWorksheetState.js';
import type { ParsedWorksheet } from '../metadata/types.js';
import {
  isPromisedSortLossWarning,
  isReadbackUnsettled,
  type ReadbackFinding,
  type ReadbackVerificationResult,
  type VerificationFinding,
  verifyWorksheetReadback,
} from '../validation/readback-verify.js';
import {
  blockingValidationIssues,
  introducedBlockingValidationIssues,
  runValidation,
} from '../validation/registry.js';
import { ValidationIssue } from '../validation/types.js';
import {
  checkUsedFieldValidity,
  mergeUsedFieldValidityVerification,
} from '../validation/usedFieldValidity.js';
import { parsedXmlNamesEqual } from '../xmlElement.js';
import { addInSettingsDroppedIssue, droppedAddInSettings } from './addInSettings.js';
import { type ApplyFocus } from './applyFocus.js';
import { withApplyLock } from './applyMutex.js';
import { getWorkbookXml } from './getWorkbookXml.js';
import { getWorksheetXml } from './getWorksheetXml.js';
import { applyWorkbookText } from './loadWorkbookXml.js';
import { tryApplyViaPerSheetRoute } from './perSheetDocumentApply.js';
import { pollReadback } from './pollReadback.js';

export type LoadWorksheetXmlError =
  | { type: 'invalid-xml' }
  | { type: 'validation-failed'; issues: Array<ValidationIssue> }
  // The caller's worksheet_name disagrees with the `<worksheet name>` in the authored XML, or the
  // payload carries no top-level `<worksheet>` fragment to gate on (e.g. a whole `<workbook>`
  // document). Caught BEFORE apply so the agent gets an actionable message instead of a misleading
  // empty-name mismatch.
  | { type: 'name-mismatch'; message: string }
  // The load-worksheet command reported command-level completion, but Tableau
  // rejected the actual document load (surfaced in the response payload, not in
  // `status`). `message` carries Desktop's own error text.
  | { type: 'load-rejected'; message: string }
  | { type: 'source-drift'; message: string }
  // Only surfaced when a caller opts in with `requireExistingSheet` (apply-worksheet);
  // flag-off callers take the whole-workbook path and never see this (create sheet and apply).
  | { type: 'sheet-absent'; message: string }
  | { type: 'dashboard-member-blank-transition'; message: string }
  | { type: 'artifact-drift'; message: string };

/** Non-fatal readback warnings surfaced on a successful apply (sort drops/changes). */
export interface LoadWorksheetXmlOk {
  appliedName?: string;
  readbackWarnings: ReadbackFinding[];
  readbackVerification?: ReadbackVerificationResult;
  validationWarnings?: ValidationIssue[];
}

export type PostApplyWorksheetReadbackVerification = Omit<
  ReadbackVerificationResult,
  'findings'
> & {
  findings: ReadbackFinding[];
  worksheetId?: string;
};

export interface ArtifactWorksheetApplyOptions {
  windowXml: string;
  expectedTargetState: TargetWorksheetState;
  expectedInstanceId: string;
  dispatchState: { attempted: boolean };
}

type LoadWorksheetXmlResult = Result<
  LoadWorksheetXmlOk,
  | { type: 'execute-command-error'; error: ExecuteCommandError }
  | { type: 'load-worksheet-xml-error'; error: LoadWorksheetXmlError }
>;

/**
 * Post-apply readback verification. Re-reads the just-applied worksheet and compares
 * intent-bearing structures against the authored XML. Ordinary re-read misses skip verification;
 * session-fatal errors propagate so no further Desktop calls run against the dead session.
 */
export function publicReadbackVerificationResult(
  result: PostApplyWorksheetReadbackVerification,
): ReadbackVerificationResult {
  const promisedSortLoss = result.findings.some(isPromisedSortLossWarning);
  const findings: VerificationFinding[] = result.findings.map((finding) => ({
    severity: finding.severity,
    source: 'readback' as const,
    message:
      finding.readback === 'missing' || finding.readback === 'changed'
        ? `Tableau ${finding.readback} ${finding.node}${finding.column ? ` (${finding.column})` : ''}.`
        : `Tableau changed ${finding.node}: intended "${finding.intended}", read back "${finding.readback}".`,
  }));
  if (result.status === 'skipped') {
    findings.push({
      severity: 'warning',
      source: 'readback',
      message: result.message ?? 'Structural readback verification was unavailable.',
      reason: 'structural-readback-unavailable',
    });
  }
  return {
    ok: promisedSortLoss ? false : result.ok,
    status: promisedSortLoss ? 'failed' : result.status,
    ...(result.message ? { message: result.message } : {}),
    ...(findings.length > 0 ? { findings } : {}),
  };
}

export async function verifyAppliedWorksheetFields({
  structural,
  worksheetId,
  expectedInstanceId,
  executor,
  signal,
  diagnostics,
  diagnosticsInvalid,
}: {
  structural: PostApplyWorksheetReadbackVerification;
  worksheetId: string | undefined;
  expectedInstanceId: string | undefined;
  diagnostics?: WorkbookDiagnostics;
  diagnosticsInvalid?: boolean;
} & WithExecutorAndAbortSignal): Promise<ReadbackVerificationResult> {
  const report = publicReadbackVerificationResult(structural);
  return verifyAppliedWorksheetFieldReport({
    report,
    worksheetId,
    expectedInstanceId,
    executor,
    signal,
    diagnostics,
    diagnosticsInvalid,
  });
}

async function verifyAppliedWorksheetFieldReport({
  report,
  worksheetId,
  expectedInstanceId,
  executor,
  signal,
  diagnostics,
  diagnosticsInvalid,
}: {
  report: ReadbackVerificationResult;
  worksheetId: string | undefined;
  expectedInstanceId: string | undefined;
  diagnostics?: WorkbookDiagnostics;
  diagnosticsInvalid?: boolean;
} & WithExecutorAndAbortSignal): Promise<ReadbackVerificationResult> {
  if (!worksheetId || !expectedInstanceId) {
    return mergeUsedFieldValidityVerification(report, {
      status: 'unknown',
      worksheetId,
      reason: worksheetId ? 'instance-unavailable' : 'target-unresolved',
      message: worksheetId
        ? 'Field verification was not checked because the applied Desktop instance was unavailable.'
        : 'Field verification was not checked because the applied worksheet ID could not be resolved.',
    });
  }
  const validity = await checkUsedFieldValidity({
    executor,
    worksheetId,
    expectedInstanceId,
    signal,
    diagnostics,
    diagnosticsInvalid,
  });
  return mergeUsedFieldValidityVerification(report, validity);
}

/**
 * Exported so the whole-workbook apply paths can run the SAME verification. bind-template
 * applies through loadWorkbookXml, which has no readback: when Tableau stripped a requested
 * encoding out of a bind, the response looked exactly like a bind it kept whole, because
 * "Applied" only ever meant "Desktop accepted a document". One helper, both paths.
 */
export async function verifyPostApplyWorksheetReadback(
  worksheetName: string,
  intendedXml: string,
  executor: WithExecutorAndAbortSignal['executor'],
  signal: WithExecutorAndAbortSignal['signal'],
): Promise<PostApplyWorksheetReadbackVerification> {
  try {
    // The apply lands asynchronously, so a re-read that looks like it dropped a node might just be
    // the pre-apply worksheet — poll rather than trust the first read.
    const polled = await pollReadback({
      read: () => getWorksheetXml({ worksheetName, executor, signal }),
      settled: (fragment) =>
        !isReadbackUnsettled(verifyWorksheetReadback(intendedXml, fragment.xml)),
      signal,
    });

    if (!polled.ok) {
      throwIfSessionFatalError(polled.error);
      const message =
        polled.error.type === 'get-worksheet-xml-error'
          ? polled.error.error.message
          : 'could not re-read worksheet after apply';
      log({
        level: 'warning',
        message: 'Post-apply worksheet readback verification skipped — could not re-read worksheet',
        logger: 'worksheetCommands',
        data: { worksheetName, status: 'skipped', error: polled.error },
      });
      return { ok: true, status: 'skipped', findings: [], message };
    }

    const findings = verifyWorksheetReadback(intendedXml, polled.value.xml);
    const worksheetId = worksheetFragmentSimpleId(polled.value.xml) ?? undefined;
    if (findings.some((f) => f.severity === 'error')) {
      return { ok: false, status: 'failed', findings, worksheetId };
    }
    if (findings.some((f) => f.severity === 'warning')) {
      return { ok: true, status: 'warning', findings, worksheetId };
    }
    return { ok: true, status: 'passed', findings: [], worksheetId };
  } catch (error) {
    throwIfSessionFatalError(error);
    const message = error instanceof Error ? error.message : String(error);
    log({
      level: 'warning',
      message: 'Post-apply worksheet readback verification skipped — re-read threw',
      logger: 'worksheetCommands',
      data: { worksheetName, status: 'skipped', error: message },
    });
    return { ok: true, status: 'skipped', findings: [], message };
  }
}

async function verifyPostApplyArtifactReadback(
  worksheetName: string,
  intendedXml: string,
  executor: WithExecutorAndAbortSignal['executor'],
  signal: WithExecutorAndAbortSignal['signal'],
): Promise<PostApplyWorksheetReadbackVerification> {
  try {
    const polled = await pollReadback({
      read: () => getWorkbookXml({ executor, signal }),
      settled: (workbookXml) => {
        const fragment = extractSheetXml(workbookXml, worksheetName);
        return (
          fragment !== null && !isReadbackUnsettled(verifyWorksheetReadback(intendedXml, fragment))
        );
      },
      signal,
    });
    if (!polled.ok) {
      throwIfSessionFatalError(polled.error);
      return {
        ok: true,
        status: 'skipped',
        findings: [],
        message: 'could not re-read the latest workbook after apply',
      };
    }

    const fragment = extractSheetXml(polled.value, worksheetName);
    if (fragment === null) {
      return {
        ok: false,
        status: 'failed',
        findings: [],
        message: `Worksheet "${worksheetName}" was absent from the post-apply workbook readback.`,
      };
    }
    const findings = verifyWorksheetReadback(intendedXml, fragment);
    const worksheetId = worksheetFragmentSimpleId(fragment) ?? undefined;
    if (findings.some((finding) => finding.severity === 'error')) {
      return { ok: false, status: 'failed', findings, worksheetId };
    }
    if (findings.some((finding) => finding.severity === 'warning')) {
      return { ok: true, status: 'warning', findings, worksheetId };
    }
    return { ok: true, status: 'passed', findings: [], worksheetId };
  } catch (error) {
    throwIfSessionFatalError(error);
    return {
      ok: true,
      status: 'skipped',
      findings: [],
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function documentWarningOutcome({
  warnings,
  worksheetId,
  expectedInstanceId,
  executor,
  signal,
  diagnostics,
  diagnosticsInvalid,
}: {
  warnings: ExecuteCommandWarning[];
  worksheetId: string | undefined;
  expectedInstanceId: string | undefined;
  diagnostics?: WorkbookDiagnostics;
  diagnosticsInvalid?: boolean;
} & WithExecutorAndAbortSignal): Promise<LoadWorksheetXmlOk> {
  const details = warnings
    .map((warning) => warning.message)
    .filter(Boolean)
    .join('; ');
  const report = await verifyAppliedWorksheetFieldReport({
    report: {
      ok: false,
      status: 'failed',
      message:
        `Desktop accepted the worksheet document but reported dropped state: ${details}. ` +
        'The write already completed; do not automatically replay it.',
      findings: warnings.map((warning) => ({
        severity: 'error',
        source: 'readback',
        message: warning.message,
      })),
    },
    worksheetId,
    expectedInstanceId,
    executor,
    signal,
    diagnostics,
    diagnosticsInvalid,
  });
  return { readbackWarnings: [], readbackVerification: report };
}

async function finalizeWorksheetApply({
  apply,
  expectedInstanceId,
  executor,
  signal,
  readback,
  worksheetIdFor,
  readbackVerificationOut,
}: {
  apply: {
    documentWarnings: ExecuteCommandWarning[];
    diagnostics?: WorkbookDiagnostics;
    diagnosticsInvalid?: boolean;
  };
  expectedInstanceId: string | undefined;
  readback: () => Promise<PostApplyWorksheetReadbackVerification>;
  worksheetIdFor: (readback?: PostApplyWorksheetReadbackVerification) => string | undefined;
  readbackVerificationOut?: ReadbackVerificationResult[];
} & WithExecutorAndAbortSignal): Promise<
  Pick<LoadWorksheetXmlOk, 'readbackWarnings' | 'readbackVerification'>
> {
  if (apply.documentWarnings.length > 0) {
    const outcome = await documentWarningOutcome({
      warnings: apply.documentWarnings,
      worksheetId: worksheetIdFor(),
      expectedInstanceId,
      executor,
      signal,
      diagnostics: apply.diagnostics,
      diagnosticsInvalid: apply.diagnosticsInvalid,
    });
    if (outcome.readbackVerification) {
      readbackVerificationOut?.push(outcome.readbackVerification);
    }
    return outcome;
  }

  const structural = await readback();
  const report = await verifyAppliedWorksheetFields({
    structural,
    worksheetId: worksheetIdFor(structural),
    expectedInstanceId,
    executor,
    signal,
    diagnostics: apply.diagnostics,
    diagnosticsInvalid: apply.diagnosticsInvalid,
  });
  readbackVerificationOut?.push(report);
  return { readbackWarnings: structural.findings, readbackVerification: report };
}

/**
 * Canonical-name gate. When the caller provides `worksheetName`, require it to identify the authored
 * fragment — matching either its stable id (the `<simple-id uuid>`, the External Client API worksheet
 * id) or its `<worksheet name>` — before we touch Desktop. When omitted, adopt the fragment's own name
 * as the target. Names are compared after trim and Unicode NFC
 * normalization (case-sensitive) so visually identical NFD/NFC spellings do not false-mismatch.
 * Returns the fragment's name exactly as authored (trimmed) — the identity Tableau stores when it
 * applies the raw XML, and what upsertSheetIntoWorkbook's own name check matches.
 *
 * Only a single top-level `<worksheet>` fragment is a legal payload here (the same fragment
 * get-xml returns and upsertSheetIntoWorkbook requires). A `<workbook>`-wrapped document has
 * no top-level identity to gate on, so it is rejected before apply with a recovery hint rather than
 * failing as a misleading mismatch against an empty XML name.
 */
export function resolveCanonicalWorksheetName(
  worksheetName: string | undefined,
  xml: string,
): Result<string, Extract<LoadWorksheetXmlError, { type: 'name-mismatch' }>> {
  const callerRef = worksheetName?.trim() ?? '';
  let xmlName = '';
  let xmlId = '';
  let isWorkbookDocument = false;
  try {
    const parsed = parseXML(xml);
    const worksheet = normalizeArray(parsed.worksheet as ParsedWorksheet | undefined)[0];
    xmlName = worksheet?.['@_name']?.trim() ?? '';
    xmlId = worksheet?.['simple-id']?.['@_uuid']?.trim() ?? '';
    isWorkbookDocument = !xmlName && Boolean(parsed.workbook);
  } catch {
    xmlName = '';
  }

  if (!xmlName) {
    // No top-level <worksheet> identity to gate on — reject with an actionable recovery message
    // instead of a misleading mismatch against an empty XML name.
    return Err({
      type: 'name-mismatch',
      message: isWorkbookDocument
        ? 'apply-worksheet expects a single <worksheet name="..."> fragment, but the cached file ' +
          `holds a whole <workbook> document. FIX: read-cached-xml with worksheet="${callerRef || '<sheet name>'}" to pull ` +
          'just that element, write-cached-xml with the same selector to splice your edit back, then ' +
          'apply-worksheet with that file.'
        : 'apply-worksheet could not find a top-level <worksheet name="..."> element in the cached file. ' +
          `FIX: get-xml with kind=worksheet for ${callerRef ? `"${callerRef}"` : 'the worksheet'} mints a file holding exactly that fragment; edit it ` +
          'with read-cached-xml/write-cached-xml and pass that path to apply-worksheet.',
    });
  }

  if (!callerRef) {
    // No caller ref: the cached fragment names its own target.
    return Ok(xmlName);
  }

  if (!parsedXmlNamesEqual(xmlName, callerRef) && !(xmlId && xmlId === callerRef)) {
    return Err({
      type: 'name-mismatch',
      message:
        `worksheetName "${worksheetName}" does not match <worksheet name="${xmlName}"> in the file, and apply-worksheet cannot rename a worksheet. ` +
        `FIX: check the worksheet's name in Desktop with get-sheets. If it is "${xmlName}", pass "${xmlName}" as worksheetName. ` +
        `If it is "${worksheetName}", set the name in the file to "${worksheetName}" and apply; to rename the worksheet, call rename-sheet afterwards. ` +
        'If it is neither, re-read the worksheet with get-xml (kind=worksheet) and redo your edit in that file. No changes were sent to Tableau.',
    });
  }

  return Ok(xmlName);
}
function worksheetAbsentMessage(canonicalName: string): string {
  return (
    `No worksheet named "${canonicalName}" is open to update. This updates an existing worksheet ` +
    'in place and does not create one. FIX: check the name with get-sheets, or create a new ' +
    'worksheet with build-worksheets-from-templates and apply-worksheet.'
  );
}

export async function loadWorksheetXml({
  worksheetName,
  xml,
  focus,
  executor,
  signal,
  readbackVerificationOut,
  requireExistingSheet = false,
  artifactApply,
  expectedSourceHash,
  callerPreflightsBlockingIssues = false,
}: {
  worksheetName: string;
  xml: string;
  focus: ApplyFocus;
  readbackVerificationOut?: ReadbackVerificationResult[];
  // Picks the External Client API call this apply uses.
  // On (apply-worksheet): replace an existing worksheet by id via the per-sheet `/document` route,
  // leaving other sheets untouched. That route is replace-only, so a name that resolves to no live
  // worksheet surfaces a `sheet-absent` error instead of creating one.
  // Off (legacy whole-workbook builders, refine-worksheet): the worksheet may be net-new, so the
  // whole-workbook re-post upserts it (appending when absent). That is the create path.
  requireExistingSheet?: boolean;
  artifactApply?: ArtifactWorksheetApplyOptions;
  expectedSourceHash?: string;
  callerPreflightsBlockingIssues?: boolean;
} & WithExecutorAndAbortSignal): Promise<LoadWorksheetXmlResult> {
  xml = xml.trim();
  if (!xml || (!xml.startsWith('<?xml') && !xml.startsWith('<'))) {
    return Err({ type: 'load-worksheet-xml-error', error: { type: 'invalid-xml' } });
  }

  const validation = runValidation(xml, 'worksheet');
  const cachedApply = requireExistingSheet;
  const blockingIssues = cachedApply ? [] : blockingValidationIssues(validation.issues);
  if (blockingIssues.length > 0) {
    log({
      level: 'error',
      message: 'Preflight validation failed — worksheet XML not sent to Tableau',
      logger: 'worksheetCommands',
      data: {
        worksheetName,
        issues: blockingIssues,
        xmlPreview: sanitize(xml),
      },
    });

    return Err({
      type: 'load-worksheet-xml-error',
      error: { type: 'validation-failed', issues: blockingIssues },
    });
  }

  if (validation.issues.length > 0) {
    log({
      level: 'warning',
      message: 'Preflight validation warnings (continuing)',
      logger: 'worksheetCommands',
      data: {
        worksheetName,
        issues: validation.issues,
        xmlPreview: sanitize(xml),
      },
    });
  }

  // Require the caller's worksheet_name to agree with the XML root name before apply, then
  // thread the validated canonical name through the load and readback.
  const canonicalNameResult = resolveCanonicalWorksheetName(worksheetName, xml);
  if (canonicalNameResult.isErr()) {
    log({
      level: 'error',
      message: 'worksheet_name does not match the XML worksheet name — not sent to Tableau',
      logger: 'worksheetCommands',
      data: { worksheetName, message: canonicalNameResult.error.message },
    });
    return Err({ type: 'load-worksheet-xml-error', error: canonicalNameResult.error });
  }
  const canonicalName = canonicalNameResult.value;
  const canonicalFocus: ApplyFocus =
    focus.navigate === 'artifact' ? { ...focus, sheetName: canonicalName } : focus;

  if (artifactApply) {
    return withApplyLock(async (): Promise<LoadWorksheetXmlResult> => {
      const workbookResult = await getWorkbookXml({ executor, signal });
      if (workbookResult.isErr()) {
        return Err({ type: 'execute-command-error', error: workbookResult.error });
      }

      const drift = compareTargetWorksheetState(
        artifactApply.expectedTargetState,
        workbookResult.value,
        xml,
      );
      if (!drift.ok) {
        return Err({
          type: 'load-worksheet-xml-error',
          error: {
            type: 'artifact-drift',
            message: `The target changed after this artifact was built (${drift.reasons.join(', ')}). Build a fresh artifact from the current workbook.`,
          },
        });
      }

      const baselineValidation = runValidation(workbookResult.value, 'workbook');

      let workbookDoc: string;
      try {
        workbookDoc = upsertWorksheetAndWindowIntoWorkbook(
          workbookResult.value,
          canonicalName,
          xml,
          artifactApply.windowXml,
        );
      } catch (error) {
        return Err({ type: 'execute-command-error', error: { type: 'invalid-response', error } });
      }

      const addInRefusal = rejectDroppedAddInSettings(workbookResult.value, workbookDoc);
      if (addInRefusal !== undefined) return addInRefusal;

      const workbookValidation = runValidation(workbookDoc, 'workbook');
      const workbookBlockingIssues = introducedBlockingValidationIssues(
        baselineValidation.issues,
        workbookValidation.issues,
      );
      if (workbookBlockingIssues.length > 0) {
        return Err({
          type: 'load-worksheet-xml-error',
          error: { type: 'validation-failed', issues: workbookBlockingIssues },
        });
      }

      const applyResult = await applyWorkbookText({
        xml: workbookDoc,
        focus: canonicalFocus,
        executor,
        signal,
        applyOptions: {
          expectedInstanceId: artifactApply.expectedInstanceId,
          onDispatch: () => {
            artifactApply.dispatchState.attempted = true;
          },
        },
      });
      if (applyResult.isErr()) {
        return Err({ type: 'execute-command-error', error: applyResult.error });
      }
      const finalized = await finalizeWorksheetApply({
        apply: applyResult.value,
        expectedInstanceId: artifactApply.expectedInstanceId,
        executor,
        signal,
        readback: () => verifyPostApplyArtifactReadback(canonicalName, xml, executor, signal),
        worksheetIdFor: (readback) =>
          readback?.worksheetId ?? worksheetFragmentSimpleId(xml) ?? undefined,
        readbackVerificationOut,
      });
      return Ok({
        ...finalized,
        appliedName: canonicalName,
        validationWarnings: [...validation.issues, ...workbookValidation.issues],
      });
    });
  }

  if (requireExistingSheet) {
    return withApplyLock(async (): Promise<LoadWorksheetXmlResult> => {
      const expectedInstanceId = executor.desktopInstanceId;
      // Target the live sheet by the fragment's own simple-id (its External Client API worksheet
      // id) so the apply lands on the right sheet even if it was renamed after the fragment was
      // read; fall back to the name only when the fragment carries no id.
      const targetRef = worksheetFragmentSimpleId(xml) ?? canonicalName;
      const outcome = await tryApplyViaPerSheetRoute({
        kind: 'worksheet',
        sheetName: targetRef,
        fragmentXml: xml,
        expectedSourceHash,
        validationContext: cachedApply && !callerPreflightsBlockingIssues ? 'worksheet' : undefined,
        focus: canonicalFocus,
        executor,
        signal,
        expectedInstanceId,
      });
      if (outcome.isErr()) {
        return Err({ type: 'execute-command-error', error: outcome.error });
      }
      const applyOutcome = outcome.value;
      if (typeof applyOutcome === 'object' && 'status' in applyOutcome) {
        const finalized = await finalizeWorksheetApply({
          apply: applyOutcome,
          expectedInstanceId,
          executor,
          signal,
          readback: () =>
            verifyPostApplyWorksheetReadback(
              applyOutcome.id,
              applyOutcome.fragmentXml,
              executor,
              signal,
            ),
          worksheetIdFor: () => applyOutcome.id,
          readbackVerificationOut,
        });
        // Preflight warnings ride along so apply responses can compute the host
        // verification receipt without re-running validation.
        return Ok({
          ...finalized,
          appliedName: applyOutcome.name,
          validationWarnings: validation.issues.filter((issue) => issue.severity !== 'error'),
        });
      }
      if (
        typeof applyOutcome === 'object' &&
        applyOutcome.type === 'dashboard-member-blank-transition'
      ) {
        const dashboardNames = applyOutcome.dashboards.map((name) => `"${name}"`).join(', ');
        const dashboardLabel = applyOutcome.dashboards.length === 1 ? 'dashboard' : 'dashboards';
        return Err({
          type: 'load-worksheet-xml-error',
          error: {
            type: 'dashboard-member-blank-transition',
            message:
              `Worksheet "${canonicalName}" is blank and already used by ${dashboardLabel} ${dashboardNames}. ` +
              'Desktop cannot safely populate it while it belongs to a dashboard. ' +
              'Remove it from the dashboard, build the chart, then add it back. No changes were sent to Tableau.',
          },
        });
      }
      if (typeof applyOutcome === 'object' && applyOutcome.type === 'name-differs') {
        return Err({
          type: 'load-worksheet-xml-error',
          error: {
            type: 'name-mismatch',
            message:
              `The file names this worksheet "${applyOutcome.submittedName}", but in Desktop it is "${applyOutcome.liveName}", and apply-worksheet cannot rename a worksheet. ` +
              `FIX: if you edited the name to rename it, set it to "${applyOutcome.liveName}" in the file, apply, then call rename-sheet. ` +
              'If the file is older than the worksheet in Desktop, re-read it with get-xml (kind=worksheet) and redo your edit. No changes were sent to Tableau.',
          },
        });
      }
      if (typeof applyOutcome === 'object') {
        return Err({
          type: 'load-worksheet-xml-error',
          error: { type: 'validation-failed', issues: applyOutcome.issues },
        });
      }
      if (applyOutcome === 'source-drift') {
        return Err({
          type: 'load-worksheet-xml-error',
          error: {
            type: 'source-drift',
            message:
              'The worksheet changed since this cache was read. Re-read it with get-xml (kind=worksheet), reapply your edit to the new cache file, then retry apply-worksheet. No changes were sent to Tableau.',
          },
        });
      }
      return Err({
        type: 'load-worksheet-xml-error',
        error: { type: 'sheet-absent', message: worksheetAbsentMessage(canonicalName) },
      });
    });
  }

  const result = await loadWorksheetXmlViaExternalApi({
    worksheetName: canonicalName,
    xml,
    focus: canonicalFocus,
    executor,
    signal,
    readbackVerificationOut,
  });
  if (result.isErr()) {
    return result;
  }
  // Preflight warnings ride along so apply responses can compute the host
  // verification receipt (W-23447506) without re-running validation.
  return Ok({
    ...result.value,
    appliedName: canonicalName,
    validationWarnings: validation.issues,
  });
}

async function loadWorksheetXmlViaExternalApi({
  worksheetName,
  xml,
  focus,
  executor,
  signal,
  readbackVerificationOut,
}: {
  worksheetName: string;
  xml: string;
  focus: ApplyFocus;
  readbackVerificationOut?: ReadbackVerificationResult[];
} & WithExecutorAndAbortSignal): Promise<LoadWorksheetXmlResult> {
  return withApplyLock(async () => {
    const expectedInstanceId = executor.desktopInstanceId;
    const workbookResult = await getWorkbookXml({ executor, signal });
    if (workbookResult.isErr()) {
      return Err({ type: 'execute-command-error', error: workbookResult.error });
    }

    let workbookDoc: string;
    try {
      workbookDoc = upsertSheetIntoWorkbook(workbookResult.value, worksheetName, xml);
    } catch (error) {
      return Err({ type: 'execute-command-error', error: { type: 'invalid-response', error } });
    }

    const addInRefusal = rejectDroppedAddInSettings(workbookResult.value, workbookDoc);
    if (addInRefusal !== undefined) return addInRefusal;

    const workbookDocValidation = runValidation(workbookDoc, 'workbook');
    const workbookBlockingIssues = blockingValidationIssues(workbookDocValidation.issues);
    if (workbookBlockingIssues.length > 0) {
      log({
        level: 'error',
        message:
          'Constructed worksheet apply document failed workbook validation — XML not sent to Tableau',
        logger: 'worksheetCommands',
        data: {
          worksheetName,
          issues: workbookBlockingIssues,
          xmlPreview: sanitize(workbookDoc),
        },
      });

      return Err({
        type: 'load-worksheet-xml-error',
        error: { type: 'validation-failed', issues: workbookBlockingIssues },
      });
    }

    // Non-blocking findings from the CONSTRUCTED workbook (e.g. a parameter that
    // only exists in workbook context) never appear in the fragment's warning
    // ride-along — log them so receipts/diagnostics can still find them.
    const workbookWarningIssues = workbookDocValidation.issues.filter(
      (issue) => issue.severity !== 'error',
    );
    if (workbookWarningIssues.length > 0) {
      log({
        level: 'warning',
        message: 'Constructed worksheet apply document has non-blocking validation findings',
        logger: 'worksheetCommands',
        data: {
          worksheetName,
          warningCount: workbookWarningIssues.length,
          // Capped + sanitized: validation messages can quote field names and
          // XML context, so never log the unbounded raw array.
          issues: sanitize(
            workbookWarningIssues.slice(0, 5).map((issue) => ({
              ruleId: issue.ruleId,
              severity: issue.severity,
              message: issue.message.slice(0, 200),
            })),
          ),
        },
      });
    }

    const applyResult = await applyWorkbookText({
      xml: workbookDoc,
      focus,
      executor,
      signal,
      applyOptions: expectedInstanceId ? { expectedInstanceId } : undefined,
    });
    if (applyResult.isErr()) {
      return Err({ type: 'execute-command-error', error: applyResult.error });
    }
    const finalized = await finalizeWorksheetApply({
      apply: applyResult.value,
      expectedInstanceId,
      executor,
      signal,
      readback: () => {
        log({
          level: 'info',
          message: 'load-worksheet completed',
          logger: 'worksheetCommands',
          data: { worksheetName },
        });
        return verifyPostApplyWorksheetReadback(worksheetName, xml, executor, signal);
      },
      worksheetIdFor: (readback) =>
        readback?.worksheetId ?? worksheetFragmentSimpleId(xml) ?? undefined,
      readbackVerificationOut,
    });
    return Ok(finalized);
  });
}

function rejectDroppedAddInSettings(
  liveXml: string,
  workbookDoc: string,
): LoadWorksheetXmlResult | undefined {
  const dropped = droppedAddInSettings(liveXml, workbookDoc);
  if (dropped.length === 0) return undefined;
  return Err({
    type: 'load-worksheet-xml-error',
    error: {
      type: 'validation-failed',
      issues: [addInSettingsDroppedIssue(dropped, { kind: 'workbook', source: 'tool' })],
    },
  });
}

function sanitize(value: unknown): unknown {
  return sanitizeValue(value, {
    maxStringLength: 500,
    seen: new WeakSet<object>(),
    depth: 0,
  });
}
