import { makeApi, makeEndpoint, ZodiosEndpointDefinitions } from '@zodios/core';
import { z } from 'zod';

import { pathParam } from '../../routeSafety/ids.js';
import {
  extractRefreshTaskSchema,
  updateCloudExtractRefreshTaskRequestSchema,
  updateCloudExtractRefreshTaskResponseSchema,
} from '../types/extractRefreshTask.js';
import { flowRunTaskSchema } from '../types/flowRunTask.js';
import { runFlowJobResponseSchema } from '../types/job.js';
import { LinkedTask, linkedTaskSchema, LinkedTaskStep } from '../types/linkedTask.js';
import { looseBooleanFalsy } from '../types/looseBoolean.js';

const taskEntrySchema = z.object({
  extractRefresh: extractRefreshTaskSchema,
});

const flowRunTaskEntrySchema = z.object({
  flowRun: flowRunTaskSchema,
});

/**
 * Tableau API response schema with transform to normalize different response shapes:
 * - `{ tasks: { task: [...] } }` → normalized to `{ tasks: { task: [...] } }`
 * - `{ tasks: { task: {...} } }` → normalized to `{ tasks: { task: [{...}] } }`
 * - `{ tasks: [...] }` → normalized to `{ tasks: { task: [...] } }`
 * - `{ tasks: {} }` → normalized to `{ tasks: { task: [] } }`
 */
const listExtractRefreshTasksBodySchema = z.object({
  tasks: z.union([
    z.object({
      task: z.union([z.array(taskEntrySchema), taskEntrySchema.transform((task) => [task])]),
    }),
    z.array(taskEntrySchema).transform((tasks) => ({ task: tasks })),
    z.object({}).transform(() => ({ task: [] })),
  ]),
});

export type ListExtractRefreshTasksBody = z.infer<typeof listExtractRefreshTasksBodySchema>;

/** Parse response using Zod schema with built-in transforms for normalization. */
export function parseListExtractRefreshTasksResponse(raw: unknown): ListExtractRefreshTasksBody {
  return listExtractRefreshTasksBodySchema.parse(raw);
}

/**
 * List Extract Refresh Tasks in Site
 * GET /api/api-version/sites/site-id/tasks/extractRefreshes
 * Returns a list of extract refresh tasks for the site (datasource and workbook extracts).
 * Tableau Cloud scope: tableau:tasks:read
 * @see https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_jobs_tasks_and_schedules.htm#list_extract_refresh_tasks
 */
const listExtractRefreshTasksEndpoint = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/tasks/extractRefreshes',
  alias: 'listExtractRefreshTasks',
  description:
    'Returns a list of extract refresh tasks for the site. Each task is for a data source or workbook extract and includes schedule information (frequency, next run time).',
  parameters: [pathParam('siteId', 'segment')],
  response: listExtractRefreshTasksBodySchema,
});

/**
 * Tableau API response schema for "Get Flow Run Tasks", normalized the same way
 * as {@link listExtractRefreshTasksBodySchema}:
 * - `{ tasks: { task: [...] } }` → as-is
 * - `{ tasks: { task: {...} } }` → wrapped in an array
 * - `{ tasks: [...] }` → normalized to `{ tasks: { task: [...] } }`
 * - `{ tasks: {} }` → normalized to `{ tasks: { task: [] } }`
 */
const getFlowRunTasksBodySchema = z.object({
  tasks: z.union([
    z.object({
      task: z.union([
        z.array(flowRunTaskEntrySchema),
        flowRunTaskEntrySchema.transform((task) => [task]),
      ]),
    }),
    z.array(flowRunTaskEntrySchema).transform((tasks) => ({ task: tasks })),
    z.object({}).transform(() => ({ task: [] })),
  ]),
});

export type GetFlowRunTasksBody = z.infer<typeof getFlowRunTasksBodySchema>;

/** Parse response using Zod schema with built-in transforms for normalization. */
export function parseGetFlowRunTasksResponse(raw: unknown): GetFlowRunTasksBody {
  return getFlowRunTasksBodySchema.parse(raw);
}

/**
 * Get Flow Run Tasks
 * GET /api/api-version/sites/site-id/tasks/runFlow
 * Returns the list of scheduled flow run tasks for the site. Each task describes
 * the schedule for a flow (frequency, next run time) plus the flow it targets.
 * Tableau Cloud scope: tableau:flow_tasks:read
 * @see https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_flow.htm#get_flow_run_tasks
 */
