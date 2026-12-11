import { z } from 'zod';

import { extractRefreshScheduleSchema } from './extractRefreshTask.js';
import { flowRunTaskSchema } from './flowRunTask.js';
import { looseBooleanFalsy } from './looseBoolean.js';

/**
 * A single step inside a Tableau Prep scheduled Linked Task
 * (`GET /sites/:siteId/tasks/linked`).
 */
export const linkedTaskStepSchema = z.object({
  id: z.string().optional(),
  stepNumber: z.coerce.number().int().positive().optional(),
  stopDownstreamTasksOnFailure: looseBooleanFalsy.optional(),
  flowRunTask: flowRunTaskSchema.optional(),
  flow: z
    .object({
      id: z.string(),
      name: z.string().optional(),
    })
    .optional(),
});

export type LinkedTaskStep = z.infer<typeof linkedTaskStepSchema>;

/**
 * Normalized Tableau Prep Linked Task schedule (`GET /sites/:siteId/tasks/linked`).
 *
 * Linked tasks run multiple Prep flows sequentially under a single schedule.
 * Knowing whether an upstream writer flow and a downstream consumer flow share
 * the same linked task (and in which step order) distinguishes coordinated flow
 * chains from independent schedules that can drift apart.
 */
export const linkedTaskSchema = z.object({
  id: z.string(),
  state: z.string().optional(),
  numSteps: z.coerce.number().int().nonnegative().optional(),
  schedule: extractRefreshScheduleSchema.optional(),
  steps: z.array(linkedTaskStepSchema),
});

export type LinkedTask = z.infer<typeof linkedTaskSchema>;
