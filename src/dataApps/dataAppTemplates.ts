/**
 * Shared so Web and Desktop scaffold-data-app offer the same templates. Every template gets the
 * same workspace; the client's skills pick a format within the template (such as a deck) and build
 * it.
 */

import { z } from 'zod';

import { getFeatureGate } from '../features/init.js';

const DATA_APP_TEMPLATES = {
  exploratory:
    'The viewer drives. The app takes no position on the findings: it gives people the controls to ask their own questions and find their own answers, and they come back to it as the numbers change. Fits asks for a dashboard, monitoring or performance tracking, drill-down, or a what-if tool.',
  storytelling:
    'The author drives. The app has a point of view and walks an audience through findings in a set order, with the data as evidence. Fits asks for a deck, slides, a briefing, a report, or a scrolling story.',
} as const;

export type DataAppTemplate = keyof typeof DATA_APP_TEMPLATES;

export type AvailableDataAppTemplate = { template: DataAppTemplate; use: string };

const AVAILABLE_DATA_APP_TEMPLATES: AvailableDataAppTemplate[] = Object.entries(
  DATA_APP_TEMPLATES,
).map(([template, use]) => ({ template: template as DataAppTemplate, use }));

async function dataAppTemplatesOn(): Promise<boolean> {
  return await getFeatureGate().isFeatureEnabled('data-app-templates');
}

export type ResolvedDataAppTemplate = {
  template?: DataAppTemplate;
  availableTemplates?: AvailableDataAppTemplate[];
};

/**
 * The template to build from, or the templates to offer when none was picked. Ignores `requested`
 * when templates are off: a session's schema is built at registration, so it can outlive the gate.
 */
export async function resolveDataAppTemplate(
  requested: DataAppTemplate | undefined,
): Promise<ResolvedDataAppTemplate> {
  if (!(await dataAppTemplatesOn())) {
    return {};
  }
  return requested ? { template: requested } : { availableTemplates: AVAILABLE_DATA_APP_TEMPLATES };
}

/** Declare it in the tool's schema; {@link gateDataAppTemplateParam} removes it while templates are off. */
export const dataAppTemplateParam = z
  .enum(Object.keys(DATA_APP_TEMPLATES) as [DataAppTemplate, ...DataAppTemplate[]])
  .optional()
  .describe(
    `Optional data app template, which says who drives the app. Pass the one that fits the request, then build the app from that template. Templates: ${AVAILABLE_DATA_APP_TEMPLATES.map(
      ({ template, use }) => `\`${template}\`: ${use}`,
    ).join(' ')}`,
  );

/**
 * The tool stays typed with `template`, so its callback can destructure it; while templates are
 * off it is always undefined.
 */
export async function gateDataAppTemplateParam<S extends { template: typeof dataAppTemplateParam }>(
  paramsSchema: S,
): Promise<S> {
  if (await dataAppTemplatesOn()) {
    return paramsSchema;
  }
  const { template: _template, ...rest } = paramsSchema;
  return rest as unknown as S;
}
