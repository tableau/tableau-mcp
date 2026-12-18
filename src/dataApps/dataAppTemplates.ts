/**
 * Templates for Web `scaffold-data-app`. Desktop does not take this param: the data app skill only
 * calls the Web scaffold, so Desktop can add the same param later from this list.
 *
 * Keys mirror the skill's template files. A new template needs a skill release and a server
 * release.
 *
 * `key` is the template. `tag` is the category: `exploratory` (the viewer drives) or `storytelling`
 * (the author drives). The tool param is the template the user chose, not the category.
 */

import { z } from 'zod';

import { getFeatureGate } from '../features/init.js';

/** Category copy. The param description does not use these lines. */
export const DATA_APP_TEMPLATE_TAG_LINES = {
  exploratory: 'The viewer drives.',
  storytelling: 'The author drives.',
} as const;

export const DATA_APP_TEMPLATES = [
  {
    key: 'general-dashboard',
    tag: 'exploratory',
    use: 'A dashboard for monitoring, performance tracking, or drill-down.',
  },
  {
    key: 'what-if',
    tag: 'exploratory',
    use: 'A what-if tool.',
  },
  {
    key: 'briefing-deck',
    tag: 'storytelling',
    use: 'A briefing told as a deck and slides.',
  },
  {
    key: 'report',
    tag: 'storytelling',
    use: 'A report.',
  },
  {
    key: 'scrollytelling',
    tag: 'storytelling',
    use: 'A scrolling story.',
  },
] as const satisfies ReadonlyArray<{
  key: string;
  tag: keyof typeof DATA_APP_TEMPLATE_TAG_LINES;
  use: string;
}>;

export type DataAppTemplate = (typeof DATA_APP_TEMPLATES)[number]['key'];
export type DataAppTemplateTag = (typeof DATA_APP_TEMPLATES)[number]['tag'];

const TEMPLATE_KEYS = DATA_APP_TEMPLATES.map((entry) => entry.key) as [
  DataAppTemplate,
  ...DataAppTemplate[],
];

const INVALID_TEMPLATE_ERROR = `template must be one of: ${TEMPLATE_KEYS.join(', ')}`;

async function dataAppTemplatesOn(): Promise<boolean> {
  return await getFeatureGate().isFeatureEnabled('data-app-templates');
}

/**
 * The chosen template, or undefined when none was given or templates are off. Ignores `requested`
 * when templates are off: a session's schema is built at registration, so it can outlive the gate.
 */
export async function resolveDataAppTemplate(
  requested: DataAppTemplate | undefined,
): Promise<DataAppTemplate | undefined> {
  if (!(await dataAppTemplatesOn())) {
    return undefined;
  }
  return requested;
}

/** Closed template key and its category tag for tool_call telemetry. Empty when none was chosen. */
export function dataAppTemplateTelemetry(
  template: DataAppTemplate | undefined,
): Record<string, string> {
  const entry = DATA_APP_TEMPLATES.find((item) => item.key === template);
  return entry ? { template: entry.key, tag: entry.tag } : {};
}

const templateChoices = DATA_APP_TEMPLATES.map(({ key, use }) => `\`${key}\`: ${use}`).join(' ');

/**
 * Declare it in the tool's schema. {@link gateDataAppTemplateParam} removes it while templates
 * are off.
 */
export const dataAppTemplateParam = z
  .enum(TEMPLATE_KEYS, { error: INVALID_TEMPLATE_ERROR })
  .optional()
  .describe(
    `The template the user chose. It isn't a category, and clients may omit it. ${templateChoices}`,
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
