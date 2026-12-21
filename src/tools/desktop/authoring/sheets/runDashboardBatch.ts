import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, type Result } from 'ts-results-es';
import { z } from 'zod';

import {
  type BatchApplyOutcome,
  currentEpisodeId,
  emitEpisodeEvent,
  episodeSessionIdFromArgs,
} from '../../../../desktop/episode-events.js';
import type {
  ExecuteCommandError,
  ExecuteCommandWarning,
} from '../../../../desktop/externalApi/executorTypes.js';
import {
  deleteDashboard,
  listDashboardRefs,
  listWorkbookDashboards,
} from '../../../../desktop/metadata/dashboards.js';
import { findAllWorksheets, parseXML } from '../../../../desktop/metadata/parser.js';
import {
  extractSheetXml,
  listWorksheetRefs,
  resolveWorksheetRef,
  upsertWorksheetAndWindowIntoWorkbook,
} from '../../../../desktop/metadata/sheets.js';
import {
  captureTargetWorksheetState,
  compareTargetWorksheetState,
  worksheetWindowsAllHidden,
} from '../../../../desktop/metadata/targetWorksheetState.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import {
  getTemplateArtifactStore,
  type TemplateArtifactReserveResult,
  type TemplateArtifactStore,
} from '../../../../desktop/templates/templateArtifactStore.js';
import {
  formatReadbackVerificationError,
  formatReadbackVerificationWarnings,
  isReadbackUnsettled,
  type ReadbackVerificationResult,
  verifyWorksheetReadback,
} from '../../../../desktop/validation/readback-verify.js';
import {
  blockingValidationIssues,
  introducedBlockingValidationIssues,
  runValidation,
} from '../../../../desktop/validation/registry.js';
import { targetDashboardInvariantIssues } from '../../../../desktop/validation/targetDashboardInvariant.js';
import { activateSheetWithValidatedGoto } from '../../../../desktop/wrappers/activateSheet.js';
import { hideStartPage } from '../../../../desktop/wrappers/applyFocus.js';
import { getWorkbookXml } from '../../../../desktop/wrappers/getWorkbookXml.js';
import {
  describeLoadWorkbookXmlError,
  loadWorkbookXml,
  type LoadWorkbookXmlError,
} from '../../../../desktop/wrappers/loadWorkbookXml.js';
import { resolveCanonicalWorksheetName } from '../../../../desktop/wrappers/loadWorksheetXml.js';
import { pollReadback } from '../../../../desktop/wrappers/pollReadback.js';
import { decodeXmlEntities, xmlNamesEqual } from '../../../../desktop/xmlElement.js';
import {
  DesktopCommandExecutionError,
  getSessionFatalError,
  IncompleteOperationError,
} from '../../../../errors/mcpToolError.desktop.js';
import { type McpToolError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { getExceptionMessage } from '../../../../utils/getExceptionMessage.js';
import { templateArtifactUnavailableError } from '../../api/applyWorksheetArtifact.js';
import { sessionParam } from '../../params.js';
import { jsonToolResult, type StructuredResult } from '../../structuredContent.js';
import { DesktopTool, resolveEpisodeKey } from '../../tool.js';
import { readWorkbookActions } from '../datasource/authorActionLifecycle.js';
import {
  type CarriedActions,
  carriedFrom,
  insertCarriedActions,
  type ReadActions,
  readVerbatimWorkbookActions,
  restoreTabPosition,
} from './carryWorkbookActions.js';
import {
  buildDashboardCandidateXml,
  dashboardCandidateReadbackIssues,
  emptyWorksheetWarning,
  findBlankWorksheetNames,
  resolveLiveWorksheetNames,
  validateComposeDashboardInput,
} from './composeDashboardCore.js';
import { removeDashboard } from './replaceDashboard.js';

const paramsSchema = {
  session: sessionParam({ max: 64 }),
  artifactIds: z.array(z.string().trim().min(1).max(255)).max(7).optional(),
  dashboardName: z.string().trim().min(1).max(255),
  existingWorksheetIds: z
    .array(z.string().trim().min(1).max(255))
    .max(7)
    .optional()
    .describe('Live non-KPI chart worksheet ids in dashboard order.'),
  title: z.string().trim().min(1).max(255).optional(),
  layoutType: z
    .enum(['auto-grid', 'rows', 'columns', 'executive-summary'])
    .optional()
    .describe('Dashboard layout; executive-summary uses KPI and chart roles.'),
  gridColumns: z.number().int().min(1).max(6).optional(),
  kpiWorksheetIds: z
    .array(z.string().trim().min(1).max(255))
    .max(5)
    .optional()
    .describe('KPI worksheet or artifact ids in display order from left to right.'),
  replaceExisting: z.boolean().optional(),
};

type AppliedState = true | false | 'unknown';

type StepReceipt =
  | {
      index: number;
      operation: 'worksheet';
      artifactId: string;
      state: 'applied';
      retrySafe: false;
      worksheetName: string;
      worksheetId?: string;
      verification: ReadbackVerificationResult;
    }
  | {
      index: number;
      operation: 'worksheet';
      artifactId: string;
      state: 'failed' | 'unknown';
      retrySafe: boolean;
      error?: string;
      worksheetName?: string;
      verification?: ReadbackVerificationResult;
    }
  | {
      index: number;
      operation: 'dashboard';
      dashboardName: string;
      dashboardId?: string;
      state: 'applied';
      retrySafe: false;
      worksheetNames: string[];
      worksheetIds?: string[];
      replaced: boolean;
      verification: { status: 'passed'; issues: [] };
      warnings?: string[];
    }
  | {
      index: number;
      operation: 'dashboard';
      dashboardName: string;
      state: 'failed' | 'unknown';
      retrySafe: boolean;
      stage: string;
      error: string;
    }
  | {
      index: number;
      operation: 'worksheet' | 'dashboard';
      state: 'aborted' | 'skipped';
      retrySafe: boolean;
      artifactId?: string;
      dashboardName?: string;
      reason: string;
    };

type RunDashboardBatchPayload = {
  applied: AppliedState;
  retrySafe: boolean;
  steps: StepReceipt[];
};

type RunDashboardBatchResult = StructuredResult<RunDashboardBatchPayload>;
type Reservation = Extract<TemplateArtifactReserveResult, { ok: true }>;
type LoadWorkbookXmlFailure =
  | { type: 'execute-command-error'; error: ExecuteCommandError }
  | { type: 'load-workbook-xml-error'; error: LoadWorkbookXmlError };

type WorksheetVerification = {
  artifactId: string;
  title: string;
  verification: ReadbackVerificationResult;
};

type BatchReadbackVerification = {
  ok: boolean;
  /** True while a finding may still be a pre-apply read: any error, or a shelf warning. */
  pending: boolean;
  worksheets: WorksheetVerification[];
  dashboardIssues: string[];
};

/** How far a replace got; it alone picks the note a failure carries. */
type Removal = {
  phase: 'sent' | 'hidden' | 'removed' | 'ready';
  warnings: string[];
  actionCount?: number;
};

const MAX_DYNAMIC_TEXT_LENGTH = 384;
const MAX_BATCH_WORKSHEETS = 7;
const BATCH_WORKSHEET_COUNT_ERROR =
  'A dashboard batch requires 1-7 combined worksheets, including KPI roles.';

export const getRunDashboardBatchTool = (
  server: DesktopMcpServer,
  dependencies: { store?: TemplateArtifactStore } = {},
): DesktopTool<typeof paramsSchema> => {
  const artifactStore = dependencies.store ?? getTemplateArtifactStore(server);
  const tool = new DesktopTool({
    server,
    name: 'run-dashboard-batch',
    title: 'Dashboard',
    description: 'Apply staged worksheets and compose live KPI/chart sheets into one dashboard.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    callback: async (
      {
        session,
        artifactIds,
        dashboardName,
        existingWorksheetIds,
        title: dashboardTitle,
        layoutType,
        gridColumns,
        kpiWorksheetIds: requestedKpiWorksheetIds,
        replaceExisting = false,
      },
      extra,
    ): Promise<CallToolResult> => {
      const kpiWorksheetIds = requestedKpiWorksheetIds?.length
        ? requestedKpiWorksheetIds
        : undefined;
      const startedAt = performance.now();
      const sessionId = resolveEpisodeKey(
        extra.config,
        { session },
        episodeSessionIdFromArgs(extra.config, { session }),
      );
      let executionStarted = false;
      const result = await tool.logAndExecute<RunDashboardBatchResult>({
        extra,
        args: {
          session,
          artifactIds,
          dashboardName,
          existingWorksheetIds,
          title: dashboardTitle,
          layoutType,
          gridColumns,
          kpiWorksheetIds,
          replaceExisting,
        },
        callback: async (): Promise<Result<RunDashboardBatchResult, McpToolError>> => {
          const orderedArtifactIds = artifactIds ?? [];
          const requestedExistingIds = existingWorksheetIds ?? [];
          const sessionResult = resolveSession(session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const resolvedSession = sessionResult.value;
          const executor = await extra.getExecutor(resolvedSession);
          const steps: StepReceipt[] = [];
          const reservations: Reservation[] = [];
          let leasesFinalized = false;
          const releaseReservations = (): void => {
            if (leasesFinalized) return;
            leasesFinalized = true;
            for (const reservation of reservations) artifactStore.release(reservation.lease);
          };
          const consumeReservations = (): void => {
            if (leasesFinalized) return;
            leasesFinalized = true;
            for (const reservation of reservations) artifactStore.consume(reservation.lease);
          };

          let removal: Removal | undefined;
          const failBatch = (
            stage: string,
            cause: string,
            options: {
              verification?: BatchReadbackVerification;
              applied?: boolean;
              drifted?: boolean;
            } = {},
          ): ReturnType<typeof unknownBatch> => {
            const note =
              removal &&
              removalNote(dashboardName, removal, options.drifted ?? stage === 'rebuildDrift');
            return unknownBatch({
              artifactIds: orderedArtifactIds,
              reservations,
              dashboardName,
              stage,
              error: [
                ...(note ? [note, `Cause: ${boundedText(cause)}`] : [boundedText(cause)]),
                ...(removal?.warnings ?? []),
              ].join(' '),
              verification: options.verification,
              unapplied: options.applied === false,
            });
          };
          try {
            const duplicateArtifactId = firstDuplicate(orderedArtifactIds);
            if (duplicateArtifactId) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Duplicate artifact ID: "${duplicateArtifactId}".`,
              );
            }

            for (const [index, artifactId] of orderedArtifactIds.entries()) {
              const reservation = artifactStore.reserve(artifactId, resolvedSession);
              if (!reservation.ok) {
                appendPreflightArtifactFailure(
                  steps,
                  orderedArtifactIds,
                  index,
                  dashboardName,
                  templateArtifactUnavailableError(artifactId, reservation.reason).getErrorText(),
                );
                return incomplete({ applied: false, retrySafe: true, steps });
              }
              reservations.push(reservation);
            }

            const explicitCount = requestedExistingIds.length + reservations.length;
            if (
              explicitCount > MAX_BATCH_WORKSHEETS ||
              explicitCount + (kpiWorksheetIds?.length ?? 0) < 1
            ) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                BATCH_WORKSHEET_COUNT_ERROR,
              );
            }

            const workbookResult = await executor.getWorkbookDocument(extra.signal);
            if (workbookResult.isErr()) {
              const fatal = getSessionFatalError(workbookResult.error);
              if (fatal) return fatal.toErr();
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                new DesktopCommandExecutionError(workbookResult.error).getErrorText(),
                'workbookRead',
              );
            }
            const workbookXml = workbookResult.value.xml;
            const liveInstanceId = workbookResult.value.instanceId;
            const worksheetNameForRef = (ref: string): string =>
              resolveWorksheetRef(workbookXml, ref)?.name ?? ref;
            const requestedExistingNames = requestedExistingIds.map(worksheetNameForRef);
            const kpiWorksheetNames = kpiWorksheetIds?.map(
              (ref) =>
                reservations.find((reservation) => reservation.artifact.id === ref)?.artifact
                  .title ?? worksheetNameForRef(ref),
            );
            const explicitlyPlannedNames = [
              ...requestedExistingNames,
              ...reservations.map((reservation) => reservation.artifact.title),
            ];
            const duplicateName = firstCanonicalDuplicate(explicitlyPlannedNames);
            if (duplicateName) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Duplicate worksheet name: "${duplicateName}".`,
              );
            }
            const implicitKpiRoleNames =
              layoutType === 'executive-summary'
                ? canonicalDifference(kpiWorksheetNames ?? [], explicitlyPlannedNames)
                : [];
            const plannedNames = [...explicitlyPlannedNames, ...implicitKpiRoleNames];
            if (plannedNames.length < 1 || plannedNames.length > MAX_BATCH_WORKSHEETS) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                BATCH_WORKSHEET_COUNT_ERROR,
              );
            }
            const existingDashboardName = listWorkbookDashboards(workbookXml).find((name) =>
              xmlNamesEqual(name, dashboardName),
            );
            // Rebuild under the existing name's exact case so action sources and story points still match.
            if (existingDashboardName) dashboardName = existingDashboardName;
            if (existingDashboardName && isStoryboard(workbookXml, existingDashboardName)) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `"${dashboardName}" is a story, not a dashboard. Nothing was changed.`,
                'storyboard',
              );
            }
            if (existingDashboardName && !replaceExisting) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Dashboard "${dashboardName}" already exists and will not be rebuilt. replaceExisting is only for an explicit user request to rebuild or replace this dashboard.`,
                'existingDashboard',
              );
            }
            const conflictingWorksheetName = [
              ...findAllWorksheets(parseXML(workbookXml)).map((worksheet) => worksheet['@_name']),
              ...reservations.map((reservation) => reservation.artifact.title),
            ].find(
              (worksheetName): worksheetName is string =>
                typeof worksheetName === 'string' && xmlNamesEqual(worksheetName, dashboardName),
            );
            if (conflictingWorksheetName) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Dashboard name "${dashboardName}" conflicts with worksheet "${conflictingWorksheetName}". Use a unique dashboard name.`,
              );
            }

            const canonicalArtifactNames: string[] = [];
            for (const [index, reservation] of reservations.entries()) {
              const blockingIssues = blockingValidationIssues(
                runValidation(reservation.artifact.worksheetXml, 'worksheet').issues,
              );
              if (blockingIssues.length > 0) {
                appendPreflightArtifactFailure(
                  steps,
                  orderedArtifactIds,
                  index,
                  dashboardName,
                  `Artifact worksheet failed validation: ${blockingIssues
                    .map((issue) => `${issue.ruleId}: ${issue.message}`)
                    .join('; ')}.`,
                );
                return incomplete({ applied: false, retrySafe: true, steps });
              }
              const canonicalName = resolveCanonicalWorksheetName(
                reservation.artifact.title,
                reservation.artifact.worksheetXml,
              );
              if (canonicalName.isErr()) {
                appendPreflightArtifactFailure(
                  steps,
                  orderedArtifactIds,
                  index,
                  dashboardName,
                  canonicalName.error.message,
                );
                return incomplete({ applied: false, retrySafe: true, steps });
              }
              canonicalArtifactNames.push(canonicalName.value);
              if (!liveInstanceId || reservation.artifact.instanceId !== liveInstanceId) {
                appendPreflightArtifactFailure(
                  steps,
                  orderedArtifactIds,
                  index,
                  dashboardName,
                  'The artifact belongs to a different Desktop instance.',
                );
                return incomplete({ applied: false, retrySafe: true, steps });
              }
              const drift = artifactDriftReasons(reservation, workbookXml);
              if (drift) {
                appendPreflightArtifactFailure(
                  steps,
                  orderedArtifactIds,
                  index,
                  dashboardName,
                  `The workbook changed after this artifact was built: ${drift}.`,
                );
                return incomplete({ applied: false, retrySafe: true, steps });
              }
            }

            const resolvedExistingNames = resolveLiveWorksheetNames(
              workbookXml,
              requestedExistingNames,
            );
            const missingExistingIds = requestedExistingIds.filter(
              (_, index) => !resolvedExistingNames[index],
            );
            if (missingExistingIds.length > 0) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Missing live worksheet id(s): ${missingExistingIds
                  .map((id) => `"${id}"`)
                  .join(', ')}.`,
                'existingWorksheet',
              );
            }
            const explicitlyResolvedNames = [
              ...(resolvedExistingNames as string[]),
              ...canonicalArtifactNames,
            ];
            const unresolvedKpiRoleNames =
              layoutType === 'executive-summary'
                ? canonicalDifference(kpiWorksheetNames ?? [], explicitlyResolvedNames)
                : [];
            const resolvedImplicitKpiNames = resolveLiveWorksheetNames(
              workbookXml,
              unresolvedKpiRoleNames,
            );
            const missingKpiNames = unresolvedKpiRoleNames.filter(
              (_, index) => !resolvedImplicitKpiNames[index],
            );
            if (missingKpiNames.length > 0) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Missing live KPI worksheet(s): ${missingKpiNames
                  .map((name) => `"${name}"`)
                  .join(
                    ', ',
                  )}. Create or render each KPI worksheet, or correct kpiWorksheetIds; then retry with the same executive-summary layout.`,
                'kpiWorksheet',
              );
            }
            const worksheetNames = [
              ...explicitlyResolvedNames,
              ...(resolvedImplicitKpiNames as string[]),
            ];
            const canonicalKpiWorksheetNames =
              layoutType === 'executive-summary' && kpiWorksheetNames
                ? kpiWorksheetNames.flatMap((requestedName) => {
                    const canonicalName = worksheetNames.find((worksheetName) =>
                      xmlNamesEqual(worksheetName, requestedName),
                    );
                    return canonicalName ? [canonicalName] : [];
                  })
                : kpiWorksheetNames;
            const layoutError = validateComposeDashboardInput(worksheetNames, {
              layoutType,
              gridColumns,
              kpiWorksheetNames: canonicalKpiWorksheetNames,
            });
            if (layoutError) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                layoutError.getErrorText(),
              );
            }

            const assembleCandidate = (
              baseXml: string,
              dashboardToDelete: string | undefined,
            ):
              | { ok: true; xml: string }
              | { ok: false; artifactIndex?: number; message: string } => {
              let xml = baseXml;
              for (const [index, reservation] of reservations.entries()) {
                try {
                  xml = upsertWorksheetAndWindowIntoWorkbook(
                    xml,
                    canonicalArtifactNames[index]!,
                    reservation.artifact.worksheetXml,
                    reservation.artifact.windowXml,
                  );
                } catch (error) {
                  return {
                    ok: false,
                    artifactIndex: index,
                    message: `Could not add the artifact to the workbook candidate: ${getExceptionMessage(error)}`,
                  };
                }
              }
              try {
                if (dashboardToDelete) xml = deleteDashboard(xml, dashboardToDelete);
                xml = buildDashboardCandidateXml({
                  baselineXml: xml,
                  dashboardName,
                  canonicalWorksheetNames: worksheetNames,
                  title: dashboardTitle,
                  layout: {
                    layoutType: layoutType ?? 'auto-grid',
                    ...(gridColumns ? { gridColumns } : {}),
                    ...(canonicalKpiWorksheetNames
                      ? { kpiWorksheetNames: canonicalKpiWorksheetNames }
                      : {}),
                  },
                });
              } catch (error) {
                return {
                  ok: false,
                  message: `Could not compose dashboard candidate: ${getExceptionMessage(error)}`,
                };
              }
              return { ok: true, xml };
            };
            const candidateValidationError = (
              baseXml: string,
              candidate: string,
            ): string | undefined => {
              const blockingIssues = introducedBlockingValidationIssues(
                runValidation(baseXml, 'workbook').issues,
                runValidation(candidate, 'workbook').issues,
              );
              const dashboardIssues = targetDashboardInvariantIssues(
                candidate,
                dashboardName,
                worksheetNames,
              );
              if (blockingIssues.length === 0 && dashboardIssues.length === 0) return undefined;
              return [
                ...blockingIssues.map((issue) => `${issue.ruleId}: ${issue.message}`),
                ...dashboardIssues.map((issue) => issue.message),
              ].join('; ');
            };

            const replaced = existingDashboardName !== undefined;
            const assembled = assembleCandidate(workbookXml, existingDashboardName);
            if (!assembled.ok) {
              if (assembled.artifactIndex !== undefined) {
                appendPreflightArtifactFailure(
                  steps,
                  orderedArtifactIds,
                  assembled.artifactIndex,
                  dashboardName,
                  assembled.message,
                );
                return incomplete({ applied: false, retrySafe: true, steps });
              }
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                assembled.message,
                'candidateBuild',
              );
            }
            let candidateXml = assembled.xml;
            const preflightError = candidateValidationError(workbookXml, candidateXml);
            if (preflightError) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                preflightError,
                'candidateValidation',
              );
            }
            let originalActions: ReadActions | undefined;
            if (existingDashboardName) {
              const read = readVerbatimWorkbookActions(workbookXml);
              if (read.isErr()) {
                return preflightInputFailure(
                  steps,
                  orderedArtifactIds,
                  dashboardName,
                  `Could not read the workbook actions that must survive the rebuild: ${read.error}`,
                  'actionCarry',
                );
              }
              originalActions = read.value;
            }
            const existingDashboardId = existingDashboardName
              ? listDashboardRefs(workbookXml).find((ref) => xmlNamesEqual(ref.name, dashboardName))
                  ?.id
              : undefined;
            if (existingDashboardName && existingDashboardId === undefined) {
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                `Dashboard "${dashboardName}" has no id in the workbook, so it cannot be removed safely. Nothing was changed.`,
                'existingDashboardId',
              );
            }

            if (extra.signal.aborted) {
              appendAbortedBatch(steps, orderedArtifactIds, dashboardName);
              return incomplete({ applied: false, retrySafe: true, steps });
            }

            let baseXml = workbookXml;
            let carried: CarriedActions | undefined;
            if (existingDashboardName && originalActions && existingDashboardId) {
              // A same-name apply edits zones in place and a story point survives a workbook removal, so delete natively.
              const removed = await removeDashboard({
                executor,
                signal: extra.signal,
                dashboardId: existingDashboardId,
                dashboardName,
                expectedWorkbookXml: workbookXml,
                expectedInstanceId: liveInstanceId,
                onDispatch: () => {
                  executionStarted = true;
                  removal = { phase: 'sent', warnings: [] };
                },
              });
              if (removed.kind === 'drift') {
                return preflightInputFailure(
                  steps,
                  orderedArtifactIds,
                  dashboardName,
                  describeLoadError({
                    type: 'load-workbook-xml-error',
                    error: { type: 'workbook-drift' },
                  }),
                  'workbookDrift',
                );
              }
              if (removed.kind === 'failed') {
                const fatal = getSessionFatalError(removed.error);
                if (fatal) return fatal.toErr();
                if (removed.dispatched) {
                  return failBatch('removeExisting', describeDesktopError(removed.error), {
                    applied: false,
                  });
                }
                return preflightInputFailure(
                  steps,
                  orderedArtifactIds,
                  dashboardName,
                  describeDesktopError(removed.error),
                  'preDispatchRemoval',
                );
              }
              if (removed.kind === 'unconfirmed') {
                const fatal = getSessionFatalError(
                  'readError' in removed ? removed.readError : removed.thrown,
                );
                if (fatal) return fatal.toErr();
              }
              const warnings = removalWarningLines(removed.warnings);
              if (removed.kind === 'unconfirmed') {
                removal = { phase: 'sent', warnings };
                const reason =
                  'readError' in removed
                    ? describeDesktopError(removed.readError)
                    : boundedUnexpectedError(removed.thrown);
                return failBatch('removeExisting', `Could not confirm the removal: ${reason}.`, {
                  applied: false,
                });
              }
              if (removed.kind === 'hidden') {
                removal = { phase: 'hidden', warnings };
                return failBatch(
                  'removeExisting',
                  `Desktop did not remove "${dashboardName}"; it may now be hidden. Nothing was rebuilt. Run undo-redo-workbook with action undo to restore it.`,
                  { applied: false },
                );
              }
              removal = { phase: 'removed', warnings };
              baseXml = removed.xml;
              // The rebuild writes against removed.xml, so every staged target is re-checked against it.
              for (const reservation of reservations) {
                // Desktop unhides a deleted dashboard's orphaned sheets, so their window `hidden` is not drift.
                const drift = artifactDriftReasons(reservation, baseXml, workbookXml);
                if (drift) {
                  return failBatch(
                    'rebuildDrift',
                    `Artifact "${reservation.artifact.id}" ("${reservation.artifact.title}") changed after it was built: ${drift}.`,
                    { applied: false },
                  );
                }
              }
              const rebuilt = assembleCandidate(baseXml, undefined);
              if (!rebuilt.ok)
                return failBatch('rebuildCandidate', rebuilt.message, { applied: false });
              const carriedResult = carriedFrom(originalActions, baseXml, existingDashboardName);
              if (carriedResult.isErr()) {
                return failBatch('rebuildRead', carriedResult.error, { applied: false });
              }
              if (carriedResult.value.drift) {
                return failBatch('rebuildDrift', carriedResult.value.drift, { applied: false });
              }
              carried = carriedResult.value;
              removal.actionCount = carried.actions.length;
              const withActions = insertCarriedActions(rebuilt.xml, carried);
              if (withActions.isErr()) {
                return failBatch('rebuildCandidate', withActions.error, { applied: false });
              }
              candidateXml = restoreTabPosition(workbookXml, withActions.value, dashboardName);
              const rebuildError = candidateValidationError(baseXml, candidateXml);
              if (rebuildError)
                return failBatch('rebuildValidation', rebuildError, { applied: false });
              removal.phase = 'ready';
            }

            let dispatchAttempted = false;
            const applyResult = await loadWorkbookXml({
              xml: candidateXml,
              baselineXml: baseXml,
              expectedWorkbookXml: baseXml,
              focus: { navigate: 'none', reason: 'intermediate-leg' },
              executor,
              signal: extra.signal,
              applyOptions: {
                expectedInstanceId: liveInstanceId,
                onDispatch: () => {
                  dispatchAttempted = true;
                  executionStarted = true;
                  consumeReservations();
                },
              },
            });
            if (applyResult.isErr()) {
              const fatal = getSessionFatalError(applyResult.error);
              if (fatal) return fatal.toErr();
              const error = describeLoadError(applyResult.error);
              if (dispatchAttempted) return failBatch('apply', error);
              if (replaced) {
                if (removal) removal.phase = 'removed';
                return failBatch('rebuildApply', error, {
                  applied: false,
                  drifted: isWorkbookDrift(applyResult.error),
                });
              }
              return preflightInputFailure(
                steps,
                orderedArtifactIds,
                dashboardName,
                error,
                loadFailureStage(applyResult.error),
              );
            }

            const polled = await pollReadback({
              read: () => getWorkbookXml({ executor, signal: extra.signal }),
              settled: (xml) => {
                const attempt = verifyBatchReadback(
                  xml,
                  candidateXml,
                  reservations,
                  dashboardName,
                  worksheetNames,
                );
                return attempt.ok && !attempt.pending;
              },
              signal: extra.signal,
            });
            if (!polled.ok) {
              const fatal = getSessionFatalError(polled.error);
              if (fatal) return fatal.toErr();
              return failBatch(
                'postApplyRead',
                new DesktopCommandExecutionError(polled.error).getErrorText(),
              );
            }

            const verification = verifyBatchReadback(
              polled.value,
              candidateXml,
              reservations,
              dashboardName,
              worksheetNames,
            );
            if (!verification.ok) {
              return failBatch(
                'readbackVerification',
                [...verification.worksheets]
                  .filter(({ verification: item }) => !item.ok)
                  .map(({ title, verification: item }) => `${title}: ${item.message ?? 'mismatch'}`)
                  .concat(verification.dashboardIssues)
                  .join('; ') || 'Post-apply verification did not settle.',
                { verification },
              );
            }

            const emptyWorksheetNames = findBlankWorksheetNames(polled.value, worksheetNames);
            const carriedActions = carried?.actions ?? [];
            const survivingActions =
              carriedActions.length > 0
                ? new Set(
                    readWorkbookActions(polled.value)
                      .unwrapOr([])
                      .map((action) => action.name),
                  )
                : new Set<string>();
            const lostActions = carriedActions.filter(
              (action) => !survivingActions.has(action.name),
            );
            const warnings = [
              ...(removal?.warnings ?? []),
              ...(emptyWorksheetNames.length > 0
                ? [emptyWorksheetWarning(emptyWorksheetNames)]
                : []),
              ...lostActions.map(
                (action) =>
                  `Action "${action.caption || action.name}" (${action.name}) was carried over but is missing after the rebuild; recreate it with author-action.`,
              ),
            ];

            const dashboardId = listDashboardRefs(polled.value).find((ref) =>
              xmlNamesEqual(ref.name, dashboardName),
            )?.id;
            await hideStartPage({ executor, signal: extra.signal });
            const activation = await activateSheetWithValidatedGoto({
              sheetId: dashboardId,
              sheetName: dashboardName,
              executor,
              signal: extra.signal,
            });
            if ('error' in activation) {
              const fatal = getSessionFatalError(activation.error);
              if (fatal) return fatal.toErr();
            }
            const liveWorksheetRefs = listWorksheetRefs(polled.value);
            const liveWorksheetId = (name: string): string | undefined =>
              liveWorksheetRefs.find((ref) => xmlNamesEqual(ref.name, name))?.id;
            const worksheetIds = worksheetNames.map(liveWorksheetId);
            const successSteps: StepReceipt[] = verification.worksheets.map(
              (
                { artifactId, title: worksheetTitle, verification: worksheetVerification },
                index,
              ) => {
                const worksheetId = liveWorksheetId(worksheetTitle);
                return {
                  index,
                  operation: 'worksheet',
                  artifactId,
                  state: 'applied',
                  retrySafe: false,
                  worksheetName: worksheetTitle,
                  ...(worksheetId ? { worksheetId } : {}),
                  verification: worksheetVerification,
                };
              },
            );
            successSteps.push({
              index: orderedArtifactIds.length,
              operation: 'dashboard',
              dashboardName,
              ...(dashboardId ? { dashboardId } : {}),
              state: 'applied',
              retrySafe: false,
              worksheetNames,
              ...(worksheetIds.every((id) => id !== undefined)
                ? { worksheetIds: worksheetIds as string[] }
                : {}),
              replaced,
              verification: { status: 'passed', issues: [] },
              ...(warnings.length > 0 ? { warnings } : {}),
            });
            return Ok({ applied: true, retrySafe: false, steps: successSteps });
          } catch (error) {
            const fatal = getSessionFatalError(error);
            if (fatal) return fatal.toErr();
            if (executionStarted) {
              return failBatch('unexpected-error', boundedUnexpectedError(error));
            }
            return preflightInputFailure(
              steps,
              orderedArtifactIds,
              dashboardName,
              boundedUnexpectedError(error),
              'unexpectedPreDispatchError',
            );
          } finally {
            releaseReservations();
          }
        },
        getSuccessResult: (result) => jsonToolResult(result, { isError: false }),
      });
      void emitEpisodeEvent(extra.config, {
        type: 'batch_apply',
        session_id: sessionId,
        episode_id: currentEpisodeId(sessionId),
        artifact_count: artifactIds?.length ?? 0,
        existing_worksheet_count: existingWorksheetIds?.length ?? 0,
        duration_ms: performance.now() - startedAt,
        outcome: batchApplyOutcome(result, executionStarted),
      });
      return result;
    },
  });

  return tool;
};

