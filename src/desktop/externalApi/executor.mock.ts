import { Ok } from 'ts-results-es';

import { normalizeDashboardSizes } from '../validation/dashboardSize.js';
import type { ExecuteCommandResult } from './executorTypes.js';
import type { ExternalApiToolExecutor } from './externalApiToolExecutor.js';

/**
 * The executor's PUBLIC surface (keyof a class type only yields public members). Typing the
 * defaults against this keeps the factory honest: when the executor gains, loses, or
 * re-signs a public method, this file fails to compile instead of tests failing at runtime.
 */
type ExecutorPublicApi = { [K in keyof ExternalApiToolExecutor]: ExternalApiToolExecutor[K] };

/**
 * A fully typed test double for {@link ExternalApiToolExecutor}. Every public method is a
 * bare `vi.fn()` (returns undefined) so tests keep the existing semantics of stubbing only
 * what they use; pass `overrides` for the methods a test actually exercises.
 */
export function makeExecutorMock(
  overrides: Partial<ExternalApiToolExecutor> = {},
): ExternalApiToolExecutor {
  const defaults: ExecutorPublicApi = {
    start: vi.fn(),
    stop: vi.fn(),
    isAvailable: vi.fn(),
    desktopInstanceId: undefined,
    desktopApiVersion: undefined,
    health: vi.fn(),
    getRoot: vi.fn(),
    getApp: vi.fn(),
    getCapabilities: vi.fn(),
    listOperations: vi.fn(),
    getOperation: vi.fn(),
    getActiveDialogs: vi
      .fn<ExternalApiToolExecutor['getActiveDialogs']>()
      .mockResolvedValue(Ok({ dialogs: [], uiSnapshotAvailable: true, recentActions: [] })),
    captureAppScreenshot: vi.fn(),
    getDesktopState: vi.fn<ExternalApiToolExecutor['getDesktopState']>().mockResolvedValue(
      Ok({
        state: 'IDLE',
        uiSnapshotAvailable: true,
        activeActivities: [],
        blockingWindows: [],
        progressWindows: [],
      }),
    ),
    invokeDialogAction: vi
      .fn<ExternalApiToolExecutor['invokeDialogAction']>()
      .mockImplementation(async (request) =>
        Ok({
          outcome: 'failed',
          dialog: request.dialog,
          status: {
            sessionId: request.dialog.sessionId,
            revision: request.dialog.revision,
            requestId: request.requestId,
            state: 'failed',
            effect: 'none',
            code: 'dialog-session-inactive',
          },
          uiSnapshotAvailable: true,
          dialogs: [],
        }),
      ),
    getWorkbook: vi.fn(),
    listWorkbookExtensions: vi.fn(),
    listWorkspaceExtensions: vi.fn(),
    listWorksheets: vi.fn(),
    listDashboards: vi.fn(),
    listStoryboards: vi.fn(),
    listWorkbookDatasources: vi.fn(),
    getWorkbookDatasource: vi.fn(),
    getWorksheet: vi.fn(),
    getWorkbookDiagnostics: vi.fn(),
    getWorksheetDiagnostics: vi.fn(),
    getWorksheetShowMeOptions: vi.fn(),
    getDashboard: vi.fn(),
    getStoryboard: vi.fn(),
    getWorkbookDocument: vi.fn(),
    getDatasourceDocument: vi.fn(),
    getWorksheetDocument: vi.fn(),
    getDashboardDocument: vi.fn(),
    getStoryboardDocument: vi.fn(),
    getWorksheetSummaryData: vi.fn(),
    listWorksheetLogicalTables: vi.fn(),
    getWorksheetUnderlyingData: vi.fn(),
    listDatasourceLogicalTables: vi.fn(),
    getDatasourceLogicalTableData: vi.fn(),
    setStartPageVisibility: vi
      .fn<ExternalApiToolExecutor['setStartPageVisibility']>()
      .mockResolvedValue(Ok({ isStartPageVisible: false })),
    toggleDataSourcePage: vi.fn(),
    exportWorksheetImage: vi.fn(),
    exportDashboardImage: vi.fn(),
    exportStoryboardImage: vi.fn(),
    validateDatasourceCalculatedField: vi.fn(),
    validateWorkbookDocument: vi.fn(),
    applyWorkbookDocument: vi.fn(),
    applyDatasourceDocument: vi.fn(),
    applyWorksheetDocument: vi.fn(),
    applyDashboardDocument: vi.fn(),
    applyStoryboardDocument: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    openFile: vi.fn(),
    saveWorkbook: vi.fn(),
    closeWorkbook: vi.fn(),
    exportWorkbookAs: vi.fn(),
    refreshDatasourceData: vi.fn(),
    refreshDatasourceExtract: vi.fn(),
    addWorksheet: vi.fn(),
    addDashboard: vi.fn(),
    addStoryboard: vi.fn(),
    deleteSheet: vi.fn(),
    renameSheet: vi.fn(),
    sortWorksheet: vi.fn(),
    showMeWorksheet: vi.fn(),
    goToSheet: vi.fn(),
    pauseWorksheetAutoUpdates: vi.fn(),
    resumeWorksheetAutoUpdates: vi.fn(),
    refreshWorksheetNow: vi.fn(),
    reloadWorksheetExtension: vi.fn(),
    reloadDashboardExtensions: vi.fn(),
    reloadWorkspaceExtension: vi.fn(),
    refreshStoryboardNow: vi.fn(),
    refreshDashboardNow: vi.fn(),
    pauseDashboardAutoUpdates: vi.fn(),
    resumeDashboardAutoUpdates: vi.fn(),
  };
  return { ...defaults, ...overrides } as ExternalApiToolExecutor;
}

/** What the real executor sends and returns for a document apply: size-repaired XML plus `sizeRepairs`. */
export function simulateSizeRepair(xml: string): {
  sentXml: string;
  sizeRepairs?: ExecuteCommandResult['sizeRepairs'];
} {
  const repair = normalizeDashboardSizes(xml);
  return {
    sentXml: repair.xml,
    ...(repair.issues.length > 0 && { sizeRepairs: { xml: repair.xml, issues: repair.issues } }),
  };
}
