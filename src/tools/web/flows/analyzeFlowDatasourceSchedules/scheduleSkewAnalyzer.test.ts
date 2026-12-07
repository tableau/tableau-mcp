import { ExtractRefreshTask } from '../../../../sdks/tableau/types/extractRefreshTask.js';
import { FlowRun } from '../../../../sdks/tableau/types/flow.js';
import { FlowRunTask } from '../../../../sdks/tableau/types/flowRunTask.js';
import { LinkedTask } from '../../../../sdks/tableau/types/linkedTask.js';
import { PublishedDatasourceFlowLineage } from './datasourceFlowLineageQuery.js';
import { analyzeDatasourceSchedules, expandScheduleSummary } from './scheduleSkewAnalyzer.js';

const BASE_WINDOW_START = Date.parse('2026-12-06T00:00:00Z');

function makeLineage(
  overrides: Partial<PublishedDatasourceFlowLineage> = {},
): PublishedDatasourceFlowLineage {
  return {
    luid: 'ds-shared',
    name: 'Shared Orders Mart',
    projectName: 'Finance',
    hasExtracts: true,
    tags: [],
    upstreamFlows: [
      { luid: 'writer-1', name: 'Orders Writer A', lineageRole: 'direct_or_terminal' },
    ],
    downstreamFlows: [
      { luid: 'consumer-1', name: 'Finance Flow', lineageRole: 'direct_or_entry' },
      { luid: 'consumer-2', name: 'Sales Ops Flow', lineageRole: 'direct_or_entry' },
    ],
    upstreamFlowsTotalCount: 1,
    downstreamFlowsTotalCount: 2,
    upstreamFlowsTruncated: false,
    downstreamFlowsTruncated: false,
    ...overrides,
  };
}

describe('expandScheduleSummary', () => {
  it('expands Hourly Cloud frequencyDetails and infers JST (+09:00) UTC offset from nextRunAt', () => {
    const summary = expandScheduleSummary(
      {
        state: 'Active',
        frequency: 'Hourly',
        // 09:00 JST == 00:00 UTC
        nextRunAt: '2026-12-06T00:00:00Z',
        frequencyDetails: {
          start: '09:00:00',
          end: '12:00:00',
          intervals: {
            interval: [{ weekDay: 'Sunday' }, { hours: 1 }],
          },
        },
      },
      BASE_WINDOW_START,
    );

    expect(summary.active).toBe(true);
    expect(summary.timingBasis).toBe('frequency_details');
    expect(summary.timezoneBasis).toBe('inferred_from_next_run');
    expect(summary.inferredUtcOffsetMinutes).toBe(540);
    expect(summary.projectedRunTimesUtc).toEqual([
      '2026-12-06T00:00:00.000Z',
      '2026-12-06T01:00:00.000Z',
      '2026-12-06T02:00:00.000Z',
      '2026-12-06T03:00:00.000Z',
    ]);
  });

  it('marks suspended schedules inactive with zero runs per day', () => {
    const summary = expandScheduleSummary(
      {
        state: 'Suspended',
        frequency: 'Daily',
        nextRunAt: '2026-12-06T06:00:00Z',
      },
      BASE_WINDOW_START,
    );

    expect(summary.active).toBe(false);
    expect(summary.estimatedRunsPerDay).toBe(0);
    expect(summary.projectedRunTimesUtc).toEqual([]);
  });

  it('falls back to nextRunAt projection when frequencyDetails is absent', () => {
    const summary = expandScheduleSummary(
      {
        id: 'sched-daily',
        name: 'Daily 06:00',
        state: 'Active',
        frequency: 'Daily',
        nextRunAt: '2026-12-06T06:00:00Z',
      },
      BASE_WINDOW_START,
    );

    expect(summary.timingBasis).toBe('next_run_only');
    expect(summary.estimatedRunsPerDay).toBe(1);
    expect(summary.projectedRunTimesUtc).toEqual(['2026-12-06T06:00:00.000Z']);
  });
});

