import type { WebToolName } from '../toolName.js';

// The one list MCP keeps: which TK tools it offers and the v1 tool each replaces. The v1 group sets
// the scopes, and INCLUDE_TOOLS/EXCLUDE_TOOLS keep working with the names admins already use. TK owns
// each tool's description, schemas and annotations. Kept free of runtime imports so request-time
// middleware can map a TK tool name to its group without an import cycle.
export const OFFERED_KNOWLEDGE_TOOLS = {
  get_node: { group: 'query-knowledge-context' },
  search_edges: { group: 'query-knowledge-context' },
  query_graph: { group: 'query-knowledge-context' },
  get_lineage: { group: 'query-knowledge-context' },
  get_node_impact: { group: 'query-knowledge-context' },
  calculated_field_duplications: { group: 'query-knowledge-context' },
  list_graphs: { group: 'inspect-knowledge-context' },
  search_semantic_statements: { group: 'inspect-knowledge-context' },
  create_semantic_statements: { group: 'manage-knowledge-context' },
  update_semantic_statements: { group: 'manage-knowledge-context' },
  delete_semantic_statements: { group: 'manage-knowledge-context', destructive: true },
} as const satisfies Record<string, { group: WebToolName; destructive?: true }>;

export type KnowledgeToolName = keyof typeof OFFERED_KNOWLEDGE_TOOLS;

export const WRITE_KNOWLEDGE_GROUP = 'manage-knowledge-context' satisfies WebToolName;

export function isOfferedKnowledgeTool(name: string): name is KnowledgeToolName {
  return Object.hasOwn(OFFERED_KNOWLEDGE_TOOLS, name);
}
