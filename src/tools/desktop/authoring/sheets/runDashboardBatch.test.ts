import { CallToolResult } from '@modelcontextprotocol/server';
import { Err, Ok } from 'ts-results-es';
import { z } from 'zod';

import * as episodeEvents from '../../../../desktop/episode-events.js';
import type {
  ApplyWorkbookDocumentOptions,
  ExternalApiToolExecutor,
} from '../../../../desktop/externalApi/executorTypes.js';
import { listWorkbookDashboards } from '../../../../desktop/metadata/dashboards.js';
import { captureTargetWorksheetState } from '../../../../desktop/metadata/targetWorksheetState.js';
import * as sessionResolution from '../../../../desktop/session/sessionResolution.js';
import {
  TemplateArtifactStore,
  type TemplateWorksheetArtifact,
} from '../../../../desktop/templates/templateArtifactStore.js';
import * as loggerModule from '../../../../logging/logger.js';
import {
  DesktopMcpServer,
  getDesktopToolListEntry,
  getModelFacingToolEntry,
} from '../../../../server.desktop.js';
import invariant from '../../../../utils/invariant.js';
import { Provider } from '../../../../utils/provider.js';
import { Tool } from '../../../tool.js';
import { getMockRequestHandlerExtra } from '../../toolContext.mock.js';
import * as composeDashboardCore from './composeDashboardCore.js';
import { getRunDashboardBatchTool } from './runDashboardBatch.js';

vi.mock('../../../../desktop/session/sessionResolution.js');
vi.mock('./composeDashboardCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./composeDashboardCore.js')>();
  return {
    ...actual,
    buildDashboardCandidateXml: vi.fn(actual.buildDashboardCandidateXml),
  };
});

const BATCH = {
  dashboardName: 'Executive Overview',
  existingWorksheetIds: ['Existing'],
  title: 'Executive Overview',
  layoutType: 'columns' as const,
};

const WORKBOOK_XML = renderedWorkbook(['Existing', 'Existing A', 'Existing B']);

beforeEach(() => {
  vi.spyOn(loggerModule, 'log').mockImplementation(() => {});
});

