import { describe, expect, it } from 'vitest';

import {
  parseGetFlowRunTasksResponse,
  parseGetLinkedTasksResponse,
  parseListExtractRefreshTasksResponse,
} from './tasksApi.js';

describe('parseListExtractRefreshTasksResponse', () => {
  it('accepts Tableau empty tasks: {} by normalizing to task: []', () => {
    const data = parseListExtractRefreshTasksResponse({ tasks: {} });
    expect(data.tasks).toEqual({ task: [] });
  });

  it('does not change responses that already include task as array', () => {
    const entry = {
      extractRefresh: {
        id: 't1',
        datasource: { id: 'd1' },
      },
    };
    const data = parseListExtractRefreshTasksResponse({ tasks: { task: [entry] } });
    expect(data.tasks).toEqual({ task: [entry] });
  });

  it('normalizes single task object to array', () => {
    const entry = {
      extractRefresh: {
        id: 't1',
        datasource: { id: 'd1' },
      },
    };
    const data = parseListExtractRefreshTasksResponse({ tasks: { task: entry } });
    expect(data.tasks).toEqual({ task: [entry] });
  });

  it('coerces hours and minutes from strings to numbers in interval array', () => {
    const entry = {
      extractRefresh: {
        id: 't1',
        datasource: { id: 'd1' },
        schedule: {
          frequency: 'Hourly',
          frequencyDetails: {
            intervals: {
              interval: [{ hours: '08', minutes: '30' }],
            },
          },
        },
      },
    };
    const data = parseListExtractRefreshTasksResponse({ tasks: { task: [entry] } });
    expect(data.tasks).toEqual({
      task: [
        {
          extractRefresh: {
            id: 't1',
            datasource: { id: 'd1' },
            schedule: {
              frequency: 'Hourly',
              frequencyDetails: {
                intervals: {
                  interval: [{ hours: 8, minutes: 30 }],
                },
              },
            },
          },
        },
      ],
    });
  });
});

describe('parseGetFlowRunTasksResponse', () => {
  it('accepts Tableau empty tasks: {} by normalizing to task: []', () => {
    const data = parseGetFlowRunTasksResponse({ tasks: {} });
    expect(data.tasks).toEqual({ task: [] });
  });

  it('does not change responses that already include task as array', () => {
    const entry = {
      flowRun: { id: 't1', flow: { id: 'f1', name: 'Flow One' } },
    };
    const data = parseGetFlowRunTasksResponse({ tasks: { task: [entry] } });
    expect(data.tasks).toEqual({ task: [entry] });
  });

  it('normalizes a single flowRun task object to an array', () => {
    const entry = {
      flowRun: { id: 't1', flow: { id: 'f1' } },
    };
    const data = parseGetFlowRunTasksResponse({ tasks: { task: entry } });
    expect(data.tasks).toEqual({ task: [entry] });
  });
});

describe('parseGetLinkedTasksResponse', () => {
  it('accepts empty linkedTasks objects', () => {
    expect(parseGetLinkedTasksResponse({ linkedTasks: {} })).toEqual({ linkedTasks: [] });
    expect(parseGetLinkedTasksResponse({})).toEqual({ linkedTasks: [] });
  });

  it('normalizes nested linkedTaskSteps and sorts steps by stepNumber', () => {
    const parsed = parseGetLinkedTasksResponse({
      linkedTasks: {
        linkedTask: {
          id: 'lt-1',
          numSteps: '2',
          schedule: {
            id: 'sched-1',
            frequency: 'Daily',
            state: 'Active',
            nextRunAt: '2026-12-07T06:00:00Z',
          },
          linkedTaskSteps: {
            linkedTaskStep: [
              {
                id: 'step-2',
                stepNumber: '2',
                stopDownstreamTasksOnFailure: 'true',
                task: {
                  flowRun: {
                    id: 'fr-2',
                    flow: { id: 'flow-consumer', name: 'Consumer Flow' },
                  },
                },
              },
              {
                id: 'step-1',
                stepNumber: '1',
                stopDownstreamTasksOnFailure: 'true',
                task: {
                  flowRun: {
                    id: 'fr-1',
                    consecutiveFailedCount: '1',
                    flow: { id: 'flow-writer', name: 'Writer Flow' },
                  },
                },
              },
            ],
          },
        },
      },
    });

    expect(parsed.linkedTasks).toHaveLength(1);
    expect(parsed.linkedTasks[0].numSteps).toBe(2);
    expect(parsed.linkedTasks[0].steps.map((s) => s.stepNumber)).toEqual([1, 2]);
    expect(parsed.linkedTasks[0].steps[0].flow).toEqual({
      id: 'flow-writer',
      name: 'Writer Flow',
    });
    expect(parsed.linkedTasks[0].steps[0].flowRunTask?.consecutiveFailedCount).toBe(1);
    expect(parsed.linkedTasks[0].steps[1].stopDownstreamTasksOnFailure).toBe(true);
  });

  it('preserves task-level state/status on linked tasks when schedule state is omitted', () => {
    const parsed = parseGetLinkedTasksResponse({
      linkedTasks: {
        linkedTask: [
          {
            id: 'lt-suspended',
            state: 'Suspended',
            schedule: { frequency: 'Daily', nextRunAt: '2026-12-07T06:00:00Z' },
            linkedTaskSteps: [],
          },
          {
            id: 'lt-paused',
            status: 'Paused',
            schedule: { frequency: 'Daily' },
            linkedTaskSteps: [],
          },
        ],
      },
    });

    expect(parsed.linkedTasks.map((t) => ({ id: t.id, state: t.state }))).toEqual([
      { id: 'lt-suspended', state: 'Suspended' },
      { id: 'lt-paused', state: 'Paused' },
    ]);
  });
});