describe('analyzeDatasourceSchedules', () => {
  it('flags multi-writer schedules and consumers split across an intermediate refresh', () => {
    const lineage = makeLineage({
      upstreamFlows: [
        { luid: 'writer-1', name: 'Orders Writer A', lineageRole: 'direct_or_terminal' },
        { luid: 'writer-2', name: 'Orders Backfill Writer B', lineageRole: 'direct_or_terminal' },
      ],
      upstreamFlowsTotalCount: 2,
    });

    const flowTasks: FlowRunTask[] = [
      {
        id: 'task-w1',
        flow: { id: 'writer-1', name: 'Orders Writer A' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T05:00:00Z' },
      },
      {
        id: 'task-w2',
        flow: { id: 'writer-2', name: 'Orders Backfill Writer B' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T07:00:00Z' },
      },
      {
        id: 'task-c1',
        flow: { id: 'consumer-1', name: 'Finance Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
      },
      {
        id: 'task-c2',
        flow: { id: 'consumer-2', name: 'Sales Ops Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T08:00:00Z' },
      },
    ];

    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks,
      linkedTasks: [],
      extractRefreshTasks: [],
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: false,
      lookbackHours: 168,
    });

    const codes = result.findings.map((f) => f.code);
    expect(result.riskLevel).toBe('high');
    expect(codes).toContain('MULTIPLE_WRITER_FLOWS');
    expect(codes).toContain('MULTIPLE_ACTIVE_REFRESH_SCHEDULES');
    expect(codes).toContain('HIGH_FREQUENCY_MULTI_REFRESH');
    expect(codes).toContain('CONSUMER_SCHEDULES_SPLIT_ACROSS_REFRESH');
    expect(codes).toContain('UNCOORDINATED_FLOW_CHAIN');
    expect(result.metrics.totalEstimatedRefreshRunsPerDay).toBe(2);
  });

  it('recognizes a serialized Prep Linked Task and avoids false uncoordinated/overlap findings', () => {
    const lineage = makeLineage();
    const linkedTasks: LinkedTask[] = [
      {
        id: 'lt-1',
        numSteps: 3,
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
        steps: [
          { stepNumber: 1, flow: { id: 'writer-1', name: 'Orders Writer A' } },
          { stepNumber: 2, flow: { id: 'consumer-1', name: 'Finance Flow' } },
          { stepNumber: 3, flow: { id: 'consumer-2', name: 'Sales Ops Flow' } },
        ],
      },
    ];

    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks: [],
      linkedTasks,
      extractRefreshTasks: [],
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: false,
      lookbackHours: 168,
    });

    expect(result.riskLevel).toBe('low');
    expect(result.findings).toEqual([]);
    expect(result.consumers.every((c) => c.serializedWithAnyWriterInLinkedTask)).toBe(true);
  });

  it('still flags split schedules when consumers also have separate standalone flow tasks straddling a refresh', () => {
    const lineage = makeLineage();
    const linkedTasks: LinkedTask[] = [
      {
        id: 'lt-1',
        numSteps: 3,
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
        steps: [
          { stepNumber: 1, flow: { id: 'writer-1', name: 'Orders Writer A' } },
          { stepNumber: 2, flow: { id: 'consumer-1', name: 'Finance Flow' } },
          { stepNumber: 3, flow: { id: 'consumer-2', name: 'Sales Ops Flow' } },
        ],
      },
    ];
    const flowTasks: FlowRunTask[] = [
      {
        id: 'task-c1-extra',
        flow: { id: 'consumer-1', name: 'Finance Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T05:00:00Z' },
      },
      {
        id: 'task-c2-extra',
        flow: { id: 'consumer-2', name: 'Sales Ops Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T08:00:00Z' },
      },
    ];

    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks,
      linkedTasks,
      extractRefreshTasks: [],
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: false,
      lookbackHours: 168,
    });

    expect(result.riskLevel).toBe('high');
    expect(result.findings.map((f) => f.code)).toContain('CONSUMER_SCHEDULES_SPLIT_ACROSS_REFRESH');
    expect(result.findings.map((f) => f.code)).toContain('UNCOORDINATED_FLOW_CHAIN');
  });

  it.each([
    [
      'schedule state is Suspended',
      {
        id: 'lt-suspended',
        numSteps: 2,
        schedule: { state: 'Suspended', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
      },
    ],
    [
      'schedule state is Paused',
      {
        id: 'lt-paused',
        numSteps: 2,
        schedule: { state: 'Paused', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
      },
    ],
    [
      'linked task top-level state is Suspended while schedule state is omitted',
      {
        id: 'lt-task-suspended',
        state: 'Suspended',
        numSteps: 2,
        schedule: { frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
      },
    ],
    [
      'schedule is an empty placeholder with no state or cadence',
      {
        id: 'lt-empty-schedule',
        numSteps: 2,
        schedule: {},
      },
    ],
  ])(
    'emits UNCOORDINATED_FLOW_CHAIN when a stopped Linked Task (%s) remains alongside independent active schedules',
    (_label, linkedTaskBase) => {
      const lineage = makeLineage({
        downstreamFlows: [
          { luid: 'consumer-1', name: 'Finance Flow', lineageRole: 'direct_or_entry' },
        ],
        downstreamFlowsTotalCount: 1,
      });
      const linkedTasks: LinkedTask[] = [
        {
          ...linkedTaskBase,
          steps: [
            { stepNumber: 1, flow: { id: 'writer-1', name: 'Orders Writer A' } },
            { stepNumber: 2, flow: { id: 'consumer-1', name: 'Finance Flow' } },
          ],
        },
      ];
      const flowTasks: FlowRunTask[] = [
        {
          id: 'task-w1',
          flow: { id: 'writer-1', name: 'Orders Writer A' },
          schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T05:00:00Z' },
        },
        {
          id: 'task-c1',
          flow: { id: 'consumer-1', name: 'Finance Flow' },
          schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T08:00:00Z' },
        },
      ];

      const result = analyzeDatasourceSchedules({
        lineage,
        flowTasks,
        linkedTasks,
        extractRefreshTasks: [],
        nowMs: BASE_WINDOW_START,
        hasScheduleVisibilityGaps: false,
        lookbackHours: 168,
      });

      expect(result.consumers[0].serializedWithAnyWriterInLinkedTask).toBe(false);
      expect(result.findings.map((f) => f.code)).toContain('UNCOORDINATED_FLOW_CHAIN');
      expect(result.riskLevel).toBe('medium');
    },
  );

  it('emits UNCOORDINATED_FLOW_CHAIN when an active Linked Task coexists with separate active standalone schedules', () => {
    const lineage = makeLineage({
      downstreamFlows: [
        { luid: 'consumer-1', name: 'Finance Flow', lineageRole: 'direct_or_entry' },
      ],
      downstreamFlowsTotalCount: 1,
    });
    const linkedTasks: LinkedTask[] = [
      {
        id: 'lt-active',
        numSteps: 2,
        schedule: { state: 'Active', frequency: 'Monthly', nextRunAt: '2026-12-30T06:00:00Z' },
        steps: [
          { stepNumber: 1, flow: { id: 'writer-1', name: 'Orders Writer A' } },
          { stepNumber: 2, flow: { id: 'consumer-1', name: 'Finance Flow' } },
        ],
      },
    ];
    const flowTasks: FlowRunTask[] = [
      {
        id: 'task-w1',
        flow: { id: 'writer-1', name: 'Orders Writer A' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T05:00:00Z' },
      },
      {
        id: 'task-c1',
        flow: { id: 'consumer-1', name: 'Finance Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T08:00:00Z' },
      },
    ];

    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks,
      linkedTasks,
      extractRefreshTasks: [],
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: false,
      lookbackHours: 168,
    });

    expect(result.findings.map((f) => f.code)).toContain('UNCOORDINATED_FLOW_CHAIN');
  });

  it('detects writer flow combined with an extract refresh task on the same datasource', () => {
    const lineage = makeLineage();
    const flowTasks: FlowRunTask[] = [
      {
        id: 'task-w1',
        flow: { id: 'writer-1', name: 'Orders Writer A' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T05:00:00Z' },
      },
      {
        id: 'task-c1',
        flow: { id: 'consumer-1', name: 'Finance Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
      },
      {
        id: 'task-c2',
        flow: { id: 'consumer-2', name: 'Sales Ops Flow' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:05:00Z' },
      },
    ];
    const extractRefreshTasks: ExtractRefreshTask[] = [
      {
        id: 'ext-1',
        type: 'RefreshExtractTask',
        datasource: { id: 'ds-shared' },
        schedule: { state: 'Active', frequency: 'Daily', nextRunAt: '2026-12-06T06:00:00Z' },
      },
    ];

    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks,
      linkedTasks: [],
      extractRefreshTasks,
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: false,
      lookbackHours: 168,
    });

    const codes = result.findings.map((f) => f.code);
    expect(codes).toContain('MULTIPLE_ACTIVE_REFRESH_SCHEDULES');
    expect(codes).toContain('REFRESH_CONSUMER_WINDOW_OVERLAP');
    expect(result.extractRefreshSchedules).toHaveLength(1);
  });

  it('detects observed interleaving, concurrent execution, and writer failures from recent flow runs', () => {
    const lineage = makeLineage();
    const runsByFlowId = new Map<string, FlowRun[]>([
      [
        'writer-1',
        [
          {
            id: 'run-w-1',
            flowId: 'writer-1',
            status: 'Success',
            startedAt: '2026-12-05T06:50:00Z',
            completedAt: '2026-12-05T07:10:00Z',
          },
          {
            id: 'run-w-2',
            flowId: 'writer-1',
            status: 'Failed',
            startedAt: '2026-12-05T12:00:00Z',
            completedAt: '2026-12-05T12:02:00Z',
            failureReason: { available: true, message: 'Warehouse timeout' },
          },
        ],
      ],
      [
        'consumer-1',
        [
          {
            id: 'run-c1-1',
            flowId: 'consumer-1',
            status: 'Success',
            // Starts before writer completes AND overlaps writer window [06:50, 07:10]
            startedAt: '2026-12-05T07:00:00Z',
            completedAt: '2026-12-05T07:20:00Z',
          },
        ],
      ],
      [
        'consumer-2',
        [
          {
            id: 'run-c2-1',
            flowId: 'consumer-2',
            status: 'Success',
            // Starts after writer completes at 07:10
            startedAt: '2026-12-05T08:00:00Z',
            completedAt: '2026-12-05T08:15:00Z',
          },
        ],
      ],
    ]);

    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks: [],
      linkedTasks: [],
      extractRefreshTasks: [],
      runsByFlowId,
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: false,
      lookbackHours: 48,
    });

    const codes = result.findings.map((f) => f.code);
    expect(result.riskLevel).toBe('high');
    expect(codes).toContain('OBSERVED_INTERLEAVED_REFRESH_AND_CONSUMERS');
    expect(codes).toContain('OBSERVED_CONCURRENT_WRITER_AND_CONSUMER');
    expect(codes).toContain('WRITER_FAILURES_AFFECTING_SHARED_DATASOURCE');
  });

  it('reports riskLevel unknown instead of low when schedules are hidden or optional signals have gaps', () => {
    const lineage = makeLineage();
    const result = analyzeDatasourceSchedules({
      lineage,
      flowTasks: [],
      linkedTasks: [],
      extractRefreshTasks: [],
      nowMs: BASE_WINDOW_START,
      hasScheduleVisibilityGaps: true,
      lookbackHours: 168,
    });

    expect(result.findings).toEqual([]);
    expect(result.riskLevel).toBe('unknown');
    expect(result.writers[0].scheduleVisibility).toBe('unscheduled_or_hidden');
    expect(result.consumers[0].scheduleVisibility).toBe('unscheduled_or_hidden');
  });
});