function verifyBatchReadback(
  workbookXml: string,
  candidateXml: string,
  reservations: Reservation[],
  dashboardName: string,
  worksheetNames: string[],
): BatchReadbackVerification {
  let pending = false;
  const worksheets = reservations.map((reservation): WorksheetVerification => {
    const { id: artifactId, title: worksheetTitle, worksheetXml } = reservation.artifact;
    const fragment = extractSheetXml(workbookXml, worksheetTitle);
    if (fragment === null) {
      return {
        artifactId,
        title: worksheetTitle,
        verification: {
          ok: false,
          status: 'failed',
          message: `Worksheet "${worksheetTitle}" was absent from workbook readback.`,
        },
      };
    }
    const findings = verifyWorksheetReadback(worksheetXml, fragment);
    pending ||= isReadbackUnsettled(findings);
    if (findings.some((finding) => finding.severity === 'error')) {
      return {
        artifactId,
        title: worksheetTitle,
        verification: {
          ok: false,
          status: 'failed',
          message: boundedText(formatReadbackVerificationError(findings)),
        },
      };
    }
    if (findings.some((finding) => finding.severity === 'warning')) {
      return {
        artifactId,
        title: worksheetTitle,
        verification: {
          ok: true,
          status: 'warning',
          message: boundedText(formatReadbackVerificationWarnings(findings).trim()),
        },
      };
    }
    return {
      artifactId,
      title: worksheetTitle,
      verification: { ok: true, status: 'passed' },
    };
  });
  const dashboardIssues = [
    ...composedWorksheetReadbackIssues(workbookXml, candidateXml, worksheetNames),
    ...dashboardCandidateReadbackIssues(workbookXml, candidateXml, dashboardName, worksheetNames),
  ];
  return {
    ok: worksheets.every(({ verification }) => verification.ok) && dashboardIssues.length === 0,
    pending,
    worksheets,
    dashboardIssues,
  };
}

