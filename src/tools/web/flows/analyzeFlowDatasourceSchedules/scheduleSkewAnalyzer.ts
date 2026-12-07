import {
  ExtractRefreshSchedule,
  ExtractRefreshTask,
} from '../../../../sdks/tableau/types/extractRefreshTask.js';
import { FlowRun } from '../../../../sdks/tableau/types/flow.js';
import { FlowRunTask } from '../../../../sdks/tableau/types/flowRunTask.js';
import { LinkedTask } from '../../../../sdks/tableau/types/linkedTask.js';
import {
  DownstreamFlowRole,
  FlowOwnerSummary,
  PublishedDatasourceFlowLineage,
  UpstreamFlowRole,
} from './datasourceFlowLineageQuery.js';

export type ScheduleTimingBasis = 'frequency_details' | 'next_run_only' | 'unavailable';
export type TimezoneBasis = 'inferred_from_next_run' | 'assumed_utc' | 'not_applicable';

export type NormalizedScheduleSummary = {
  id?: string;
  name?: string;
  state: string;
  active: boolean;
  frequency?: string;
  nextRunAt?: string;
  start?: string;
  end?: string;
  estimatedRunsPerDay: number | null;
  projectedRunTimesUtc: string[];
  timingBasis: ScheduleTimingBasis;
  timezoneBasis: TimezoneBasis;
  inferredUtcOffsetMinutes?: number;
};

export type RefreshSourceSchedule = {
  sourceType: 'flow_task' | 'linked_task' | 'extract_refresh_task';
  taskId: string;
  flowId?: string;
  flowName?: string;
  lineageRole?: UpstreamFlowRole;
  linkedTaskId?: string;
  linkedTaskStepNumber?: number;
  refreshType?: string;
  consecutiveFailedCount?: number;
  schedule: NormalizedScheduleSummary;
};

export type ConsumerFlowScheduleEntry = {
  sourceType: 'flow_task' | 'linked_task';
  taskId: string;
  linkedTaskId?: string;
  linkedTaskStepNumber?: number;
  consecutiveFailedCount?: number;
  serializedWithWriterIds: string[];
  schedule: NormalizedScheduleSummary;
};

export type ObservedFlowRunSummary = {
  totalRuns: number;
  successCount: number;
  failedCount: number;
  inProgressCount: number;
  cancelledCount: number;
  lastStartedAt?: string;
  lastCompletedAt?: string;
  lastStatus?: string;
  averageDurationSeconds?: number;
  maxDurationSeconds?: number;
};

export type WriterFlowAnalysis = {
  luid: string;
  name: string;
  projectName?: string;
  owner?: FlowOwnerSummary;
  lineageRole: UpstreamFlowRole;
  scheduleVisibility: 'scheduled' | 'unscheduled_or_hidden';
  schedules: RefreshSourceSchedule[];
  observedRuns?: ObservedFlowRunSummary;
};

export type ConsumerFlowAnalysis = {
  luid: string;
  name: string;
  projectName?: string;
  owner?: FlowOwnerSummary;
  lineageRole: DownstreamFlowRole;
  scheduleVisibility: 'scheduled' | 'unscheduled_or_hidden';
  serializedWithAnyWriterInLinkedTask: boolean;
  schedules: ConsumerFlowScheduleEntry[];
  observedRuns?: ObservedFlowRunSummary;
};

export type SkewFindingSeverity = 'high' | 'medium' | 'low' | 'info';
export type SkewFindingBasis = 'scheduled' | 'observed_runs' | 'mixed';

export type SkewFindingCode =
  | 'MULTIPLE_WRITER_FLOWS'
  | 'MULTIPLE_ACTIVE_REFRESH_SCHEDULES'
  | 'HIGH_FREQUENCY_MULTI_REFRESH'
  | 'CONSUMER_SCHEDULES_SPLIT_ACROSS_REFRESH'
  | 'REFRESH_CONSUMER_WINDOW_OVERLAP'
  | 'UNCOORDINATED_FLOW_CHAIN'
  | 'OBSERVED_INTERLEAVED_REFRESH_AND_CONSUMERS'
  | 'OBSERVED_CONCURRENT_WRITER_AND_CONSUMER'
  | 'OBSERVED_MULTIPLE_WRITER_RUNS_IN_WINDOW'
  | 'WRITER_FAILURES_AFFECTING_SHARED_DATASOURCE';

export type SkewFinding = {
  code: SkewFindingCode;
  severity: SkewFindingSeverity;
  basis: SkewFindingBasis;
  summary: string;
  evidence: Record<string, unknown>;
};

export type RiskLevel = 'high' | 'medium' | 'low' | 'unknown';

export type DatasourceScheduleAnalysis = {
  datasource: {
    luid: string;
    name: string;
    projectName?: string;
    hasExtracts?: boolean;
    extractLastRefreshTime?: string;
    extractLastIncrementalUpdateTime?: string;
    extractLastUpdateTime?: string;
    owner?: FlowOwnerSummary;
  };
  metrics: {
    upstreamWriterFlowCount: number;
    directOrTerminalWriterFlowCount: number;
    downstreamConsumerFlowCount: number;
    directOrEntryConsumerFlowCount: number;
    activeRefreshScheduleCount: number;
    activeConsumerScheduleCount: number;
    totalEstimatedRefreshRunsPerDay: number | null;
    upstreamFlowsTruncated: boolean;
    downstreamFlowsTruncated: boolean;
  };
  riskLevel: RiskLevel;
  riskScore: number;
  findings: SkewFinding[];
  writers: WriterFlowAnalysis[];
  extractRefreshSchedules: RefreshSourceSchedule[];
  consumers: ConsumerFlowAnalysis[];
};

const WEEKDAY_TO_INDEX: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const DEFAULT_OVERLAP_BUFFER_MS = 15 * MS_PER_MINUTE;
const MAX_OVERLAP_BUFFER_MS = 2 * MS_PER_HOUR;
const MAX_FINDING_EXAMPLES = 5;