const getFlowRunTasksEndpoint = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/tasks/runFlow',
  alias: 'getFlowRunTasks',
  description:
    'Returns the list of scheduled flow run tasks for the site. Each task includes the flow it targets and schedule information (frequency, next run time).',
  parameters: [pathParam('siteId', 'segment')],
  response: getFlowRunTasksBodySchema,
});

/**
 * Delete Extract Refresh Task
 * DELETE /api/api-version/sites/site-id/tasks/extractRefreshes/task-id
 * Deletes an extract refresh task.
 * Tableau Cloud scope: tableau:tasks:delete
 * @see https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_extract_and_encryption.htm#delete_extract_refresh_task
 */
const deleteExtractRefreshTaskEndpoint = makeEndpoint({
  method: 'delete',
  path: '/sites/:siteId/tasks/extractRefreshes/:taskId',
  alias: 'deleteExtractRefreshTask',
  description: 'Deletes an extract refresh task on the specified site.',
  parameters: [pathParam('siteId', 'segment'), pathParam('taskId')],
  response: z.void(),
});

/**
 * Update Cloud Extract Refresh Task
 * POST /api/api-version/sites/site-id/tasks/extractRefreshes/task-id
 * Updates the schedule of an extract refresh task on Tableau Cloud (API 3.20+).
 * The endpoint shares the path with delete-extract-refresh-task and uses POST for the update verb.
 * Tableau Cloud only — not available on Tableau Server.
 * Tableau Cloud scope: tableau:tasks:update
 * @see https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_extract_and_encryption.htm#update_cloud_extract_refresh_task
 */
const updateCloudExtractRefreshTaskEndpoint = makeEndpoint({
  method: 'post',
  path: '/sites/:siteId/tasks/extractRefreshes/:taskId',
  alias: 'updateCloudExtractRefreshTask',
  description: 'Updates the schedule of an extract refresh task on Tableau Cloud.',
  parameters: [
    pathParam('siteId', 'segment'),
    pathParam('taskId'),
    {
      name: 'body',
      type: 'Body',
      schema: updateCloudExtractRefreshTaskRequestSchema,
    },
  ],
  response: updateCloudExtractRefreshTaskResponseSchema,
});

const getFlowRunTaskEndpoint = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/tasks/runFlow/:taskId',
  alias: 'getFlowRunTask',
  description: 'Returns a single scheduled flow run task by id.',
  parameters: [pathParam('siteId', 'segment'), pathParam('taskId')],
  response: z.object({
    task: z.object({
      flowRun: flowRunTaskSchema,
    }),
  }),
});

const runFlowTaskEndpoint = makeEndpoint({
  method: 'post',
  path: '/sites/:siteId/tasks/runFlow/:taskId/runNow',
  alias: 'runFlowTask',
  description:
    'Runs an existing scheduled flow run task immediately and returns the async background job.',
  parameters: [pathParam('siteId', 'segment'), pathParam('taskId')],
  response: runFlowJobResponseSchema,
});

const rawLinkedTaskStepSchema = z
  .object({
    id: z.string().optional(),
    stepNumber: z.coerce.number().int().positive().optional(),
    stopDownstreamTasksOnFailure: looseBooleanFalsy.optional(),
    task: z
      .object({
        flowRun: flowRunTaskSchema.optional(),
      })
      .optional(),
    flowRun: flowRunTaskSchema.optional(),
  })
  .passthrough();

type RawLinkedTaskStep = z.infer<typeof rawLinkedTaskStepSchema>;

const rawLinkedTaskStepsContainerSchema = z
  .object({
    linkedTaskStep: z.union([z.array(rawLinkedTaskStepSchema), rawLinkedTaskStepSchema]).optional(),
    linkedTaskSteps: z
      .union([z.array(rawLinkedTaskStepSchema), rawLinkedTaskStepSchema])
      .optional(),
    step: z.union([z.array(rawLinkedTaskStepSchema), rawLinkedTaskStepSchema]).optional(),
  })
  .passthrough();

const rawLinkedTaskSchema = z
  .object({
    id: z.string(),
    state: z.string().optional(),
    status: z.string().optional(),
    numSteps: z.coerce.number().int().nonnegative().optional(),
    schedule: extractRefreshTaskSchema.shape.schedule,
    linkedTaskSteps: z
      .union([
        z.array(rawLinkedTaskStepSchema),
        rawLinkedTaskStepsContainerSchema,
        rawLinkedTaskStepSchema,
      ])
      .optional(),
  })
  .passthrough();

function toArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function normalizeRawLinkedTask(raw: z.infer<typeof rawLinkedTaskSchema>): LinkedTask {
  let rawSteps: RawLinkedTaskStep[] = [];
  if (raw.linkedTaskSteps !== undefined) {
    if (Array.isArray(raw.linkedTaskSteps)) {
      rawSteps = raw.linkedTaskSteps;
    } else {
      const container = rawLinkedTaskStepsContainerSchema.safeParse(raw.linkedTaskSteps);
      const nested = container.success
        ? [
            ...toArray(container.data.linkedTaskStep),
            ...toArray(container.data.linkedTaskSteps),
            ...toArray(container.data.step),
          ]
        : [];
      if (nested.length > 0) {
        rawSteps = nested;
      } else {
        const single = rawLinkedTaskStepSchema.safeParse(raw.linkedTaskSteps);
        if (
          single.success &&
          (single.data.task || single.data.flowRun || single.data.stepNumber !== undefined)
        ) {
          rawSteps = [single.data];
        }
      }
    }
  }

  const steps: LinkedTaskStep[] = rawSteps
    .map((step) => {
      const flowRunTask = step.task?.flowRun ?? step.flowRun;
      return {
        ...(step.id !== undefined && { id: step.id }),
        ...(step.stepNumber !== undefined && { stepNumber: step.stepNumber }),
        ...(step.stopDownstreamTasksOnFailure !== undefined && {
          stopDownstreamTasksOnFailure: step.stopDownstreamTasksOnFailure,
        }),
        ...(flowRunTask !== undefined && { flowRunTask }),
        ...(flowRunTask?.flow !== undefined && { flow: flowRunTask.flow }),
      };
    })
    .sort(
      (a, b) =>
        (a.stepNumber ?? Number.MAX_SAFE_INTEGER) - (b.stepNumber ?? Number.MAX_SAFE_INTEGER),
    );

  const taskState = raw.state ?? raw.status;
  return linkedTaskSchema.parse({
    id: raw.id,
    ...(taskState !== undefined && { state: taskState }),
    ...(raw.numSteps !== undefined && { numSteps: raw.numSteps }),
    ...(raw.schedule !== undefined && { schedule: raw.schedule }),
    steps,
  });
}

const getLinkedTasksBodySchema = z.object({
  linkedTasks: z
    .union([
      z.array(rawLinkedTaskSchema),
      rawLinkedTaskSchema.transform((task) => [task]),
      z
        .object({
          linkedTask: z.union([z.array(rawLinkedTaskSchema), rawLinkedTaskSchema]).optional(),
          linkedTasks: z.union([z.array(rawLinkedTaskSchema), rawLinkedTaskSchema]).optional(),
        })
        .transform((container) => [
          ...toArray(container.linkedTask),
          ...toArray(container.linkedTasks),
        ]),
      z.object({}).transform(() => [] as Array<z.infer<typeof rawLinkedTaskSchema>>),
    ])
    .optional()
    .default([]),
});

export type GetLinkedTasksBody = { linkedTasks: LinkedTask[] };

/** Parse and normalize Tableau's Get Linked Tasks response across XML-to-JSON envelope shapes. */
export function parseGetLinkedTasksResponse(raw: unknown): GetLinkedTasksBody {
  const parsed = getLinkedTasksBodySchema.parse(raw);
  return {
    linkedTasks: parsed.linkedTasks.map(normalizeRawLinkedTask),
  };
}

/**
 * Get Linked Tasks
 * GET /api/api-version/sites/site-id/tasks/linked
 * Returns the list of scheduled Prep linked tasks for the site (REST API 3.15+, Data Management).
 * Tableau Cloud scope: tableau:linked_tasks:read (added in API 3.27).
 * @see https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_flow.htm#get_linked_tasks
 */
const getLinkedTasksEndpoint = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/tasks/linked',
  alias: 'getLinkedTasks',
  description:
    'Returns the list of scheduled Prep linked tasks for the site, including schedule metadata and ordered flow steps.',
  parameters: [pathParam('siteId', 'segment')],
  response: getLinkedTasksBodySchema,
});

const tasksApi = makeApi([
  listExtractRefreshTasksEndpoint,
  getFlowRunTasksEndpoint,
  getLinkedTasksEndpoint,
  deleteExtractRefreshTaskEndpoint,
  updateCloudExtractRefreshTaskEndpoint,
  getFlowRunTaskEndpoint,
  runFlowTaskEndpoint,
]);
export const tasksApis = [...tasksApi] as const satisfies ZodiosEndpointDefinitions;
