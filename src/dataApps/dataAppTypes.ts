/**
 * Shared so Web and Desktop scaffold-data-app offer the same types. Every type gets the same
 * workspace; the client's skills pick a template within the type (such as a deck) and build it.
 */

import { z } from 'zod';

import { getFeatureGate } from '../features/init.js';

const DATA_APP_TYPES = {
  exploratory:
    'The viewer drives. The app takes no position on the findings: it gives people the controls to ask their own questions and find their own answers, and they come back to it as the numbers change. Fits asks for a dashboard, monitoring or performance tracking, drill-down, or a what-if tool.',
  storytelling:
    'The author drives. The app has a point of view and walks an audience through findings in a set order, with the data as evidence. Fits asks for a deck, slides, a briefing, a report, or a scrolling story.',
} as const;

export type DataAppType = keyof typeof DATA_APP_TYPES;

export type AvailableDataAppType = { type: DataAppType; use: string };

const AVAILABLE_DATA_APP_TYPES: AvailableDataAppType[] = Object.entries(DATA_APP_TYPES).map(
  ([type, use]) => ({ type: type as DataAppType, use }),
);

async function dataAppTypesOn(): Promise<boolean> {
  return await getFeatureGate().isFeatureEnabled('data-app-types');
}

export type ResolvedDataAppType = { type?: DataAppType; availableTypes?: AvailableDataAppType[] };

/**
 * The type to build with, or the types to offer when none was picked. Ignores `requested` when
 * types are off: a session's schema is built at registration, so it can outlive the gate.
 */
export async function resolveDataAppType(
  requested: DataAppType | undefined,
): Promise<ResolvedDataAppType> {
  if (!(await dataAppTypesOn())) {
    return {};
  }
  return requested ? { type: requested } : { availableTypes: AVAILABLE_DATA_APP_TYPES };
}

/** Declare it in the tool's schema; {@link gateDataAppTypeParam} removes it while types are off. */
export const dataAppTypeParam = z
  .enum(Object.keys(DATA_APP_TYPES) as [DataAppType, ...DataAppType[]])
  .optional()
  .describe(
    `Optional data app type, which says who drives the app. Pass the one that fits the request, then build the app as that type. Types: ${AVAILABLE_DATA_APP_TYPES.map(
      ({ type, use }) => `\`${type}\`: ${use}`,
    ).join(' ')}`,
  );

/**
 * The tool stays typed with `type`, so its callback can destructure it; while types are off it is
 * always undefined.
 */
export async function gateDataAppTypeParam<S extends { type: typeof dataAppTypeParam }>(
  paramsSchema: S,
): Promise<S> {
  if (await dataAppTypesOn()) {
    return paramsSchema;
  }
  const { type: _type, ...rest } = paramsSchema;
  return rest as unknown as S;
}
