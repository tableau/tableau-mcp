import { throwIfSessionFatalError } from '../../errors/mcpToolError.desktop.js';
import { log } from '../../logging/logger.js';
import type { WithExecutorAndAbortSignal } from '../externalApi/executorTypes.js';
import { normalizeArray, parseXML } from '../metadata/parser.js';
import type { ParsedWindow, ParsedWorkbook } from '../metadata/types.js';
import { activateSheetValidated } from './activateSheet.js';

/**
 * Where the view belongs once this write lands.
 *
 * A whole-document POST always moves the view — Tableau picks the destination itself and
 * ignores the window flags we post (live probe 2026-07-25: three content-only applies from
 * three different sheets all ended on the same dashboard; the posted `maximized` flag was
 * accepted and ignored 4 of 4). So every write states its verdict: the artifact it produced,
 * the sheet the user was on before we posted, or nothing because a later write in the same
 * call names the place. The argument is required so a new call site cannot skip the question.
 */
export type ApplyFocus =
  | { navigate: 'artifact'; sheetId?: string; sheetName?: string }
  | { navigate: 'restore' }
  | { navigate: 'none'; reason: 'intermediate-leg' | 'no-live-write' };

/**
 * The window the user is looking at, read from a workbook document. Tableau marks it
 * `maximized`; older documents also carry `active`. Used on the outgoing document to
 * recover the pre-apply sheet for a restore — free, because every write path builds that
 * document from a live read.
 */
function activeWindowName(workbookXml: string): string | undefined {
  let workbook: ParsedWorkbook;
  try {
    workbook = parseXML(workbookXml);
  } catch {
    return undefined;
  }

  return normalizeArray<ParsedWindow>(workbook.workbook?.windows?.window).find(
    (window) =>
      typeof window['@_name'] === 'string' &&
      ['worksheet', 'dashboard'].includes(String(window['@_class'])) &&
      (window['@_active'] === 'true' || window['@_maximized'] === 'true'),
  )?.['@_name'];
}

function focusTarget(
  focus: ApplyFocus,
  postedXml: string,
): { sheetId?: string; sheetName: string } | undefined {
  switch (focus.navigate) {
    case 'none':
      return undefined;
    case 'artifact': {
      const sheetId = focus.sheetId?.trim() || undefined;
      const sheetName = focus.sheetName?.trim() ?? '';
      return sheetId || sheetName ? { sheetId, sheetName } : undefined;
    }
    case 'restore': {
      const sheetName = activeWindowName(postedXml);
      return sheetName === undefined ? undefined : { sheetName };
    }
  }
}

function logFocusEvent(
  sheetName: string,
  message: string,
  data: Record<string, unknown> = {},
): void {
  try {
    log({ level: 'warning', message, logger: 'workbookCommands', data: { sheetName, ...data } });
  } catch {
    // Navigation diagnostics must never change the completed apply result.
  }
}

export async function hideStartPage({
  executor,
  signal,
}: WithExecutorAndAbortSignal): Promise<void> {
  try {
    const result = await executor.setStartPageVisibility(false, signal);
    if (result.isErr()) {
      throwIfSessionFatalError(result.error);
      logFocusEvent('', 'Start Page hide failed; the apply itself remains successful', {
        error: result.error,
      });
    }
  } catch (error) {
    throwIfSessionFatalError(error);
    logFocusEvent('', 'Start Page hide threw; the apply itself remains successful', { error });
  }
}

/**
 * Move the view after a completed whole-document write. Best-effort by construction: the
 * apply already landed, so ordinary navigation failures do not fail the result. Session-fatal
 * errors propagate. The target is validated against a fresh read and resolved to a sheet id
 * before dispatch.
 */
export async function dispatchApplyFocus({
  focus,
  postedXml,
  executor,
  signal,
}: {
  focus: ApplyFocus;
  postedXml: string;
} & WithExecutorAndAbortSignal): Promise<void> {
  if (focus.navigate !== 'none') {
    // The Start Page stays over the document after a POST and goto-sheet does not lift it.
    await hideStartPage({ executor, signal });
  }

  const target = focusTarget(focus, postedXml);
  if (target === undefined) {
    if (focus.navigate === 'restore') {
      logFocusEvent('', 'Restore focus skipped; the posted document names no active window');
    }
    return;
  }

  try {
    const activation = await activateSheetValidated({ ...target, executor, signal });
    switch (activation.status) {
      case 'activated':
        // Verify and reissue once. A second validated pass reads the document back: if the
        // goto landed, the already-active check skips and this costs one read; if it did not,
        // the same pass reissues. No sleep — 12 of 12 zero-sleep apply/goto/readback trials
        // came back settled, so Desktop serialises this for us.
        {
          const confirmed = await activateSheetValidated({ ...target, executor, signal });
          if (confirmed.status === 'read-failed' || confirmed.status === 'command-failed') {
            throwIfSessionFatalError(confirmed.error);
          }
        }
        return;
      case 'already-active':
        return;
      case 'not-found':
        logFocusEvent(
          target.sheetName,
          'Focus skipped; target is absent from the post-apply workbook read',
          {
            availableSheets: activation.availableSheets,
          },
        );
        return;
      case 'parse-failed':
        logFocusEvent(
          target.sheetName,
          'Focus skipped; could not parse the post-apply workbook read',
          {
            message: activation.message,
          },
        );
        return;
      case 'read-failed':
        throwIfSessionFatalError(activation.error);
        logFocusEvent(target.sheetName, 'Focus skipped; could not re-read the applied workbook', {
          error: activation.error,
        });
        return;
      case 'command-failed':
        throwIfSessionFatalError(activation.error);
        logFocusEvent(target.sheetName, 'goToSheet failed; the apply itself remains successful', {
          error: activation.error,
        });
        return;
    }
  } catch (error) {
    throwIfSessionFatalError(error);
    logFocusEvent(target.sheetName, 'Focus threw; the apply itself remains successful', { error });
  }
}