function parseTimeOfDayMinutes(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeIntervals(
  schedule: ExtractRefreshSchedule | undefined,
): Array<{ weekDay?: string; monthDay?: string | number; hours?: number; minutes?: number }> {
  const raw = schedule?.frequencyDetails?.intervals?.interval;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function isStateExplicitlyActive(state: string): boolean {
  return state.trim().toLowerCase() === 'active';
}

function isScheduleActive(
  schedule: ExtractRefreshSchedule | undefined,
  taskState?: string,
): boolean {
  if (taskState && taskState.trim().length > 0 && !isStateExplicitlyActive(taskState)) {
    return false;
  }
  if (!schedule) return false;
  if (schedule.state && schedule.state.trim().length > 0) {
    return isStateExplicitlyActive(schedule.state);
  }
  return Boolean(schedule.nextRunAt || schedule.frequency || schedule.frequencyDetails?.start);
}

function isLinkedTaskActive(linkedTask: LinkedTask): boolean {
  return isScheduleActive(linkedTask.schedule, linkedTask.state);
}

function normalizeOffsetMinutes(rawDiffMinutes: number): number {
  let diff = ((rawDiffMinutes % 1440) + 1440) % 1440;
  if (diff > 14 * 60) {
    diff -= 1440;
  }
  if (diff < -12 * 60) {
    diff += 1440;
  }
  return Math.round(diff / 15) * 15;
}

/**
 * Infers the site UTC offset (in minutes, where local = UTC + offset) when both
 * `nextRunAt` (UTC ISO timestamp) and `frequencyDetails.start` (site-local HH:mm:ss)
 * are available. For Hourly schedules, tests each local slot in [start, end] and picks
 * the smallest plausible offset.
 */
function inferUtcOffsetMinutes({
  nextRunAtMs,
  localSlotMinutes,
}: {
  nextRunAtMs: number | null;
  localSlotMinutes: number[];
}): number | undefined {
  if (nextRunAtMs === null || localSlotMinutes.length === 0) {
    return undefined;
  }
  const nextDate = new Date(nextRunAtMs);
  const utcMinutes = nextDate.getUTCHours() * 60 + nextDate.getUTCMinutes();

  // For multi-slot Hourly schedules, if nextRunAt already matches a slot in UTC, avoid
  // guessing a non-zero site timezone offset from a single slot.
  if (localSlotMinutes.length > 1 && localSlotMinutes.includes(utcMinutes)) {
    return undefined;
  }

  let bestOffset: number | undefined;
  let bestAbs = Number.POSITIVE_INFINITY;
  for (const slot of localSlotMinutes) {
    const candidate = normalizeOffsetMinutes(slot - utcMinutes);
    if (candidate >= -12 * 60 && candidate <= 14 * 60 && Math.abs(candidate) < bestAbs) {
      bestAbs = Math.abs(candidate);
      bestOffset = candidate;
    }
  }
  return bestOffset;
}

function buildLocalDailySlots(
  frequency: string | undefined,
  startMinutes: number,
  endMinutes: number | null,
  intervals: Array<{ hours?: number; minutes?: number }>,
): number[] {
  const freq = frequency?.toLowerCase() ?? '';
  if (freq !== 'hourly') {
    return [startMinutes];
  }

  let stepMinutes = 60;
  for (const entry of intervals) {
    if (typeof entry.hours === 'number' && entry.hours > 0) {
      stepMinutes = entry.hours * 60;
      break;
    }
    if (typeof entry.minutes === 'number' && entry.minutes > 0) {
      stepMinutes = entry.minutes;
      break;
    }
  }

  const effectiveEnd =
    endMinutes !== null && endMinutes >= startMinutes ? endMinutes : 23 * 60 + 59;
  const slots: number[] = [];
  for (let t = startMinutes; t <= effectiveEnd && slots.length < 96; t += stepMinutes) {
    slots.push(t);
  }
  return slots.length > 0 ? slots : [startMinutes];
}

/**
 * Expands a Tableau schedule into projected UTC run timestamps inside a 24-hour
 * analysis window and estimates its daily run cadence.
 */
export function expandScheduleSummary(
  schedule: ExtractRefreshSchedule | undefined,
  windowStartMs: number,
  windowHours = 24,
  taskState?: string,
): NormalizedScheduleSummary {
  const active = isScheduleActive(schedule, taskState);
  const effectiveTaskState = taskState?.trim();
  const effectiveScheduleState = schedule?.state?.trim();
  const state =
    (effectiveTaskState && !isStateExplicitlyActive(effectiveTaskState)
      ? effectiveTaskState
      : undefined) ??
    effectiveScheduleState ??
    effectiveTaskState ??
    (schedule ? (active ? 'Active' : 'Inactive') : 'Unknown');
  const frequency = schedule?.frequency;
  const nextRunAt = schedule?.nextRunAt;
  const start = schedule?.frequencyDetails?.start;
  const end = schedule?.frequencyDetails?.end;

  if (!schedule || !active) {
    return {
      ...(schedule?.id ? { id: schedule.id } : {}),
      ...(schedule?.name ? { name: schedule.name } : {}),
      state,
      active: false,
      ...(frequency ? { frequency } : {}),
      ...(nextRunAt ? { nextRunAt } : {}),
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
      estimatedRunsPerDay: active ? null : 0,
      projectedRunTimesUtc: [],
      timingBasis: 'unavailable',
      timezoneBasis: 'not_applicable',
    };
  }

  const windowEndMs = windowStartMs + windowHours * MS_PER_HOUR;
  const nextRunAtMs = parseIsoMs(nextRunAt);
  const startMinutes = parseTimeOfDayMinutes(start);
  const endMinutes = parseTimeOfDayMinutes(end);
  const intervals = normalizeIntervals(schedule);
  const freqLower = frequency?.toLowerCase() ?? '';

  const weekDays = new Set(
    intervals
      .map((i) => (i.weekDay ? WEEKDAY_TO_INDEX[i.weekDay.toLowerCase()] : undefined))
      .filter((day): day is number => day !== undefined),
  );
  const monthDays = new Set(
    intervals
      .map((i) => (i.monthDay !== undefined ? String(i.monthDay).trim().toLowerCase() : undefined))
      .filter((day): day is string => !!day),
  );

  if (startMinutes !== null) {
    const localSlots = buildLocalDailySlots(frequency, startMinutes, endMinutes, intervals);
    const inferredOffset = inferUtcOffsetMinutes({ nextRunAtMs, localSlotMinutes: localSlots });
    const offsetMinutes = inferredOffset ?? 0;
    const timezoneBasis: TimezoneBasis =
      inferredOffset !== undefined ? 'inferred_from_next_run' : 'assumed_utc';

    let estimatedRunsPerDay: number | null = null;
    if (freqLower === 'hourly') {
      const dayFactor = weekDays.size > 0 ? weekDays.size / 7 : 1;
      estimatedRunsPerDay = Number((localSlots.length * dayFactor).toFixed(2));
    } else if (freqLower === 'daily') {
      const dayFactor = weekDays.size > 0 ? weekDays.size / 7 : 1;
      estimatedRunsPerDay = Number(dayFactor.toFixed(2));
    } else if (freqLower === 'weekly') {
      const daysPerWeek = weekDays.size > 0 ? weekDays.size : 1;
      estimatedRunsPerDay = Number((daysPerWeek / 7).toFixed(2));
    } else if (freqLower === 'monthly') {
      const daysPerMonth = monthDays.size > 0 ? monthDays.size : 1;
      estimatedRunsPerDay = Number((daysPerMonth / 30).toFixed(2));
    } else {
      estimatedRunsPerDay = localSlots.length;
    }

    const projectedMs = new Set<number>();
    const startLocalMs = windowStartMs + offsetMinutes * MS_PER_MINUTE;
    const endLocalMs = windowEndMs + offsetMinutes * MS_PER_MINUTE;
    const firstLocalDayMidnight =
      Date.UTC(
        new Date(startLocalMs).getUTCFullYear(),
        new Date(startLocalMs).getUTCMonth(),
        new Date(startLocalMs).getUTCDate(),
      ) - MS_PER_DAY;
    const lastLocalDayMidnight =
      Date.UTC(
        new Date(endLocalMs).getUTCFullYear(),
        new Date(endLocalMs).getUTCMonth(),
        new Date(endLocalMs).getUTCDate(),
      ) + MS_PER_DAY;

    for (let dayMs = firstLocalDayMidnight; dayMs <= lastLocalDayMidnight; dayMs += MS_PER_DAY) {
      const localDate = new Date(dayMs);
      const dayOfWeek = localDate.getUTCDay();
      const dayOfMonth = localDate.getUTCDate();
      const lastDayOfMonth = new Date(
        Date.UTC(localDate.getUTCFullYear(), localDate.getUTCMonth() + 1, 0),
      ).getUTCDate();

      if (
        (freqLower === 'hourly' || freqLower === 'daily' || freqLower === 'weekly') &&
        weekDays.size > 0
      ) {
        if (!weekDays.has(dayOfWeek)) continue;
      }
      if (freqLower === 'monthly' && monthDays.size > 0) {
        const matchesMonthDay =
          monthDays.has(String(dayOfMonth)) ||
          (monthDays.has('lastday') && dayOfMonth === lastDayOfMonth);
        if (!matchesMonthDay) continue;
      }

      for (const slot of localSlots) {
        const utcMs = dayMs + slot * MS_PER_MINUTE - offsetMinutes * MS_PER_MINUTE;
        if (utcMs >= windowStartMs && utcMs < windowEndMs) {
          projectedMs.add(utcMs);
        }
      }
    }

    if (nextRunAtMs !== null && nextRunAtMs >= windowStartMs && nextRunAtMs < windowEndMs) {
      projectedMs.add(nextRunAtMs);
    }

    return {
      ...(schedule.id ? { id: schedule.id } : {}),
      ...(schedule.name ? { name: schedule.name } : {}),
      state,
      active: true,
      ...(frequency ? { frequency } : {}),
      ...(nextRunAt ? { nextRunAt } : {}),
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
      estimatedRunsPerDay,
      projectedRunTimesUtc: [...projectedMs]
        .sort((a, b) => a - b)
        .map((ms) => new Date(ms).toISOString()),
      timingBasis: 'frequency_details',
      timezoneBasis,
      ...(inferredOffset !== undefined ? { inferredUtcOffsetMinutes: inferredOffset } : {}),
    };
  }

  // Fallback when Tableau Server returns only `nextRunAt` + `frequency` without `frequencyDetails`.
  const projectedMs = new Set<number>();
  let estimatedRunsPerDay: number | null = null;
  if (freqLower === 'hourly') {
    estimatedRunsPerDay = 24;
  } else if (freqLower === 'daily') {
    estimatedRunsPerDay = 1;
  } else if (freqLower === 'weekly') {
    estimatedRunsPerDay = Number((1 / 7).toFixed(2));
  } else if (freqLower === 'monthly') {
    estimatedRunsPerDay = Number((1 / 30).toFixed(2));
  }

  if (nextRunAtMs !== null) {
    if (freqLower === 'hourly') {
      // Project hourly cadence across the 24h window aligned to nextRunAt's minute mark.
      const offsetWithinHour =
        (((nextRunAtMs - windowStartMs) % MS_PER_HOUR) + MS_PER_HOUR) % MS_PER_HOUR;
      for (let t = windowStartMs + offsetWithinHour; t < windowEndMs; t += MS_PER_HOUR) {
        projectedMs.add(t);
      }
    } else if (freqLower === 'daily') {
      const offsetWithinDay =
        (((nextRunAtMs - windowStartMs) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
      const t = windowStartMs + offsetWithinDay;
      if (t >= windowStartMs && t < windowEndMs) {
        projectedMs.add(t);
      }
    } else if (nextRunAtMs >= windowStartMs && nextRunAtMs < windowEndMs) {
      projectedMs.add(nextRunAtMs);
    }

    return {
      ...(schedule.id ? { id: schedule.id } : {}),
      ...(schedule.name ? { name: schedule.name } : {}),
      state,
      active: true,
      ...(frequency ? { frequency } : {}),
      ...(nextRunAt ? { nextRunAt } : {}),
      estimatedRunsPerDay,
      projectedRunTimesUtc: [...projectedMs]
        .sort((a, b) => a - b)
        .map((ms) => new Date(ms).toISOString()),
      timingBasis: 'next_run_only',
      timezoneBasis: 'not_applicable',
    };
  }

  return {
    ...(schedule.id ? { id: schedule.id } : {}),
    ...(schedule.name ? { name: schedule.name } : {}),
    state,
    active: true,
    ...(frequency ? { frequency } : {}),
    estimatedRunsPerDay,
    projectedRunTimesUtc: [],
    timingBasis: 'unavailable',
    timezoneBasis: 'not_applicable',
  };
}

function summarizeObservedRuns(runs: FlowRun[] | undefined): ObservedFlowRunSummary | undefined {
  if (!runs) return undefined;

  let successCount = 0;
  let failedCount = 0;
  let inProgressCount = 0;
  let cancelledCount = 0;
  const durationsSec: number[] = [];

  const sorted = [...runs].sort((a, b) => {
    const aMs = parseIsoMs(a.completedAt) ?? parseIsoMs(a.startedAt) ?? 0;
    const bMs = parseIsoMs(b.completedAt) ?? parseIsoMs(b.startedAt) ?? 0;
    return bMs - aMs;
  });

  for (const run of runs) {
    if (run.status === 'Success') successCount += 1;
    else if (run.status === 'Failed') failedCount += 1;
    else if (run.status === 'InProgress' || run.status === 'Pending') inProgressCount += 1;
    else if (run.status === 'Cancelled') cancelledCount += 1;

    const startMs = parseIsoMs(run.startedAt);
    const endMs = parseIsoMs(run.completedAt);
    if (startMs !== null && endMs !== null && endMs >= startMs) {
      durationsSec.push(Math.round((endMs - startMs) / 1000));
    }
  }

  const latest = sorted[0];
  const avgDuration =
    durationsSec.length > 0
      ? Math.round(durationsSec.reduce((sum, sec) => sum + sec, 0) / durationsSec.length)
      : undefined;
  const maxDuration = durationsSec.length > 0 ? Math.max(...durationsSec) : undefined;

  return {
    totalRuns: runs.length,
    successCount,
    failedCount,
    inProgressCount,
    cancelledCount,
    ...(latest?.startedAt ? { lastStartedAt: latest.startedAt } : {}),
    ...(latest?.completedAt ? { lastCompletedAt: latest.completedAt } : {}),
    ...(latest?.status ? { lastStatus: latest.status } : {}),
    ...(avgDuration !== undefined ? { averageDurationSeconds: avgDuration } : {}),
    ...(maxDuration !== undefined ? { maxDurationSeconds: maxDuration } : {}),
  };
}

type LinkedTaskStepIndex = {
  linkedTask: LinkedTask;
  stepNumber: number;
  flowId: string;
  taskId: string;
  consecutiveFailedCount?: number;
};

type ScheduledEvent = {
  atMs: number;
  atIso: string;
  sourceType: 'flow_task' | 'linked_task' | 'extract_refresh_task';
  taskId: string;
  flowId?: string;
  flowName?: string;
  linkedTaskId?: string;
  linkedTaskStepNumber?: number;
};

function computeReferenceWindowStartMs({
  nowMs,
  flowTasks,
  linkedTasks,
  extractRefreshTasks,
}: {
  nowMs: number;
  flowTasks: FlowRunTask[];
  linkedTasks: LinkedTask[];
  extractRefreshTasks: ExtractRefreshTask[];
}): number {
  const futureNextRuns: number[] = [];
  const collect = (nextRunAt: string | undefined): void => {
    const ms = parseIsoMs(nextRunAt);
    if (ms !== null && ms >= nowMs - MS_PER_HOUR) {
      futureNextRuns.push(ms);
    }
  };
  for (const task of flowTasks) {
    if (isScheduleActive(task.schedule)) collect(task.schedule?.nextRunAt);
  }
  for (const task of linkedTasks) {
    if (isLinkedTaskActive(task)) collect(task.schedule?.nextRunAt);
  }
  for (const task of extractRefreshTasks) {
    if (isScheduleActive(task.schedule)) collect(task.schedule?.nextRunAt);
  }

  if (futureNextRuns.length === 0) {
    return nowMs;
  }
  const earliest = Math.min(...futureNextRuns);
  return Math.min(nowMs, earliest);
}

function getSerializedWriterIds(
  linkedTask: LinkedTask,
  consumerStepNumber: number,
  writerFlowIds: Set<string>,
): string[] {
  if (!isLinkedTaskActive(linkedTask)) return [];
  const ids = new Set<string>();
  for (let idx = 0; idx < linkedTask.steps.length; idx += 1) {
    const step = linkedTask.steps[idx];
    const stepNumber = step.stepNumber ?? idx + 1;
    const flowId = step.flow?.id ?? step.flowRunTask?.flow?.id;
    if (flowId && writerFlowIds.has(flowId) && stepNumber < consumerStepNumber) {
      ids.add(flowId);
    }
  }
  return [...ids];
}

function areEventsInSameLinkedTaskBatch(
  linkedTaskById: Map<string, LinkedTask>,
  eventA: { linkedTaskId?: string; linkedTaskStepNumber?: number },
  eventB: { linkedTaskId?: string; linkedTaskStepNumber?: number },
  writerFlowIds: Set<string>,
): boolean {
  if (
    !eventA.linkedTaskId ||
    eventA.linkedTaskId !== eventB.linkedTaskId ||
    eventA.linkedTaskStepNumber === undefined ||
    eventB.linkedTaskStepNumber === undefined
  ) {
    return false;
  }
  const task = linkedTaskById.get(eventA.linkedTaskId);
  if (!task || !isLinkedTaskActive(task)) {
    return false;
  }
  const low = Math.min(eventA.linkedTaskStepNumber, eventB.linkedTaskStepNumber);
  const high = Math.max(eventA.linkedTaskStepNumber, eventB.linkedTaskStepNumber);
  const writerBetween = task.steps.some((step, idx) => {
    const id = step.flow?.id ?? step.flowRunTask?.flow?.id;
    const stepNumber = step.stepNumber ?? idx + 1;
    return !!id && writerFlowIds.has(id) && stepNumber > low && stepNumber < high;
  });
  return !writerBetween;
}

function areSchedulesSerializedInLinkedTask(
  writerSchedule: RefreshSourceSchedule,
  consumerSchedule: ConsumerFlowScheduleEntry,
): boolean {
  return (
    writerSchedule.sourceType === 'linked_task' &&
    consumerSchedule.sourceType === 'linked_task' &&
    writerSchedule.schedule.active &&
    consumerSchedule.schedule.active &&
    writerSchedule.linkedTaskId !== undefined &&
    writerSchedule.linkedTaskId === consumerSchedule.linkedTaskId &&
    writerSchedule.linkedTaskStepNumber !== undefined &&
    consumerSchedule.linkedTaskStepNumber !== undefined &&
    writerSchedule.linkedTaskStepNumber < consumerSchedule.linkedTaskStepNumber
  );
}

export type AnalyzeDatasourceSchedulesInput = {
  lineage: PublishedDatasourceFlowLineage;
  flowTasks: FlowRunTask[];
  linkedTasks: LinkedTask[];
  extractRefreshTasks: ExtractRefreshTask[];
  runsByFlowId?: Map<string, FlowRun[]>;
  nowMs?: number;
  hasScheduleVisibilityGaps: boolean;
  lookbackHours: number;
};

/**
 * Evaluates a shared published data source for multi-refresh and cross-flow
 * timing skew risks using Metadata API lineage, flow/linked/extract schedules,
 * and optional recent flow run history.
 */
export function analyzeDatasourceSchedules({
  lineage,
  flowTasks,
  linkedTasks,
  extractRefreshTasks,
  runsByFlowId,
  nowMs = Date.now(),
  hasScheduleVisibilityGaps,
  lookbackHours,
}: AnalyzeDatasourceSchedulesInput): DatasourceScheduleAnalysis {
  const writerFlowIds = new Set(lineage.upstreamFlows.map((f) => f.luid));
  const consumerFlowIds = new Set(lineage.downstreamFlows.map((f) => f.luid));

  const flowTasksByFlowId = new Map<string, FlowRunTask[]>();
  for (const task of flowTasks) {
    const flowId = task.flow?.id;
    if (!flowId) continue;
    const list = flowTasksByFlowId.get(flowId) ?? [];
    list.push(task);
    flowTasksByFlowId.set(flowId, list);
  }

  const linkedStepsByFlowId = new Map<string, LinkedTaskStepIndex[]>();
  for (const linkedTask of linkedTasks) {
    for (let idx = 0; idx < linkedTask.steps.length; idx += 1) {
      const step = linkedTask.steps[idx];
      const flowId = step.flow?.id ?? step.flowRunTask?.flow?.id;
      if (!flowId) continue;
      const list = linkedStepsByFlowId.get(flowId) ?? [];
      list.push({
        linkedTask,
        stepNumber: step.stepNumber ?? idx + 1,
        flowId,
        taskId: step.flowRunTask?.id ?? step.id ?? `${linkedTask.id}:step:${idx + 1}`,
        consecutiveFailedCount: step.flowRunTask?.consecutiveFailedCount,
      });
      linkedStepsByFlowId.set(flowId, list);
    }
  }

  const matchingExtractTasks = extractRefreshTasks.filter(
    (task) => task.datasource?.id === lineage.luid,
  );

  const relevantFlowTasks = flowTasks.filter(
    (t) => !!t.flow?.id && (writerFlowIds.has(t.flow.id) || consumerFlowIds.has(t.flow.id)),
  );
  const relevantLinkedTasks = linkedTasks.filter((lt) =>
    lt.steps.some((step) => {
      const id = step.flow?.id ?? step.flowRunTask?.flow?.id;
      return !!id && (writerFlowIds.has(id) || consumerFlowIds.has(id));
    }),
  );

  const windowStartMs = computeReferenceWindowStartMs({
    nowMs,
    flowTasks: relevantFlowTasks,
    linkedTasks: relevantLinkedTasks,
    extractRefreshTasks: matchingExtractTasks,
  });

  // Build writer flow analyses & refresh source schedules.
  const allRefreshSchedules: RefreshSourceSchedule[] = [];
  const writers: WriterFlowAnalysis[] = lineage.upstreamFlows.map((flow) => {
    const schedules: RefreshSourceSchedule[] = [];

    for (const task of flowTasksByFlowId.get(flow.luid) ?? []) {
      const entry: RefreshSourceSchedule = {
        sourceType: 'flow_task',
        taskId: task.id,
        flowId: flow.luid,
        flowName: flow.name,
        lineageRole: flow.lineageRole,
        ...(task.consecutiveFailedCount !== undefined
          ? { consecutiveFailedCount: task.consecutiveFailedCount }
          : {}),
        schedule: expandScheduleSummary(task.schedule, windowStartMs),
      };
      schedules.push(entry);
      allRefreshSchedules.push(entry);
    }

    for (const stepRef of linkedStepsByFlowId.get(flow.luid) ?? []) {
      const entry: RefreshSourceSchedule = {
        sourceType: 'linked_task',
        taskId: stepRef.taskId,
        flowId: flow.luid,
        flowName: flow.name,
        lineageRole: flow.lineageRole,
        linkedTaskId: stepRef.linkedTask.id,
        linkedTaskStepNumber: stepRef.stepNumber,
        ...(stepRef.consecutiveFailedCount !== undefined
          ? { consecutiveFailedCount: stepRef.consecutiveFailedCount }
          : {}),
        schedule: expandScheduleSummary(
          stepRef.linkedTask.schedule,
          windowStartMs,
          24,
          stepRef.linkedTask.state,
        ),
      };
      schedules.push(entry);
      allRefreshSchedules.push(entry);
    }

    const observedRuns = runsByFlowId
      ? summarizeObservedRuns(runsByFlowId.get(flow.luid))
      : undefined;

    return {
      luid: flow.luid,
      name: flow.name,
      ...(flow.projectName ? { projectName: flow.projectName } : {}),
      ...(flow.owner ? { owner: flow.owner } : {}),
      lineageRole: flow.lineageRole,
      scheduleVisibility: schedules.length > 0 ? 'scheduled' : 'unscheduled_or_hidden',
      schedules,
      ...(observedRuns ? { observedRuns } : {}),
    };
  });

  const extractRefreshSchedules: RefreshSourceSchedule[] = matchingExtractTasks.map((task) => {
    const entry: RefreshSourceSchedule = {
      sourceType: 'extract_refresh_task',
      taskId: task.id,
      ...(task.type ? { refreshType: task.type } : {}),
      ...(task.consecutiveFailedCount !== undefined
        ? { consecutiveFailedCount: task.consecutiveFailedCount }
        : {}),
      schedule: expandScheduleSummary(task.schedule, windowStartMs),
    };
    allRefreshSchedules.push(entry);
    return entry;
  });

  // Build consumer flow analyses.
  const consumers: ConsumerFlowAnalysis[] = lineage.downstreamFlows.map((flow) => {
    const schedules: ConsumerFlowScheduleEntry[] = [];
    let serializedWithAnyWriter = false;

    for (const task of flowTasksByFlowId.get(flow.luid) ?? []) {
      schedules.push({
        sourceType: 'flow_task',
        taskId: task.id,
        ...(task.consecutiveFailedCount !== undefined
          ? { consecutiveFailedCount: task.consecutiveFailedCount }
          : {}),
        serializedWithWriterIds: [],
        schedule: expandScheduleSummary(task.schedule, windowStartMs),
      });
    }

    for (const stepRef of linkedStepsByFlowId.get(flow.luid) ?? []) {
      const serializedWriters = getSerializedWriterIds(
        stepRef.linkedTask,
        stepRef.stepNumber,
        writerFlowIds,
      );
      if (serializedWriters.length > 0) {
        serializedWithAnyWriter = true;
      }
      schedules.push({
        sourceType: 'linked_task',
        taskId: stepRef.taskId,
        linkedTaskId: stepRef.linkedTask.id,
        linkedTaskStepNumber: stepRef.stepNumber,
        ...(stepRef.consecutiveFailedCount !== undefined
          ? { consecutiveFailedCount: stepRef.consecutiveFailedCount }
          : {}),
        serializedWithWriterIds: serializedWriters,
        schedule: expandScheduleSummary(
          stepRef.linkedTask.schedule,
          windowStartMs,
          24,
          stepRef.linkedTask.state,
        ),
      });
    }

    const observedRuns = runsByFlowId
      ? summarizeObservedRuns(runsByFlowId.get(flow.luid))
      : undefined;

    return {
      luid: flow.luid,
      name: flow.name,
      ...(flow.projectName ? { projectName: flow.projectName } : {}),
      ...(flow.owner ? { owner: flow.owner } : {}),
      lineageRole: flow.lineageRole,
      scheduleVisibility: schedules.length > 0 ? 'scheduled' : 'unscheduled_or_hidden',
      serializedWithAnyWriterInLinkedTask: serializedWithAnyWriter,
      schedules,
      ...(observedRuns ? { observedRuns } : {}),
    };
  });

  const activeRefreshSchedules = allRefreshSchedules.filter((s) => s.schedule.active);
  const activeConsumerSchedules = consumers.flatMap((consumer) =>
    consumer.schedules.filter((s) => s.schedule.active).map((entry) => ({ consumer, entry })),
  );

  const knownDailyRefreshRates = activeRefreshSchedules
    .map((s) => s.schedule.estimatedRunsPerDay)
    .filter((rate): rate is number => rate !== null);
  const totalEstimatedRefreshRunsPerDay =
    activeRefreshSchedules.length === 0
      ? 0
      : knownDailyRefreshRates.length > 0
        ? Number(knownDailyRefreshRates.reduce((sum, v) => sum + v, 0).toFixed(2))
        : null;

  const findings: SkewFinding[] = [];
  const directWriters = writers.filter((w) => w.lineageRole === 'direct_or_terminal');
  const directConsumers = consumers.filter((c) => c.lineageRole === 'direct_or_entry');

  // 1. Multiple upstream writer flows targeting the same published datasource.
  if (writers.length >= 2) {
    const activeWriterCount = writers.filter(
      (w) => w.schedules.some((s) => s.schedule.active) || (w.observedRuns?.successCount ?? 0) > 0,
    ).length;
    findings.push({
      code: 'MULTIPLE_WRITER_FLOWS',
      severity: directWriters.length >= 2 || activeWriterCount >= 2 ? 'high' : 'medium',
      basis: 'mixed',
      summary: `${writers.length} upstream Prep flows (${directWriters.length} direct/terminal) are linked upstream of published data source "${lineage.name}", creating a multi-writer overwrite and timing-drift surface.`,
      evidence: {
        writerCount: writers.length,
        directOrTerminalWriterCount: directWriters.length,
        activeOrRecentlyRunWriterCount: activeWriterCount,
        writers: writers.map((w) => ({
          luid: w.luid,
          name: w.name,
          lineageRole: w.lineageRole,
          activeScheduleCount: w.schedules.filter((s) => s.schedule.active).length,
        })),
      },
    });
  }

  // 2. Multiple active refresh schedules updating the datasource.
  if (activeRefreshSchedules.length >= 2) {
    const distinctSourceTypes = [...new Set(activeRefreshSchedules.map((s) => s.sourceType))];
    const distinctWriterIds = [
      ...new Set(activeRefreshSchedules.map((s) => s.flowId).filter((id): id is string => !!id)),
    ];
    findings.push({
      code: 'MULTIPLE_ACTIVE_REFRESH_SCHEDULES',
      severity: consumers.length >= 2 ? 'high' : 'medium',
      basis: 'scheduled',
      summary: `${activeRefreshSchedules.length} active schedules can refresh "${lineage.name}" (across ${distinctSourceTypes.join(', ')}), increasing the chance of repeated updates between downstream flow runs.`,
      evidence: {
        activeRefreshScheduleCount: activeRefreshSchedules.length,
        sourceTypes: distinctSourceTypes,
        distinctWriterFlowCount: distinctWriterIds.length,
        schedules: activeRefreshSchedules.map((s) => ({
          sourceType: s.sourceType,
          taskId: s.taskId,
          ...(s.flowId ? { flowId: s.flowId, flowName: s.flowName } : {}),
          ...(s.linkedTaskId
            ? { linkedTaskId: s.linkedTaskId, stepNumber: s.linkedTaskStepNumber }
            : {}),
          frequency: s.schedule.frequency,
          nextRunAt: s.schedule.nextRunAt,
          estimatedRunsPerDay: s.schedule.estimatedRunsPerDay,
        })),
      },
    });
  }

  // 3. High-frequency multi-refresh cadence on a shared published datasource.
  if (
    consumers.length >= 2 &&
    totalEstimatedRefreshRunsPerDay !== null &&
    totalEstimatedRefreshRunsPerDay >= 2
  ) {
    findings.push({
      code: 'HIGH_FREQUENCY_MULTI_REFRESH',
      severity: totalEstimatedRefreshRunsPerDay >= 4 ? 'high' : 'medium',
      basis: 'scheduled',
      summary: `"${lineage.name}" is consumed by ${consumers.length} Prep flows and is scheduled to refresh approximately ${totalEstimatedRefreshRunsPerDay} times per day; downstream flows running at different times are likely to read different snapshots.`,
      evidence: {
        consumerFlowCount: consumers.length,
        totalEstimatedRefreshRunsPerDay,
        activeRefreshScheduleCount: activeRefreshSchedules.length,
      },
    });
  }

  // Build projected 24h event timelines for scheduled comparisons.
  const projectedRefreshEvents: ScheduledEvent[] = activeRefreshSchedules.flatMap((source) =>
    source.schedule.projectedRunTimesUtc.map((atIso) => ({
      atMs: Date.parse(atIso),
      atIso,
      sourceType: source.sourceType,
      taskId: source.taskId,
      ...(source.flowId ? { flowId: source.flowId, flowName: source.flowName } : {}),
      ...(source.linkedTaskId
        ? { linkedTaskId: source.linkedTaskId, linkedTaskStepNumber: source.linkedTaskStepNumber }
        : {}),
    })),
  );
  projectedRefreshEvents.sort((a, b) => a.atMs - b.atMs);

  const projectedConsumerEvents: Array<
    ScheduledEvent & { flowId: string; flowName: string; serializedWithWriterIds: string[] }
  > = activeConsumerSchedules.flatMap(({ consumer, entry }) =>
    entry.schedule.projectedRunTimesUtc.map((atIso) => ({
      atMs: Date.parse(atIso),
      atIso,
      sourceType: entry.sourceType,
      taskId: entry.taskId,
      flowId: consumer.luid,
      flowName: consumer.name,
      ...(entry.linkedTaskId
        ? { linkedTaskId: entry.linkedTaskId, linkedTaskStepNumber: entry.linkedTaskStepNumber }
        : {}),
      serializedWithWriterIds: entry.serializedWithWriterIds,
    })),
  );
  projectedConsumerEvents.sort((a, b) => a.atMs - b.atMs);

  // 4. Downstream consumer schedules split across an intermediate refresh (core cross-flow skew).
  const linkedTaskById = new Map(relevantLinkedTasks.map((lt) => [lt.id, lt]));
  const splitExamples: Array<Record<string, unknown>> = [];
  const seenSplitRefreshKeys = new Set<string>();
  for (const refreshEvent of projectedRefreshEvents) {
    const beforeEvents: typeof projectedConsumerEvents = [];
    const afterEvents: typeof projectedConsumerEvents = [];

    for (const cEvent of projectedConsumerEvents) {
      if (
        refreshEvent.linkedTaskId &&
        cEvent.linkedTaskId === refreshEvent.linkedTaskId &&
        refreshEvent.linkedTaskStepNumber !== undefined &&
        cEvent.linkedTaskStepNumber !== undefined &&
        refreshEvent.linkedTaskStepNumber < cEvent.linkedTaskStepNumber
      ) {
        // Coordinated step inside the same linked task runs right after its writer.
        continue;
      }
      if (cEvent.atMs < refreshEvent.atMs) {
        beforeEvents.push(cEvent);
      } else if (cEvent.atMs > refreshEvent.atMs) {
        afterEvents.push(cEvent);
      }
    }

    const splitBeforeByFlow = new Map<
      string,
      { flowId: string; flowName: string; atIso: string }
    >();
    const splitAfterByFlow = new Map<string, { flowId: string; flowName: string; atIso: string }>();
    for (const before of beforeEvents) {
      for (const after of afterEvents) {
        if (before.flowId === after.flowId) continue;
        if (areEventsInSameLinkedTaskBatch(linkedTaskById, before, after, writerFlowIds)) {
          continue;
        }
        const existingBefore = splitBeforeByFlow.get(before.flowId);
        if (!existingBefore || Date.parse(existingBefore.atIso) < before.atMs) {
          splitBeforeByFlow.set(before.flowId, {
            flowId: before.flowId,
            flowName: before.flowName,
            atIso: before.atIso,
          });
        }
        const existingAfter = splitAfterByFlow.get(after.flowId);
        if (!existingAfter || Date.parse(existingAfter.atIso) > after.atMs) {
          splitAfterByFlow.set(after.flowId, {
            flowId: after.flowId,
            flowName: after.flowName,
            atIso: after.atIso,
          });
        }
      }
    }

    const dedupeKey = `${refreshEvent.atIso}|${refreshEvent.taskId}`;
    if (
      splitBeforeByFlow.size > 0 &&
      splitAfterByFlow.size > 0 &&
      !seenSplitRefreshKeys.has(dedupeKey)
    ) {
      seenSplitRefreshKeys.add(dedupeKey);
      if (splitExamples.length < MAX_FINDING_EXAMPLES) {
        splitExamples.push({
          refreshAtUtc: refreshEvent.atIso,
          refreshSourceType: refreshEvent.sourceType,
          refreshTaskId: refreshEvent.taskId,
          ...(refreshEvent.flowId
            ? { refreshFlowId: refreshEvent.flowId, refreshFlowName: refreshEvent.flowName }
            : {}),
          consumersBeforeRefresh: [...splitBeforeByFlow.values()],
          consumersAfterRefresh: [...splitAfterByFlow.values()],
        });
      }
    }
  }

  if (splitExamples.length > 0) {
    findings.push({
      code: 'CONSUMER_SCHEDULES_SPLIT_ACROSS_REFRESH',
      severity: 'high',
      basis: 'scheduled',
      summary: `Scheduled downstream Prep flows consuming "${lineage.name}" are split before and after ${seenSplitRefreshKeys.size} projected refresh occurrence(s), meaning flows in the same cycle can read different versions of the data source and produce discrepant figures.`,
      evidence: {
        splitRefreshOccurrenceCount: seenSplitRefreshKeys.size,
        examples: splitExamples,
      },
    });
  }

  // 5. Refresh and consumer schedule window overlaps (unserialized).
  const writerBufferMsByFlowId = new Map<string, number>();
  for (const writer of writers) {
    const observedMaxMs =
      writer.observedRuns?.maxDurationSeconds !== undefined
        ? writer.observedRuns.maxDurationSeconds * 1000
        : DEFAULT_OVERLAP_BUFFER_MS;
    writerBufferMsByFlowId.set(
      writer.luid,
      Math.max(DEFAULT_OVERLAP_BUFFER_MS, Math.min(observedMaxMs, MAX_OVERLAP_BUFFER_MS)),
    );
  }

  const overlapExamples: Array<Record<string, unknown>> = [];
  const seenOverlapPairs = new Set<string>();
  for (const refreshEvent of projectedRefreshEvents) {
    const bufferMs = refreshEvent.flowId
      ? (writerBufferMsByFlowId.get(refreshEvent.flowId) ?? DEFAULT_OVERLAP_BUFFER_MS)
      : DEFAULT_OVERLAP_BUFFER_MS;

    for (const cEvent of projectedConsumerEvents) {
      if (refreshEvent.flowId && cEvent.serializedWithWriterIds.includes(refreshEvent.flowId)) {
        if (refreshEvent.linkedTaskId && refreshEvent.linkedTaskId === cEvent.linkedTaskId) {
          continue;
        }
      }
      const deltaMs = cEvent.atMs - refreshEvent.atMs;
      // Risky when consumer starts at the same time as or within the writer's execution buffer after refresh start.
      if (deltaMs >= -5 * MS_PER_MINUTE && deltaMs <= bufferMs) {
        const pairKey = `${refreshEvent.taskId}|${cEvent.flowId}|${refreshEvent.atIso}`;
        if (!seenOverlapPairs.has(pairKey)) {
          seenOverlapPairs.add(pairKey);
          if (overlapExamples.length < MAX_FINDING_EXAMPLES) {
            overlapExamples.push({
              refreshAtUtc: refreshEvent.atIso,
              consumerAtUtc: cEvent.atIso,
              deltaMinutes: Number((deltaMs / MS_PER_MINUTE).toFixed(1)),
              bufferMinutes: Math.round(bufferMs / MS_PER_MINUTE),
              refreshSourceType: refreshEvent.sourceType,
              ...(refreshEvent.flowId
                ? { refreshFlowId: refreshEvent.flowId, refreshFlowName: refreshEvent.flowName }
                : {}),
              consumerFlowId: cEvent.flowId,
              consumerFlowName: cEvent.flowName,
            });
          }
        }
      }
    }
  }

  if (overlapExamples.length > 0) {
    findings.push({
      code: 'REFRESH_CONSUMER_WINDOW_OVERLAP',
      severity: 'high',
      basis: 'scheduled',
      summary: `${seenOverlapPairs.size} projected consumer flow run(s) start simultaneously with or within the refresh buffer window of "${lineage.name}" without Linked Task serialization.`,
      evidence: {
        overlapCount: seenOverlapPairs.size,
        examples: overlapExamples,
      },
    });
  }

  // 6. Uncoordinated writer -> consumer flow schedules (both have active schedules not serialized together in an active Linked Task).
  const activeScheduledWriters = writers.filter((w) => w.schedules.some((s) => s.schedule.active));
  const activeScheduledConsumers = consumers.filter((c) =>
    c.schedules.some((s) => s.schedule.active),
  );
  const uncoordinatedPairs: Array<{
    writerFlowId: string;
    writerFlowName: string;
    consumerFlowId: string;
    consumerFlowName: string;
  }> = [];
  for (const writer of activeScheduledWriters) {
    const writerActiveSchedules = writer.schedules.filter((s) => s.schedule.active);
    for (const consumer of activeScheduledConsumers) {
      const consumerActiveSchedules = consumer.schedules.filter((s) => s.schedule.active);
      const hasUncoordinatedActivePair = writerActiveSchedules.some((ws) =>
        consumerActiveSchedules.some((cs) => !areSchedulesSerializedInLinkedTask(ws, cs)),
      );
      if (hasUncoordinatedActivePair) {
        uncoordinatedPairs.push({
          writerFlowId: writer.luid,
          writerFlowName: writer.name,
          consumerFlowId: consumer.luid,
          consumerFlowName: consumer.name,
        });
      }
    }
  }
  if (uncoordinatedPairs.length > 0) {
    findings.push({
      code: 'UNCOORDINATED_FLOW_CHAIN',
      severity: 'medium',
      basis: 'scheduled',
      summary: `${uncoordinatedPairs.length} active writer-to-consumer flow pair(s) around "${lineage.name}" run on independent schedules rather than a serialized Prep Linked Task.`,
      evidence: {
        uncoordinatedPairCount: uncoordinatedPairs.length,
        pairs: uncoordinatedPairs.slice(0, MAX_FINDING_EXAMPLES),
      },
    });
  }

  // 7-10. Observed recent run analysis (when run history was fetched).
  if (runsByFlowId) {
    const writerSuccessRuns: Array<{
      flowId: string;
      flowName: string;
      runId: string;
      startedAtMs: number;
      completedAtMs: number;
      startedAt: string;
      completedAt: string;
    }> = [];
    const writerAllRunsWithBounds: Array<{
      flowId: string;
      flowName: string;
      runId: string;
      status: string;
      startedAtMs: number;
      completedAtMs: number;
      startedAt: string;
      completedAt: string;
    }> = [];
    const writerFailures: Array<{
      flowId: string;
      flowName: string;
      runId: string;
      startedAt?: string;
      completedAt?: string;
      failureReason?: string;
    }> = [];

    for (const writer of writers) {
      for (const run of runsByFlowId.get(writer.luid) ?? []) {
        if (run.status === 'Failed') {
          writerFailures.push({
            flowId: writer.luid,
            flowName: writer.name,
            runId: run.id,
            ...(run.startedAt ? { startedAt: run.startedAt } : {}),
            ...(run.completedAt ? { completedAt: run.completedAt } : {}),
            ...(run.failureReason?.available ? { failureReason: run.failureReason.message } : {}),
          });
        }
        const startMs = parseIsoMs(run.startedAt);
        const endMs =
          parseIsoMs(run.completedAt) ?? (run.status === 'InProgress' ? nowMs : startMs);
        if (startMs !== null && endMs !== null) {
          const normalizedEnd = Math.max(startMs, endMs);
          writerAllRunsWithBounds.push({
            flowId: writer.luid,
            flowName: writer.name,
            runId: run.id,
            status: run.status ?? 'Unknown',
            startedAtMs: startMs,
            completedAtMs: normalizedEnd,
            startedAt: new Date(startMs).toISOString(),
            completedAt: new Date(normalizedEnd).toISOString(),
          });
          if (run.status === 'Success' && parseIsoMs(run.completedAt) !== null) {
            writerSuccessRuns.push({
              flowId: writer.luid,
              flowName: writer.name,
              runId: run.id,
              startedAtMs: startMs,
              completedAtMs: normalizedEnd,
              startedAt: new Date(startMs).toISOString(),
              completedAt: new Date(normalizedEnd).toISOString(),
            });
          }
        }
      }
    }

    const consumerRunsWithBounds: Array<{
      flowId: string;
      flowName: string;
      runId: string;
      status: string;
      startedAtMs: number;
      completedAtMs: number;
      startedAt: string;
      completedAt: string;
    }> = [];
    for (const consumer of consumers) {
      for (const run of runsByFlowId.get(consumer.luid) ?? []) {
        if (run.status === 'Cancelled') continue;
        const startMs = parseIsoMs(run.startedAt);
        const endMs =
          parseIsoMs(run.completedAt) ?? (run.status === 'InProgress' ? nowMs : startMs);
        if (startMs !== null && endMs !== null) {
          const normalizedEnd = Math.max(startMs, endMs);
          consumerRunsWithBounds.push({
            flowId: consumer.luid,
            flowName: consumer.name,
            runId: run.id,
            status: run.status ?? 'Unknown',
            startedAtMs: startMs,
            completedAtMs: normalizedEnd,
            startedAt: new Date(startMs).toISOString(),
            completedAt: new Date(normalizedEnd).toISOString(),
          });
        }
      }
    }

    // 7. Observed interleaving: consumer A runs before a writer Success completion, consumer B runs after it within 24h.
    writerSuccessRuns.sort((a, b) => a.completedAtMs - b.completedAtMs);
    const interleavedExamples: Array<Record<string, unknown>> = [];
    let interleavedCount = 0;
    for (const wRun of writerSuccessRuns) {
      const before = consumerRunsWithBounds
        .filter(
          (c) =>
            c.startedAtMs < wRun.completedAtMs && wRun.completedAtMs - c.startedAtMs <= MS_PER_DAY,
        )
        .sort((a, b) => b.startedAtMs - a.startedAtMs);
      const after = consumerRunsWithBounds
        .filter(
          (c) =>
            c.startedAtMs >= wRun.completedAtMs && c.startedAtMs - wRun.completedAtMs <= MS_PER_DAY,
        )
        .sort((a, b) => a.startedAtMs - b.startedAtMs);

      const distinctBefore = new Map<string, (typeof before)[number]>();
      for (const c of before) {
        if (!distinctBefore.has(c.flowId)) distinctBefore.set(c.flowId, c);
      }
      const distinctAfter = new Map<string, (typeof after)[number]>();
      for (const c of after) {
        if (!distinctAfter.has(c.flowId)) distinctAfter.set(c.flowId, c);
      }

      let hasDistinctConsumerSplit = false;
      for (const bId of distinctBefore.keys()) {
        for (const aId of distinctAfter.keys()) {
          if (bId !== aId) {
            hasDistinctConsumerSplit = true;
            break;
          }
        }
        if (hasDistinctConsumerSplit) break;
      }

      if (hasDistinctConsumerSplit) {
        interleavedCount += 1;
        if (interleavedExamples.length < MAX_FINDING_EXAMPLES) {
          interleavedExamples.push({
            writerFlowId: wRun.flowId,
            writerFlowName: wRun.flowName,
            writerRunId: wRun.runId,
            writerCompletedAt: wRun.completedAt,
            consumersBefore: [...distinctBefore.values()].slice(0, 5).map((c) => ({
              flowId: c.flowId,
              flowName: c.flowName,
              runId: c.runId,
              startedAt: c.startedAt,
            })),
            consumersAfter: [...distinctAfter.values()].slice(0, 5).map((c) => ({
              flowId: c.flowId,
              flowName: c.flowName,
              runId: c.runId,
              startedAt: c.startedAt,
            })),
          });
        }
      }
    }

    if (interleavedCount > 0) {
      findings.push({
        code: 'OBSERVED_INTERLEAVED_REFRESH_AND_CONSUMERS',
        severity: 'high',
        basis: 'observed_runs',
        summary: `In the last ${lookbackHours}h, ${interleavedCount} successful writer flow completion(s) occurred between runs of different downstream Prep flows consuming "${lineage.name}", indicating different flows likely processed different snapshots.`,
        evidence: {
          interleavedRefreshCount: interleavedCount,
          examples: interleavedExamples,
        },
      });
    }

    // 8. Observed concurrent execution windows (writer-consumer or writer-writer).
    const concurrentExamples: Array<Record<string, unknown>> = [];
    let concurrentCount = 0;
    for (const wRun of writerAllRunsWithBounds) {
      for (const cRun of consumerRunsWithBounds) {
        if (wRun.startedAtMs <= cRun.completedAtMs && cRun.startedAtMs <= wRun.completedAtMs) {
          concurrentCount += 1;
          if (concurrentExamples.length < MAX_FINDING_EXAMPLES) {
            concurrentExamples.push({
              kind: 'writer_and_consumer',
              writerFlowId: wRun.flowId,
              writerFlowName: wRun.flowName,
              writerRunId: wRun.runId,
              writerWindow: [wRun.startedAt, wRun.completedAt],
              consumerFlowId: cRun.flowId,
              consumerFlowName: cRun.flowName,
              consumerRunId: cRun.runId,
              consumerWindow: [cRun.startedAt, cRun.completedAt],
            });
          }
        }
      }
    }
    for (let i = 0; i < writerAllRunsWithBounds.length; i += 1) {
      for (let j = i + 1; j < writerAllRunsWithBounds.length; j += 1) {
        const a = writerAllRunsWithBounds[i];
        const b = writerAllRunsWithBounds[j];
        if (a.flowId === b.flowId) continue;
        if (a.startedAtMs <= b.completedAtMs && b.startedAtMs <= a.completedAtMs) {
          concurrentCount += 1;
          if (concurrentExamples.length < MAX_FINDING_EXAMPLES) {
            concurrentExamples.push({
              kind: 'multiple_writers',
              writerAFlowId: a.flowId,
              writerAFlowName: a.flowName,
              writerARunId: a.runId,
              writerAWindow: [a.startedAt, a.completedAt],
              writerBFlowId: b.flowId,
              writerBFlowName: b.flowName,
              writerBRunId: b.runId,
              writerBWindow: [b.startedAt, b.completedAt],
            });
          }
        }
      }
    }

    if (concurrentCount > 0) {
      findings.push({
        code: 'OBSERVED_CONCURRENT_WRITER_AND_CONSUMER',
        severity: 'high',
        basis: 'observed_runs',
        summary: `Observed ${concurrentCount} overlapping execution window(s) involving upstream writer flows for "${lineage.name}" during the last ${lookbackHours}h.`,
        evidence: {
          overlapCount: concurrentCount,
          examples: concurrentExamples,
        },
      });
    }

    // 9. Observed multiple writer refreshes in the lookback window.
    const distinctRunWriterIds = new Set(writerSuccessRuns.map((r) => r.flowId));
    const observedRunsPerDay = Number(
      (writerSuccessRuns.length / Math.max(lookbackHours / 24, 1 / 24)).toFixed(2),
    );
    if (
      distinctRunWriterIds.size >= 2 ||
      (consumers.length >= 2 && writerSuccessRuns.length >= 2 && observedRunsPerDay >= 2)
    ) {
      findings.push({
        code: 'OBSERVED_MULTIPLE_WRITER_RUNS_IN_WINDOW',
        severity: distinctRunWriterIds.size >= 2 ? 'high' : 'medium',
        basis: 'observed_runs',
        summary: `${writerSuccessRuns.length} successful upstream writer run(s) across ${distinctRunWriterIds.size} flow(s) refreshed "${lineage.name}" in the last ${lookbackHours}h (~${observedRunsPerDay}/day).`,
        evidence: {
          successfulWriterRunCount: writerSuccessRuns.length,
          distinctWriterFlowCount: distinctRunWriterIds.size,
          observedRunsPerDay,
          lookbackHours,
        },
      });
    }

    // 10a. Observed writer failures (combined below with consecutiveFailedCount).
    const failingTasks = allRefreshSchedules.filter((s) => (s.consecutiveFailedCount ?? 0) > 0);
    if (writerFailures.length > 0 || failingTasks.length > 0) {
      const maxConsecutive = Math.max(0, ...failingTasks.map((t) => t.consecutiveFailedCount ?? 0));
      findings.push({
        code: 'WRITER_FAILURES_AFFECTING_SHARED_DATASOURCE',
        severity: maxConsecutive >= 2 || writerFailures.length >= 2 ? 'high' : 'medium',
        basis:
          writerFailures.length > 0 && failingTasks.length > 0
            ? 'mixed'
            : writerFailures.length > 0
              ? 'observed_runs'
              : 'scheduled',
        summary: `Upstream refresh failure(s) detected for shared data source "${lineage.name}" (${writerFailures.length} failed run(s) in lookback window, ${failingTasks.length} task(s) with consecutive failures), which can leave downstream flows reading stale data.`,
        evidence: {
          failedRunCount: writerFailures.length,
          failingTaskCount: failingTasks.length,
          maxConsecutiveFailedCount: maxConsecutive,
          recentFailures: writerFailures.slice(0, MAX_FINDING_EXAMPLES),
          failingTasks: failingTasks.map((t) => ({
            sourceType: t.sourceType,
            taskId: t.taskId,
            ...(t.flowId ? { flowId: t.flowId, flowName: t.flowName } : {}),
            consecutiveFailedCount: t.consecutiveFailedCount,
          })),
        },
      });
    }
  } else {
    // 10b. Task-only consecutive failure signal when flow runs were not fetched.
    const failingTasks = allRefreshSchedules.filter((s) => (s.consecutiveFailedCount ?? 0) > 0);
    if (failingTasks.length > 0) {
      const maxConsecutive = Math.max(...failingTasks.map((t) => t.consecutiveFailedCount ?? 0));
      findings.push({
        code: 'WRITER_FAILURES_AFFECTING_SHARED_DATASOURCE',
        severity: maxConsecutive >= 2 ? 'high' : 'medium',
        basis: 'scheduled',
        summary: `${failingTasks.length} refresh schedule task(s) for "${lineage.name}" report consecutive failures (max ${maxConsecutive}), risking stale reads by downstream flows.`,
        evidence: {
          failingTaskCount: failingTasks.length,
          maxConsecutiveFailedCount: maxConsecutive,
          failingTasks: failingTasks.map((t) => ({
            sourceType: t.sourceType,
            taskId: t.taskId,
            ...(t.flowId ? { flowId: t.flowId, flowName: t.flowName } : {}),
            consecutiveFailedCount: t.consecutiveFailedCount,
          })),
        },
      });
    }
  }

  // Deterministic risk scoring.
  const severityWeight: Record<SkewFindingSeverity, number> = {
    high: 30,
    medium: 12,
    low: 4,
    info: 0,
  };
  const riskScore = Math.min(
    100,
    findings.reduce((sum, finding) => sum + severityWeight[finding.severity], 0),
  );

  let riskLevel: RiskLevel;
  if (findings.some((f) => f.severity === 'high')) {
    riskLevel = 'high';
  } else if (findings.some((f) => f.severity === 'medium')) {
    riskLevel = 'medium';
  } else if (
    hasScheduleVisibilityGaps ||
    lineage.upstreamFlowsTruncated ||
    lineage.downstreamFlowsTruncated ||
    (writers.length > 0 && activeRefreshSchedules.length === 0) ||
    (consumers.length > 0 && activeConsumerSchedules.length === 0)
  ) {
    riskLevel = 'unknown';
  } else {
    riskLevel = 'low';
  }

  return {
    datasource: {
      luid: lineage.luid,
      name: lineage.name,
      ...(lineage.projectName ? { projectName: lineage.projectName } : {}),
      ...(lineage.hasExtracts !== undefined ? { hasExtracts: lineage.hasExtracts } : {}),
      ...(lineage.extractLastRefreshTime
        ? { extractLastRefreshTime: lineage.extractLastRefreshTime }
        : {}),
      ...(lineage.extractLastIncrementalUpdateTime
        ? { extractLastIncrementalUpdateTime: lineage.extractLastIncrementalUpdateTime }
        : {}),
      ...(lineage.extractLastUpdateTime
        ? { extractLastUpdateTime: lineage.extractLastUpdateTime }
        : {}),
      ...(lineage.owner ? { owner: lineage.owner } : {}),
    },
    metrics: {
      upstreamWriterFlowCount: writers.length,
      directOrTerminalWriterFlowCount: directWriters.length,
      downstreamConsumerFlowCount: consumers.length,
      directOrEntryConsumerFlowCount: directConsumers.length,
      activeRefreshScheduleCount: activeRefreshSchedules.length,
      activeConsumerScheduleCount: activeConsumerSchedules.length,
      totalEstimatedRefreshRunsPerDay,
      upstreamFlowsTruncated: lineage.upstreamFlowsTruncated,
      downstreamFlowsTruncated: lineage.downstreamFlowsTruncated,
    },
    riskLevel,
    riskScore,
    findings,
    writers,
    extractRefreshSchedules,
    consumers,
  };
}