function composedWorksheetReadbackIssues(
  workbookXml: string,
  candidateXml: string,
  worksheetNames: string[],
): string[] {
  return worksheetNames.flatMap((worksheetName) => {
    const intended = extractSheetXml(candidateXml, worksheetName);
    const readback = extractSheetXml(workbookXml, worksheetName);
    if (intended === null) {
      return [`Worksheet "${worksheetName}" was absent from the dashboard candidate.`];
    }
    if (readback === null) {
      return [`Worksheet "${worksheetName}" was absent from workbook readback.`];
    }
    const errors = verifyWorksheetReadback(intended, readback).filter(
      (finding) => finding.severity === 'error',
    );
    return errors.length > 0
      ? [`Worksheet "${worksheetName}": ${boundedText(formatReadbackVerificationError(errors))}`]
      : [];
  });
}

function unknownBatch({
  artifactIds,
  reservations,
  dashboardName,
  stage,
  error,
  verification,
  unapplied = false,
}: {
  artifactIds: string[];
  reservations: Reservation[];
  dashboardName: string;
  stage: string;
  error: string;
  verification?: BatchReadbackVerification;
  /** True while no worksheet was applied yet (the failure came before the rebuild dispatched). */
  unapplied?: boolean;
}): ReturnType<IncompleteOperationError<RunDashboardBatchPayload>['toErr']> {
  const steps: StepReceipt[] = artifactIds.map((artifactId, index) => {
    if (unapplied) {
      return {
        index,
        operation: 'worksheet',
        artifactId,
        state: 'skipped',
        retrySafe: false,
        reason: 'Not applied: the batch stopped before the rebuild was sent.',
      };
    }
    const item = verification?.worksheets[index];
    return {
      index,
      operation: 'worksheet',
      artifactId,
      state: 'unknown',
      retrySafe: false,
      worksheetName: reservations[index]?.artifact.title,
      ...(item ? { verification: boundedVerification(item.verification) } : {}),
    };
  });
  steps.push({
    index: artifactIds.length,
    operation: 'dashboard',
    dashboardName,
    state: 'unknown',
    retrySafe: false,
    stage,
    error,
  });
  return incomplete({ applied: 'unknown', retrySafe: false, steps });
}

