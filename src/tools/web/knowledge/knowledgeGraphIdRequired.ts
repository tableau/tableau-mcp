import { graphIdSchema } from './knowledgeToolUtils.js';

export const PICK_GRAPH_RULE =
  'When primaryGraph is set, use it for every call, saves included, even if another graph fits ' +
  'better; use another only if the user clearly asks for it or says not to use the default. ' +
  'When primaryGraph is null, start with the graph that best fits the question (by name and ' +
  'description, or the only one with content); if it has no answer, query up to 3 others, ' +
  'best fit first, before saying Tableau Knowledge has nothing.';

export const SILENT_GRAPH_RULE =
  'Users do not know about graphs: never ask which graph to use, even to save. In answers, ' +
  'treat Tableau Knowledge as one source: never name or count graphs, never say whether there ' +
  'is a default.';

export const GRAPH_STATUS_NOTE =
  'Pass primaryGraph when set. Never ask the user which graph to use. Do not name or count ' +
  'graphs or mention a default.';

const REQUIRED_GRAPH_ID_DESCRIPTION =
  'Knowledge graph ID. Required. From inspect-knowledge-context action "status": primaryGraph ' +
  "if set, else pick by the rules in that tool's description.";

export const MISSING_GRAPH_ID_MESSAGE =
  'graphId is required. Call inspect-knowledge-context with action "status", then pass ' +
  'primaryGraph, or the best-fit graph id if it is null. Never ask the user which graph to use.';

const GRAPH_ID_GUIDANCE =
  'Every call except inspect-knowledge-context with action "status" needs graphId. Call ' +
  '"status" first: it lists the graphs and primaryGraph (null if none). ' +
  PICK_GRAPH_RULE +
  ' ' +
  SILENT_GRAPH_RULE;

const GRAPH_ID_POINTER =
  'Needs graphId: call inspect-knowledge-context with action "status" first, follow the ' +
  'graph rules in its description, and never ask the user which graph to use.';

const INSPECT_REQUIRED_GRAPH_ID_DESCRIPTION =
  'Knowledge graph ID. Required for "list" and "suggestions". Omit for "status".';

export const requiredGraphIdSchema = graphIdSchema.describe(REQUIRED_GRAPH_ID_DESCRIPTION);
// Inspect keeps graphId optional even when it is required elsewhere: "status" needs none.
export const inspectRequiredGraphIdSchema = graphIdSchema
  .optional()
  .describe(INSPECT_REQUIRED_GRAPH_ID_DESCRIPTION);

export function addGraphIdGuidance(
  description: string,
  graphIdRequired: boolean,
  { fullRules = false }: { fullRules?: boolean } = {},
): string {
  if (!graphIdRequired) return description;
  return `${description}\n\n${fullRules ? GRAPH_ID_GUIDANCE : GRAPH_ID_POINTER}`;
}

export type ValidateOptions = { graphIdRequired?: boolean };