describe('runDashboardBatchTool', () => {
  it.each(['apply', 'readback'] as const)(
    'stops a session-fatal batch %s failure and finalizes artifact reservations',
    async (stage) => {
      const { executor } = statefulExecutor();
      const store = artifactStore(['a1']);
      const fatal = {
        type: 'command-failed' as const,
        error: { code: 'E71AE512', message: 'Internal Error', recoverable: false },
      };
      if (stage === 'apply') {
        vi.mocked(executor.applyWorkbookDocument).mockImplementationOnce(
          async (_xml, _signal, options) => {
            options?.onDispatch?.();
            return Err(fatal);
          },
        );
      } else {
        const original = vi.mocked(executor.getWorkbookDocument).getMockImplementation()!;
        vi.mocked(executor.getWorkbookDocument).mockImplementation(async (...args) =>
          vi.mocked(executor.applyWorkbookDocument).mock.calls.length > 0
            ? Err(fatal)
            : original(...args),
        );
      }
      const result = await callBatch(['a1'], { executor, store });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('restart Tableau Desktop');
      expect(JSON.stringify(result)).not.toContain('retrySafe');
      expect(executor.applyWorkbookDocument).toHaveBeenCalledOnce();
      expect(executor.goToSheet).not.toHaveBeenCalled();
      expect(store.reserve('a1', '12345')).toEqual({ ok: false, reason: 'consumed' });
    },
  );
  it('returns the fatal error without retry metadata when the batch workbook read is session-fatal', async () => {
    const { executor } = statefulExecutor();
    vi.mocked(executor.getWorkbookDocument).mockResolvedValueOnce(
      Err({
        type: 'command-failed',
        error: { code: 'E71AE512', message: 'Internal Error', recoverable: false },
      }),
    );
    const result = await callBatch(['a1'], { executor });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result);
    expect(text).toContain('restart Tableau Desktop');
    expect(text).not.toContain('retrySafe');
    expect(result.structuredContent).toBeUndefined();
    expect(executor.getWorkbookDocument).toHaveBeenCalledOnce();
    expect(executor.applyWorkbookDocument).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sessionResolution.resolveSession).mockReturnValue(Ok('12345'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes a typed flat queue contract with explicit chart and KPI order', async () => {
    const tool = getRunDashboardBatchTool(new DesktopMcpServer());
    const schema = z.object(await Provider.from(tool.paramsSchema));

    expect(
      schema.safeParse({ session: '12345', artifactIds: ['a1', 'a2'], ...BATCH }).success,
    ).toBe(true);
    expect(schema.safeParse({ session: '12345', ...BATCH, replaceExisting: true }).success).toBe(
      true,
    );
    expect(
      schema.safeParse({
        session: '12345',
        artifactIds: ['a1', 'a2'],
        dashboardName: BATCH.dashboardName,
        layoutType: 'executive-summary',
        kpiWorksheetIds: ['New A'],
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ session: '12345', ...BATCH }).success).toBe(true);
    expect(
      schema.safeParse({ session: '12345', artifactIds: Array(7).fill('a'), ...BATCH }).success,
    ).toBe(true);
    expect(
      schema.safeParse({ session: '12345', artifactIds: Array(8).fill('a'), ...BATCH }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ session: '12345', ...BATCH, existingWorksheetIds: Array(7).fill('a') })
        .success,
    ).toBe(true);
    expect(
      schema.safeParse({ session: '12345', ...BATCH, existingWorksheetIds: Array(8).fill('a') })
        .success,
    ).toBe(false);
    expect(schema.safeParse({ session: '12345', ...BATCH, existingWorksheetIds: [] }).success).toBe(
      true,
    );
    expect(schema.safeParse({ session: '12345', ...BATCH, kpiWorksheetIds: [] }).success).toBe(
      true,
    );
    expect(
      schema.safeParse({ session: '12345', ...BATCH, kpiWorksheetIds: Array(6).fill('a') }).success,
    ).toBe(false);
    const tooLong = 'x'.repeat(256);
    expect(schema.safeParse({ ...BATCH, artifactIds: [tooLong] }).success).toBe(false);
    expect(schema.safeParse({ ...BATCH, dashboardName: tooLong }).success).toBe(false);
    expect(schema.safeParse({ ...BATCH, existingWorksheetIds: [tooLong] }).success).toBe(false);
    expect(schema.safeParse({ ...BATCH, title: tooLong }).success).toBe(false);

    const entry = await getDesktopToolListEntry(tool);
    expect(entry.title).toBe('Dashboard');
    expect(entry.description).toBe(
      'Apply staged worksheets and compose live KPI/chart sheets into one dashboard.',
    );
    expect(entry.inputSchema).toMatchObject({
      properties: {
        session: {
          type: 'string',
          maxLength: 64,
          description: 'Session ID; omit if pinned or unique.',
        },
        artifactIds: { type: 'array', items: { type: 'string' } },
        dashboardName: { type: 'string' },
        existingWorksheetIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Live non-KPI chart worksheet ids in dashboard order.',
        },
        title: { type: 'string' },
        layoutType: {
          type: 'string',
          description: 'Dashboard layout; executive-summary uses KPI and chart roles.',
        },
        gridColumns: { type: 'integer' },
        kpiWorksheetIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'KPI worksheet or artifact ids in display order from left to right.',
        },
        replaceExisting: { type: 'boolean' },
      },
      required: expect.arrayContaining(['dashboardName']),
    });
    expect(entry.inputSchema.required).not.toContain('existingWorksheetIds');
    expect(entry.inputSchema.required).not.toContain('replaceExisting');
    expect(entry.inputSchema.properties).not.toHaveProperty('tasks');
    expect(entry._meta).toEqual({ 'anthropic/alwaysLoad': true });
    expect(JSON.stringify(getModelFacingToolEntry(entry)).length).toBe(1_268);
  });

  it('records bounded success telemetry without workbook identifiers', async () => {
    const emitSpy = vi.spyOn(episodeEvents, 'emitEpisodeEvent').mockResolvedValue();

    const result = await callBatch(['a1']);

    expect(result.isError).toBe(false);
    const event = emitSpy.mock.calls
      .map(([, value]) => value)
      .find((value) => value.type === 'batch_apply');
    expect(event).toMatchObject({
      type: 'batch_apply',
      session_id: '12345',
      artifact_count: 1,
      existing_worksheet_count: 1,
      duration_ms: expect.any(Number),
      outcome: 'succeeded',
    });
    expect(event).not.toHaveProperty('dashboardName');
    expect(event).not.toHaveProperty('artifactIds');
    expect(event).not.toHaveProperty('worksheetNames');
  });

  it('returns without waiting for the telemetry sink', async () => {
    const emitSpy = vi
      .spyOn(episodeEvents, 'emitEpisodeEvent')
      .mockImplementation(() => new Promise(() => undefined));

    try {
      const result = await Promise.race([
        callBatch(['a1']),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('batch waited for telemetry')), 100),
        ),
      ]);

      expect(result.isError).toBe(false);
    } finally {
      emitSpy.mockRestore();
    }
  });

  it('records duplicate and unavailable artifacts as refused', async () => {
    const emitSpy = vi.spyOn(episodeEvents, 'emitEpisodeEvent').mockResolvedValue();
    await callBatch(['a1', 'a1'], { store: artifactStore(['a1']) });
    await callBatch(['a1', 'missing'], { store: artifactStore(['a1']) });

    const outcomes = emitSpy.mock.calls
      .map(([, value]) => value)
      .filter((value) => value.type === 'batch_apply')
      .map((value) => value.outcome);
    expect(outcomes).toEqual(['refused', 'refused']);
  });

  it('records abort before dispatch and releases every reservation', async () => {
    const emitSpy = vi.spyOn(episodeEvents, 'emitEpisodeEvent').mockResolvedValue();
    const store = artifactStore(['a1', 'a2']);
    const release = vi.spyOn(store, 'release');
    const controller = new AbortController();
    controller.abort();
    const harness = statefulExecutor();

    const result = await callBatch(['a1', 'a2'], {
      store,
      signal: controller.signal,
      executor: harness.executor,
    });

    expect(bodyOf(result)).toMatchObject({ applied: false, retrySafe: true });
    expect(harness.posts).toHaveLength(0);
    expect(release).toHaveBeenCalledTimes(2);
    const event = emitSpy.mock.calls
      .map(([, value]) => value)
      .find((value) => value.type === 'batch_apply');
    expect(event).toMatchObject({ outcome: 'aborted' });
  });

  it('records ambiguous dispatch as unknown', async () => {
    const emitSpy = vi.spyOn(episodeEvents, 'emitEpisodeEvent').mockResolvedValue();
    const harness = statefulExecutor({ failAfterDispatch: true });

    const result = await callBatch(['a1'], { executor: harness.executor });

    expect(bodyOf(result)).toMatchObject({ applied: 'unknown', retrySafe: false });
    const event = emitSpy.mock.calls
      .map(([, value]) => value)
      .find((value) => value.type === 'batch_apply');
    expect(event).toMatchObject({ outcome: 'unknown' });
  });

  it('reserves every artifact before validation and releases all when a later one fails', async () => {
    const store = artifactStore(['a1', 'a2'], {
      worksheetXmls: {
        a2: '<worksheet name="New B"><table><view><filter column="[DS].[none:Category:nk]"><groupfilter function="end" count="0"/></filter></view></table></worksheet>',
      },
    });
    const reserve = vi.spyOn(store, 'reserve');
    const release = vi.spyOn(store, 'release');
    const harness = statefulExecutor();

    const result = await callBatch(['a1', 'a2'], { store, executor: harness.executor });

    expect(bodyOf(result)).toMatchObject({ applied: false, retrySafe: true });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
    expect(harness.posts).toHaveLength(0);
  });

  it('rejects duplicate ids before reserving', async () => {
    const store = artifactStore(['a1']);
    const reserve = vi.spyOn(store, 'reserve');

    const result = await callBatch(['a1', 'a1'], { store });

    expect(bodyOf(result)).toMatchObject({ applied: false, retrySafe: true });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('rejects session and Desktop instance mismatches before writing', async () => {
    const sessionMismatch = await callBatch(['a1'], {
      store: artifactStore(['a1'], { sessionId: 'other-session' }),
    });
    const instanceHarness = statefulExecutor();
    const instanceMismatch = await callBatch(['a1'], {
      store: artifactStore(['a1'], { instanceId: 'other-instance' }),
      executor: instanceHarness.executor,
    });

    expect(bodyOf(sessionMismatch)).toMatchObject({ applied: false, retrySafe: true });
    expect(bodyOf(instanceMismatch)).toMatchObject({ applied: false, retrySafe: true });
    expect(instanceHarness.posts).toHaveLength(0);
  });

  it('rejects stale artifact target state before writing', async () => {
    const staleXml = WORKBOOK_XML.replace(
      '</worksheets>',
      '<worksheet name="New A"><table/></worksheet></worksheets>',
    ).replace('</windows>', '<window class="worksheet" name="New A"/></windows>');
    const harness = statefulExecutor({ initialXml: staleXml });

    const result = await callBatch(['a1'], { executor: harness.executor });

    expect(bodyOf(result)).toMatchObject({ applied: false, retrySafe: true });
    expect(harness.posts).toHaveLength(0);
  });

  it('reports a workbook change detected immediately before the batch write', async () => {
    const harness = statefulExecutor({ driftBeforeApply: true });

    const result = await callBatch(['a1'], { executor: harness.executor });

    expect(bodyOf(result)).toMatchObject({
      applied: false,
      retrySafe: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          operation: 'dashboard',
          stage: 'workbookDrift',
          error: 'The workbook changed before the authoring write.',
        }),
      ]),
    });
    expect(harness.posts).toHaveLength(0);
  });

  it('rejects missing existing worksheets before writing', async () => {
    const missing = await callBatch([], { existingWorksheetIds: ['Missing'] });

    expect(bodyOf(missing)).toMatchObject({ applied: false, retrySafe: true });
  });

  it('adds an existing empty worksheet and reports an advisory warning', async () => {
    const unrenderedXml = WORKBOOK_XML.replace(
      '</worksheets>',
      '<worksheet name="Empty"><table/></worksheet></worksheets>',
    ).replace('</windows>', '<window class="worksheet" name="Empty"/></windows>');
    const harness = statefulExecutor({ initialXml: unrenderedXml });

    const result = await callBatch([], {
      existingWorksheetIds: ['Empty'],
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(harness.posts).toHaveLength(1);
    expect(bodyOf(result)).toMatchObject({
      steps: [
        expect.objectContaining({
          operation: 'dashboard',
          worksheetNames: ['Empty'],
          warnings: [
            'Worksheet "Empty" is empty and will display as an empty tile on the dashboard.',
          ],
        }),
      ],
    });
  });

  it('rejects canonical worksheet collisions, dashboard collisions, and more than seven sheets', async () => {
    const canonical = await callBatch(['a1'], {
      store: artifactStore(['a1'], { titles: { a1: 'Existi&#110;g' } }),
    });
    const dashboard = await callBatch(['a1'], {
      store: artifactStore(['a1'], { titles: { a1: 'Executive Overview' } }),
    });
    const tooMany = await callBatch(['a1'], {
      existingWorksheetIds: ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7'],
      executor: statefulExecutor({
        initialXml: renderedWorkbook(['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7']),
      }).executor,
    });

    expect(bodyOf(canonical)).toMatchObject({ applied: false, retrySafe: true });
    expect(bodyOf(dashboard)).toMatchObject({ applied: false, retrySafe: true });
    expect(bodyOf(tooMany)).toMatchObject({ applied: false, retrySafe: true });
  });

  it('supports compose-only with existing rendered worksheets', async () => {
    const harness = statefulExecutor();

    const result = await callBatch([], {
      existingWorksheetIds: ['Existing A', 'Existing B'],
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(harness.posts).toHaveLength(1);
    expect(bodyOf(result)).toMatchObject({
      applied: true,
      steps: [
        {
          operation: 'dashboard',
          worksheetNames: ['Existing A', 'Existing B'],
          state: 'applied',
        },
      ],
    });
  });

  it('resolves worksheet ids, KPI artifact ids, and returns the composed ids', async () => {
    const idA = '{AAAAAAAA-0000-0000-0000-000000000001}';
    const idB = '{BBBBBBBB-0000-0000-0000-000000000002}';
    const idNew = '{CCCCCCCC-0000-0000-0000-000000000003}';
    const harness = statefulExecutor({
      initialXml: WORKBOOK_XML.replace(
        '<worksheet name="Existing A">',
        `<worksheet name="Existing A"><simple-id uuid="${idA}"/>`,
      ).replace(
        '<worksheet name="Existing B">',
        `<worksheet name="Existing B"><simple-id uuid="${idB}"/>`,
      ),
    });

    const result = await callBatch(['a1'], {
      store: artifactStore(['a1'], {
        worksheetXmls: {
          a1: `<worksheet name="New A"><simple-id uuid="${idNew}"/><table><rows>New A</rows></table></worksheet>`,
        },
      }),
      existingWorksheetIds: [idB, idA],
      layoutType: 'executive-summary',
      kpiWorksheetIds: ['a1'],
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(harness.posts[0]).toContain('h="12000" id="11" name="New A" w="100000" x="0" y="6000"');
    expect(bodyOf(result).steps).toMatchObject([
      { operation: 'worksheet', artifactId: 'a1', worksheetId: idNew },
      {
        operation: 'dashboard',
        dashboardId: expect.stringMatching(/^\{[0-9A-F-]{36}\}$/),
        worksheetNames: ['Existing B', 'Existing A', 'New A'],
        worksheetIds: [idB, idA, idNew],
      },
    ]);
  });

  it('composes an executive summary with KPI worksheets above analytical views', async () => {
    const harness = statefulExecutor();

    const result = await callBatch([], {
      existingWorksheetIds: ['Existing A', 'Existing B'],
      layoutType: 'executive-summary',
      kpiWorksheetIds: ['Existing A'],
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toContain(
      'h="12000" id="11" name="Existing A" w="100000" x="0" y="6000"',
    );
    expect(harness.posts[0]).toContain(
      'h="82000" id="12" name="Existing B" w="100000" x="0" y="18000"',
    );
  });

  it('resolves live KPI role references without duplicating them in existingWorksheetIds', async () => {
    const chartNames = ['Trend', 'Top Products', 'Regional Sales', 'Customer Mix'];
    const kpiNames = ['Total Sales', 'Total Profit', 'Total Quantity'];
    const harness = statefulExecutor({
      initialXml: renderedWorkbook([
        'Customer Mix',
        'Total Quantity',
        'Regional Sales',
        'Total Sales',
        'Top Products',
        'Total Profit',
        'Trend',
      ]),
    });

    const result = await callBatch([], {
      existingWorksheetIds: chartNames,
      layoutType: 'executive-summary',
      kpiWorksheetIds: kpiNames,
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(harness.posts).toHaveLength(1);
    expect(bodyOf(result)).toMatchObject({
      applied: true,
      steps: [
        expect.objectContaining({
          operation: 'dashboard',
          worksheetNames: [...chartNames, ...kpiNames],
        }),
      ],
    });
    const posted = harness.posts[0]!.slice(harness.posts[0]!.indexOf('<dashboards>'));
    expect(posted.indexOf('name="Total Sales"')).toBeLessThan(
      posted.indexOf('name="Total Profit"'),
    );
    expect(posted.indexOf('name="Total Profit"')).toBeLessThan(
      posted.indexOf('name="Total Quantity"'),
    );
    expect(posted.indexOf('name="Trend"')).toBeLessThan(posted.indexOf('name="Top Products"'));
    expect(posted.indexOf('name="Top Products"')).toBeLessThan(
      posted.indexOf('name="Regional Sales"'),
    );
    expect(posted.indexOf('name="Regional Sales"')).toBeLessThan(
      posted.indexOf('name="Customer Mix"'),
    );
  });

  it('unions a KPI role represented in both inputs only once', async () => {
    const harness = statefulExecutor();

    const result = await callBatch([], {
      existingWorksheetIds: ['Existing A', 'Existing B'],
      layoutType: 'executive-summary',
      kpiWorksheetIds: ['Existing A'],
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(bodyOf(result)).toMatchObject({
      applied: true,
      steps: [expect.objectContaining({ worksheetNames: ['Existing A', 'Existing B'] })],
    });
  });

  it('resolves KPI roles against artifact worksheet titles before the single write', async () => {
    const harness = statefulExecutor();

    const result = await callBatch(['a1', 'a2'], {
      existingWorksheetIds: [],
      layoutType: 'executive-summary',
      kpiWorksheetIds: ['New A'],
      executor: harness.executor,
    });

    expect(result.isError).toBe(false);
    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toContain('h="12000" id="11" name="New A" w="100000" x="0" y="6000"');
    expect(harness.posts[0]).toContain('h="82000" id="12" name="New B" w="100000" x="0" y="18000"');
  });

  it('rejects unknown KPI names and conflicting free-form layout controls before writing', async () => {
    const missingHarness = statefulExecutor();
    const missing = await callBatch([], {
      existingWorksheetIds: ['Existing A', 'Existing B'],
      layoutType: 'executive-summary',
      kpiWorksheetIds: ['Missing KPI'],
      executor: missingHarness.executor,
    });
    const conflictHarness = statefulExecutor();
    const conflict = await callBatch([], {
      existingWorksheetIds: ['Existing A', 'Existing B'],
      layoutType: 'executive-summary',
      kpiWorksheetIds: ['Existing A'],
      gridColumns: 2,
      executor: conflictHarness.executor,
    });

    expect(bodyOf(missing)).toMatchObject({
      applied: false,
      retrySafe: true,
      steps: [
        expect.objectContaining({
          stage: 'kpiWorksheet',
          error:
            'Missing live KPI worksheet(s): "Missing KPI". Create or render each KPI worksheet, or correct kpiWorksheetIds; then retry with the same executive-summary layout.',
        }),
      ],
    });
    expect(bodyOf(conflict)).toMatchObject({ applied: false, retrySafe: true });
    expect(missingHarness.posts).toHaveLength(0);
    expect(conflictHarness.posts).toHaveLength(0);
  });

  it('rejects more than seven explicit worksheets before reading the workbook', async () => {
    const artifactIds = ['a1', 'a2', 'a3', 'a4'];
    const harness = statefulExecutor();

    const result = await callBatch(artifactIds, {
      store: artifactStore(artifactIds),
      existingWorksheetIds: ['Existing A', 'Existing B', 'Existing C', 'Existing D'],
      executor: harness.executor,
    });

    expect(bodyOf(result)).toMatchObject({
      applied: false,
      retrySafe: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          stage: 'inputValidation',
          error: 'A dashboard batch requires 1-7 combined worksheets, including KPI roles.',
        }),
      ]),
    });
    expect(harness.executor.getWorkbookDocument).not.toHaveBeenCalled();
  });

  it('counts implicit KPI role references toward the seven-worksheet batch limit', async () => {
    const names = [
      'Chart 1',
      'Chart 2',
      'Chart 3',
      'Chart 4',
      'Chart 5',
      'KPI 1',
      'KPI 2',
      'KPI 3',
    ];
    const harness = statefulExecutor({ initialXml: renderedWorkbook(names) });

    const result = await callBatch([], {
      existingWorksheetIds: names.slice(0, 5),
      layoutType: 'executive-summary',
      kpiWorksheetIds: names.slice(5),
      executor: harness.executor,
    });

    expect(bodyOf(result)).toMatchObject({
      applied: false,
      retrySafe: true,
      steps: [
        expect.objectContaining({
          stage: 'inputValidation',
          error: 'A dashboard batch requires 1-7 combined worksheets, including KPI roles.',
        }),
      ],
    });
    expect(harness.posts).toHaveLength(0);
  });

  it.each([
    {
      name: 'a missing KPI list',
      worksheetNames: ['Existing A', 'Existing B'],
      kpiWorksheetIds: undefined,
      error: 'layoutType "executive-summary" requires at least one kpiWorksheetIds entry.',
    },
    {
      name: 'duplicate KPI names',
      worksheetNames: ['Existing A', 'Existing B'],
      kpiWorksheetIds: ['Existing A', 'Existing A'],
      error: 'Duplicate kpiWorksheetIds entries for worksheet(s): "Existing A".',
    },
    {
      name: 'only KPI worksheets',
      worksheetNames: ['Existing A', 'Existing B'],
      kpiWorksheetIds: ['Existing A', 'Existing B'],
      error: 'layoutType "executive-summary" requires at least one non-KPI worksheet.',
    },
  ])('rejects $name before writing', async ({ worksheetNames, kpiWorksheetIds, error }) => {
    const harness = statefulExecutor();

    const result = await callBatch([], {
      existingWorksheetIds: worksheetNames,
      layoutType: 'executive-summary',
      kpiWorksheetIds,
      executor: harness.executor,
    });

    expect(bodyOf(result)).toMatchObject({
      applied: false,
      retrySafe: true,
      steps: [expect.objectContaining({ stage: 'inputValidation', error })],
    });
    expect(harness.posts).toHaveLength(0);
  });

  it.each(['rows', 'auto-grid'] as const)(
    'treats an empty KPI list like an absent one for %s',
    async (layoutType) => {
      const absent = statefulExecutor();
      const empty = statefulExecutor();
      const options = { existingWorksheetIds: ['Existing A', 'Existing B'], layoutType };

      const composeRequests = (): unknown[] =>
        vi
          .mocked(composeDashboardCore.buildDashboardCandidateXml)
          .mock.calls.map(([request]) => request.layout);
      const absentResult = await callBatch([], { ...options, executor: absent.executor });
      const absentRequests = composeRequests();
      vi.mocked(composeDashboardCore.buildDashboardCandidateXml).mockClear();
      const emptyResult = await callBatch([], {
        ...options,
        kpiWorksheetIds: [],
        executor: empty.executor,
      });

      expect(emptyResult.isError).toBe(false);
      expect(withoutDashboardId(bodyOf(emptyResult))).toEqual(
        withoutDashboardId(bodyOf(absentResult)),
      );
      expect(empty.posts).toHaveLength(1);
      expect(composeRequests()).toEqual(absentRequests);
      expect(absentRequests).toEqual([{ layoutType }]);
      expect(empty.posts.map(stripUuids)).toEqual(absent.posts.map(stripUuids));
    },
  );

  it('logs an empty KPI list like an absent one', async () => {
    const notify = vi.spyOn(Tool.prototype, 'notifyInvocation').mockImplementation(() => {});
    const loggedArgs = async (kpiWorksheetIds?: string[]): Promise<unknown> => {
      notify.mockClear();
      await callBatch([], {
        existingWorksheetIds: ['Existing A', 'Existing B'],
        layoutType: 'rows',
        kpiWorksheetIds,
      });
      return notify.mock.calls[0]?.[0].args;
    };

    const absentArgs = await loggedArgs(undefined);
    expect(absentArgs).toBeDefined();
    expect(await loggedArgs([])).toEqual(absentArgs);
    notify.mockRestore();
  });

  it.each([
    {
      name: 'chart worksheets',
      worksheetNames: ['Existing A', 'Existing B'],
      error: 'layoutType "executive-summary" requires at least one kpiWorksheetIds entry.',
    },
    {
      name: 'no worksheets',
      worksheetNames: [],
      error: 'A dashboard batch requires 1-7 combined worksheets, including KPI roles.',
    },
  ])('rejects an empty KPI list for executive-summary with $name', async (c) => {
    const harness = statefulExecutor();

    const result = await callBatch([], {
      existingWorksheetIds: c.worksheetNames,
      layoutType: 'executive-summary',
      kpiWorksheetIds: [],
      executor: harness.executor,
    });

    expect(bodyOf(result)).toMatchObject({
      applied: false,
      retrySafe: true,
      steps: [expect.objectContaining({ stage: 'inputValidation', error: c.error })],
    });
    expect(harness.posts).toHaveLength(0);
  });

  it('returns unknown when Tableau changes Top-N semantics on a composed live worksheet', async () => {
    vi.useFakeTimers();
    const harness = statefulExecutor({
      initialXml: rankedWorkbook(),
      readbackTransform: (xml) =>
        xml.replace('function="end" count="10"', 'function="end" count="50"'),
    });

    const resultPromise = callBatch([], {
      existingWorksheetIds: ['Top Products'],
      executor: harness.executor,
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(bodyOf(result)).toMatchObject({
      applied: 'unknown',
      retrySafe: false,
      steps: [
        expect.objectContaining({
          operation: 'dashboard',
          stage: 'readbackVerification',
          error: expect.stringContaining('Top Products'),
        }),
      ],
    });
    expect(JSON.stringify(bodyOf(result))).toContain('filter');
  });

  describe('same-field shelf reorder readback (W-24366132)', () => {
    const ROWS = '<rows>[Sample - Superstore].[sum:A:qk] + [Sample - Superstore].[sum:B:qk]</rows>';
    const SWAPPED =
      '<rows>[Sample - Superstore].[sum:B:qk] + [Sample - Superstore].[sum:A:qk]</rows>';
    const worksheetXmls = { a1: `<worksheet name="New A"><table>${ROWS}</table></worksheet>` };

    it('keeps polling past a transient reordered read and reports a passed worksheet', async () => {
      vi.useFakeTimers();
      let reads = 0;
      const harness = statefulExecutor({
        readbackTransform: (xml) => (reads++ < 2 ? xml.replace(ROWS, SWAPPED) : xml),
      });

      const resultPromise = callBatch(['a1'], {
        store: artifactStore(['a1'], { worksheetXmls }),
        existingWorksheetIds: [],
        executor: harness.executor,
      });
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(bodyOf(result)).toMatchObject({
        applied: true,
        steps: expect.arrayContaining([
          expect.objectContaining({
            operation: 'worksheet',
            verification: { ok: true, status: 'passed' },
          }),
        ]),
      });
      expect(reads).toBeGreaterThan(2);
    });

    it('accepts a persistent reorder as a warning after the poll budget', async () => {
      vi.useFakeTimers();
      const harness = statefulExecutor({ readbackTransform: (xml) => xml.replace(ROWS, SWAPPED) });

      const resultPromise = callBatch(['a1'], {
        store: artifactStore(['a1'], { worksheetXmls }),
        existingWorksheetIds: [],
        executor: harness.executor,
      });
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(bodyOf(result)).toMatchObject({
        applied: true,
        steps: expect.arrayContaining([
          expect.objectContaining({
            operation: 'worksheet',
            verification: expect.objectContaining({ status: 'warning' }),
          }),
        ]),
      });
    });
  });

  it('keeps seven-artifact warning and failure receipts below the SDK truncation limit', async () => {
    const ids = Array.from({ length: 7 }, (_, index) => `${index}-${'i'.repeat(250)}`);
    const titles = Object.fromEntries(ids.map((id, index) => [id, `${index}-${'t'.repeat(250)}`]));
    const warningXmls = Object.fromEntries(
      ids.map((id) => [
        id,
        `<worksheet name="${titles[id]}"><table><shelf-sort-v2 direction="ASC"/></table></worksheet>`,
      ]),
    );
    const warningHarness = statefulExecutor({
      readbackTransform: (xml) => xml.replace(/<shelf-sort-v2[^>]*\/>/g, ''),
    });
    const warningResult = await callBatch(ids, {
      store: artifactStore(ids, { titles, worksheetXmls: warningXmls }),
      existingWorksheetIds: [],
      executor: warningHarness.executor,
    });

    expect(warningResult.isError).toBe(false);
    expect(JSON.stringify(bodyOf(warningResult)).length).toBeLessThanOrEqual(8 * 1024);

    vi.useFakeTimers();
    const failedXmls = Object.fromEntries(
      ids.map((id) => [
        id,
        `<worksheet name="${titles[id]}"><table><panes><pane><mark class="Bar"/></pane></panes></table></worksheet>`,
      ]),
    );
    const failureHarness = statefulExecutor({
      readbackTransform: (xml) => xml.replace(/<mark class="Bar"/g, '<mark class="Circle"'),
    });
    const failurePromise = callBatch(ids, {
      store: artifactStore(ids, { titles, worksheetXmls: failedXmls }),
      existingWorksheetIds: [],
      executor: failureHarness.executor,
    });
    await vi.runAllTimersAsync();
    const failureResult = await failurePromise;

    expect(bodyOf(failureResult)).toMatchObject({ applied: 'unknown', retrySafe: false });
    expect(JSON.stringify(bodyOf(failureResult)).length).toBeLessThanOrEqual(8 * 1024);
  });
});

async function callBatch(
  artifactIds: string[],
  options: {
    store?: TemplateArtifactStore;
    signal?: AbortSignal;
    executor?: ExternalApiToolExecutor;
    existingWorksheetIds?: string[];
    kpiWorksheetIds?: string[];
    layoutType?: 'auto-grid' | 'rows' | 'columns' | 'executive-summary';
    gridColumns?: number;
  } = {},
): Promise<CallToolResult> {
  const tool = getRunDashboardBatchTool(new DesktopMcpServer(), {
    store: options.store ?? artifactStore(artifactIds),
  });
  const callback = await Provider.from(tool.callback);
  return await callback(
    {
      session: '12345',
      artifactIds,
      ...BATCH,
      gridColumns: options.gridColumns,
      layoutType: options.layoutType ?? BATCH.layoutType,
      kpiWorksheetIds: options.kpiWorksheetIds,
      replaceExisting: false,
      ...(options.existingWorksheetIds !== undefined
        ? { existingWorksheetIds: options.existingWorksheetIds }
        : {}),
    },
    {
      ...getMockRequestHandlerExtra(),
      signal: options.signal ?? new AbortController().signal,
      getExecutor: vi.fn().mockResolvedValue(options.executor ?? statefulExecutor().executor),
    },
  );
}

function statefulExecutor({
  initialXml = WORKBOOK_XML,
  failAfterDispatch = false,
  driftBeforeApply = false,
  readbackTransform,
}: {
  initialXml?: string;
  failAfterDispatch?: boolean;
  driftBeforeApply?: boolean;
  readbackTransform?: (xml: string) => string;
} = {}): { executor: ExternalApiToolExecutor; posts: string[] } {
  let current = initialXml;
  let readCount = 0;
  const posts: string[] = [];
  const executor = {
    getWorkbookDocument: vi.fn(async () => {
      const xml =
        driftBeforeApply && readCount++ > 0
          ? current.replace('<workbook>', '<workbook changed="true">')
          : posts.length > 0 && readbackTransform
            ? readbackTransform(current)
            : current;
      return Ok({
        xml,
        applicationVersion: undefined,
        xsdPayloadVersion: undefined,
        instanceId: 'inst-live',
      });
    }),
    applyWorkbookDocument: vi.fn(
      async (xml: string, _signal: AbortSignal, options?: ApplyWorkbookDocumentOptions) => {
        options?.onDispatch?.();
        posts.push(xml);
        if (failAfterDispatch) {
          return Err({ type: 'command-timed-out' as const, error: 'timed out' });
        }
        current = xml;
        return Ok({ command_id: 'apply-1', status: 'completed' as const, submitted_at: 'now' });
      },
    ),
    getWorkbook: vi.fn(async () =>
      Ok({
        title: 'Workbook',
        unsavedChanges: false,
        dashboards: listWorkbookDashboards(current).map((name) => ({
          id: `id-${name}`,
          name,
          hidden: false,
        })),
      }),
    ),
    goToSheet: vi.fn(async () =>
      Ok({ command_id: 'goto-1', status: 'completed' as const, submitted_at: 'now' }),
    ),
  } as unknown as ExternalApiToolExecutor;
  return { executor, posts };
}

function artifactStore(
  artifactIds: string[],
  options: {
    sessionId?: string;
    instanceId?: string;
    titles?: Record<string, string>;
    worksheetXmls?: Record<string, string>;
  } = {},
): TemplateArtifactStore {
  const store = new TemplateArtifactStore();
  for (const artifactId of artifactIds) {
    const title = options.titles?.[artifactId] ?? artifactTitle(artifactId);
    const worksheetXml =
      options.worksheetXmls?.[artifactId] ?? `<worksheet name="${title}"><table/></worksheet>`;
    store.put({
      id: artifactId,
      sessionId: options.sessionId ?? '12345',
      instanceId: options.instanceId ?? 'inst-live',
      templateName: 'test-template',
      templateSourceHash: 'source-hash',
      title,
      datasource: 'target.ds',
      fieldMapping: {},
      worksheetXml,
      windowXml: `<window class="worksheet" name="${title}"/>`,
      targetState: captureTargetWorksheetState(WORKBOOK_XML, title, worksheetXml),
    } satisfies TemplateWorksheetArtifact);
  }
  return store;
}

function artifactTitle(artifactId: string): string {
  if (artifactId === 'a1') return 'New A';
  if (artifactId === 'a2') return 'New B';
  return `New ${artifactId}`;
}

// Non-empty `<rows>` text is enough for worksheetRenderState's `worksheetDocumentState` to
// classify a `<table>` as rendered rather than blank (mirrors the fixture fix in
// composeDashboardCore.test.ts's PRISTINE). These names represent worksheets meant to already be
// live and rendered in the workbook; tests that need an unrendered worksheet build their own
// blank `<table/>` fixture directly rather than going through this helper.
function renderedWorkbook(names: string[]): string {
  return `<?xml version="1.0"?><workbook><worksheets>${names
    .map((name) => `<worksheet name="${name}"><table><rows>${name}</rows></table></worksheet>`)
    .join('')}</worksheets><windows>${names
    .map((name) => `<window class="worksheet" name="${name}"/>`)
    .join('')}</windows></workbook>`;
}

function rankedWorkbook(): string {
  const column = '[Sample - Superstore].[none:Product Name:nk]';
  const level = '[none:Product Name:nk]';
  const sales = '[Sample - Superstore].[sum:Sales:qk]';
  return `<?xml version="1.0"?><workbook><worksheets>
    <worksheet name="Top Products"><table><view>
      <datasource-dependencies datasource="Sample - Superstore">
        <column-instance column="[Product Name]" derivation="None" name="${level}" pivot="key" type="nominal"/>
        <column-instance column="[Sales]" derivation="Sum" name="[sum:Sales:qk]" pivot="key" type="quantitative"/>
      </datasource-dependencies>
      <filter class="categorical" column="${column}">
        <groupfilter function="end" count="10" end="top" units="records">
          <groupfilter function="order" direction="DESC" expression="SUM([Sales])">
            <groupfilter function="level-members" level="${level}"/>
          </groupfilter>
        </groupfilter>
      </filter>
      <computed-sort column="${column}" direction="DESC" using="${sales}"/>
      <slices><column>${column}</column></slices>
    </view><panes><pane><mark class="Bar"/></pane></panes>
    <rows>${column}</rows><cols>${sales}</cols></table></worksheet>
  </worksheets><windows><window class="worksheet" name="Top Products"/></windows></workbook>`;
}

function stripUuids(xml: string): string {
  return xml.replace(/uuid="\{[0-9A-F-]+\}"/g, 'uuid=""');
}

function bodyOf(result: CallToolResult): Record<string, any> {
  invariant(result.content[0]?.type === 'text');
  return JSON.parse(result.content[0].text) as Record<string, any>;
}

function withoutDashboardId(body: Record<string, any>): Record<string, any> {
  return {
    ...body,
    steps: body.steps.map(({ dashboardId: _, ...step }: Record<string, any>) => step),
  };
}