function boundedVerification(verification: ReadbackVerificationResult): ReadbackVerificationResult {
  return verification.message
    ? { ...verification, message: boundedText(verification.message) }
    : verification;
}

function artifactDriftReasons(
  reservation: Reservation,
  workbookXml: string,
  /** The first read: when given and the worksheet's window was hidden there, `hidden` is ignored on both sides. */
  firstReadXml?: string,
): string | undefined {
  const { targetState, worksheetXml } = reservation.artifact;
  // Desktop's delete only turns hidden -> visible; a new hide is another author's change.
  const options = {
    ignoreWindowHidden:
      firstReadXml !== undefined &&
      worksheetWindowsAllHidden(firstReadXml, targetState.worksheetName),
  };
  const comparison = compareTargetWorksheetState(
    firstReadXml === undefined
      ? targetState
      : captureTargetWorksheetState(firstReadXml, targetState.worksheetName, worksheetXml, options),
    workbookXml,
    worksheetXml,
    options,
  );
  return comparison.ok ? undefined : comparison.reasons.join(', ');
}

function removalNote(
  dashboardName: string,
  { phase, actionCount }: Removal,
  drifted: boolean,
): string | undefined {
  if (phase === 'hidden') return undefined;
  if (phase === 'sent') {
    return `The delete of the old dashboard "${dashboardName}" was sent, but Desktop did not confirm it. It may be gone, with the actions tied to it. Check the workbook; undo-redo-workbook with action undo restores them.`;
  }
  if (phase === 'ready') {
    return `The old dashboard "${dashboardName}" was removed and the new one may not have been applied. Check the workbook; undo-redo-workbook with action undo restores the old dashboard and its actions.`;
  }
  const removed = `The old dashboard "${dashboardName}" was removed${
    actionCount === undefined
      ? ', with the actions tied to it, and the new one was not applied.'
      : actionCount > 0
        ? `, with the ${actionCount} action${actionCount === 1 ? '' : 's'} tied to it, and the new one was not applied.`
        : ' and the new one was not applied.'
  }`;
  if (drifted) {
    // Undo reverses only the latest change, which here is the other author's edit.
    return `${removed} The workbook changed again after the removal, so undo-redo-workbook with action undo would first reverse that newer change. Check with the user before undoing.`;
  }
  return `${removed} Run undo-redo-workbook with action undo to restore ${actionCount === 0 ? 'it' : 'them'}.`;
}

