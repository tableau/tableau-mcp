import type { WebToolName } from '../toolName.js';

// The one list MCP keeps: which TK tools it offers and the v1 tool each replaces. The v1 tool sets
// the scopes (see getScopeConfig in scopes.ts), and INCLUDE_TOOLS/EXCLUDE_TOOLS keep working with the
// names admins already use. TK owns each tool's description, schemas and annotations. Kept free of
// runtime imports so scopes.ts can import it without an import cycle.
export const OFFERED_KNOWLEDGE_TOOLS = {
  'knowledge-list-graphs': { group: 'inspect-knowledge-context' },
  'knowledge-query-graph': { group: 'query-knowledge-context' },
  'knowledge-list-business-preferences': { group: 'inspect-knowledge-context' },
  'knowledge-get-asset': { group: 'query-knowledge-context' },
  'knowledge-get-lineage': { group: 'query-knowledge-context' },
  'knowledge-find-duplicate-calculations': { group: 'query-knowledge-context' },
  'knowledge-create-business-preference': { group: 'manage-knowledge-context' },
  'knowledge-update-business-preference': { group: 'manage-knowledge-context' },
  'knowledge-delete-business-preference': { group: 'manage-knowledge-context' },
} as const satisfies Record<string, { group: WebToolName }>;

export type KnowledgeToolName = keyof typeof OFFERED_KNOWLEDGE_TOOLS;

export const WRITE_KNOWLEDGE_GROUP = 'manage-knowledge-context' satisfies WebToolName;

export function isOfferedKnowledgeTool(name: string): name is KnowledgeToolName {
  return Object.hasOwn(OFFERED_KNOWLEDGE_TOOLS, name);
}

type ToolLists = { includeTools: ReadonlyArray<string>; excludeTools: ReadonlyArray<string> };

/** A TK tool can be listed by its own name or by the name of the v1 tool it replaces. */
export function isKnowledgeToolListed(
  name: KnowledgeToolName,
  { includeTools, excludeTools }: ToolLists,
): boolean {
  const { group } = OFFERED_KNOWLEDGE_TOOLS[name];
  if (excludeTools.includes(name) || excludeTools.includes(group)) return false;
  return includeTools.length === 0 || includeTools.includes(name) || includeTools.includes(group);
}

/** Lets a v1 tool pass INCLUDE_TOOLS when only some of its TK tools are listed. */
export function includesKnowledgeToolOf(
  v1ToolName: string,
  includeTools: ReadonlyArray<string>,
): boolean {
  return includeTools.some(
    (name) => isOfferedKnowledgeTool(name) && OFFERED_KNOWLEDGE_TOOLS[name].group === v1ToolName,
  );
}

/** A v1 tool bundles all its TK tools, so as v1 it is kept only when the lists allow each of them. */
export function isV1ToolFullyListed(v1ToolName: string, lists: ToolLists): boolean {
  return (Object.keys(OFFERED_KNOWLEDGE_TOOLS) as KnowledgeToolName[]).every(
    (name) =>
      OFFERED_KNOWLEDGE_TOOLS[name].group !== v1ToolName || isKnowledgeToolListed(name, lists),
  );
}