function removalWarningLines(warnings: readonly ExecuteCommandWarning[]): string[] {
  return [
    ...warnings
      .slice(0, 3)
      .map(({ code, message }) =>
        boundedText(
          `Desktop reported a warning while removing the old dashboard - ${code}: ${message}`,
        ),
      ),
    ...(warnings.length > 3
      ? [
          `Desktop reported ${warnings.length - 3} more warning${warnings.length === 4 ? '' : 's'} while removing the old dashboard.`,
        ]
      : []),
  ];
}

function describeDesktopError(error: ExecuteCommandError): string {
  return new DesktopCommandExecutionError(error).getErrorText();
}

function isStoryboard(workbookXml: string, name: string): boolean {
  return [...workbookXml.matchAll(/<dashboard\b[^>]*>/g)].some(
    ([open]) =>
      /\btype=(['"])storyboard\1/.test(open) &&
      xmlNamesEqual(decodeXmlEntities(/\bname=(['"])(.*?)\1/.exec(open)?.[2] ?? ''), name),
  );
}

function describeLoadError(error: LoadWorkbookXmlFailure): string {
  if (error.type === 'execute-command-error') {
    return new DesktopCommandExecutionError(error.error).getErrorText();
  }
  return describeLoadWorkbookXmlError(error.error);
}

function isWorkbookDrift(error: LoadWorkbookXmlFailure): boolean {
  return error.type === 'load-workbook-xml-error' && error.error.type === 'workbook-drift';
}

function loadFailureStage(error: LoadWorkbookXmlFailure): string {
  return isWorkbookDrift(error) ? 'workbookDrift' : 'preDispatchApply';
}

function batchApplyOutcome(result: CallToolResult, executionStarted: boolean): BatchApplyOutcome {
  const content = result.content.find((item) => item.type === 'text');
  if (!content || content.type !== 'text') return 'refused';
  try {
    const payload = JSON.parse(content.text) as {
      applied?: AppliedState;
      steps?: Array<{ state?: string }>;
    };
    if (payload.applied === true) return 'succeeded';
    if (payload.applied === 'unknown') return 'unknown';
    if (payload.steps?.some((step) => step.state === 'aborted')) return 'aborted';
    if (payload.applied === false) return executionStarted ? 'failed' : 'refused';
  } catch {
    // Non-structured failures are refusals before a batch outcome exists.
  }
  return 'refused';
}

function incomplete(
  payload: RunDashboardBatchPayload,
): ReturnType<IncompleteOperationError<RunDashboardBatchPayload>['toErr']> {
  return new IncompleteOperationError(payload).toErr();
}

function boundedUnexpectedError(error: unknown): string {
  return boundedText(getExceptionMessage(error));
}

function boundedText(message: string): string {
  return message.length <= MAX_DYNAMIC_TEXT_LENGTH
    ? message
    : `${message.slice(0, MAX_DYNAMIC_TEXT_LENGTH - 3)}...`;
}

function firstDuplicate(values: readonly string[]): string | undefined {
  return values.find((value, index) => values.indexOf(value) !== index);
}

function firstCanonicalDuplicate(values: readonly string[]): string | undefined {
  return values.find(
    (value, index) => values.findIndex((candidate) => xmlNamesEqual(candidate, value)) !== index,
  );
}

function canonicalDifference(values: readonly string[], represented: readonly string[]): string[] {
  const difference: string[] = [];
  for (const value of values) {
    if (
      represented.some((candidate) => xmlNamesEqual(candidate, value)) ||
      difference.some((candidate) => xmlNamesEqual(candidate, value))
    ) {
      continue;
    }
    difference.push(value);
  }
  return difference;
}

function preflightInputFailure(
  steps: StepReceipt[],
  artifactIds: readonly string[],
  dashboardName: string,
  error: string,
  stage = 'inputValidation',
): ReturnType<IncompleteOperationError<RunDashboardBatchPayload>['toErr']> {
  const reason = 'Preflight failed before any writes.';
  appendSkippedArtifacts(steps, artifactIds, 0, reason);
  steps.push({
    index: artifactIds.length,
    operation: 'dashboard',
    dashboardName,
    state: 'failed',
    retrySafe: true,
    stage,
    error: boundedText(error),
  });
  return incomplete({ applied: false, retrySafe: true, steps });
}

function appendPreflightArtifactFailure(
  steps: StepReceipt[],
  artifactIds: readonly string[],
  failedIndex: number,
  dashboardName: string,
  error: string,
): void {
  const reason = 'Preflight failed before any writes.';
  appendSkippedArtifacts(steps, artifactIds, 0, reason);
  steps[failedIndex] = {
    index: failedIndex,
    operation: 'worksheet',
    artifactId: artifactIds[failedIndex]!,
    state: 'failed',
    retrySafe: true,
    error: boundedText(error),
  };
  appendSkippedCompose(steps, artifactIds.length, dashboardName, reason);
}

function appendAbortedBatch(
  steps: StepReceipt[],
  artifactIds: readonly string[],
  dashboardName: string,
): void {
  for (const [index, artifactId] of artifactIds.entries()) {
    steps.push({
      index,
      operation: 'worksheet',
      artifactId,
      state: 'aborted',
      retrySafe: true,
      reason: 'The request was aborted before the batch write started.',
    });
  }
  steps.push({
    index: artifactIds.length,
    operation: 'dashboard',
    dashboardName,
    state: 'aborted',
    retrySafe: true,
    reason: 'The request was aborted before the batch write started.',
  });
}

function appendSkippedArtifacts(
  steps: StepReceipt[],
  artifactIds: readonly string[],
  startIndex: number,
  reason: string,
): void {
  for (let index = startIndex; index < artifactIds.length; index += 1) {
    steps.push({
      index,
      operation: 'worksheet',
      artifactId: artifactIds[index]!,
      state: 'skipped',
      retrySafe: true,
      reason,
    });
  }
}

function appendSkippedCompose(
  steps: StepReceipt[],
  index: number,
  dashboardName: string,
  reason: string,
): void {
  steps.push({
    index,
    operation: 'dashboard',
    dashboardName,
    state: 'skipped',
    retrySafe: true,
    reason,
  });
}
