import { z } from 'zod';

const metadataOwnerSchema = z.object({
  luid: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  username: z.string().nullable().optional(),
});

const linkedFlowRefSchema = z.object({
  luid: z.string().nullable().optional(),
});

const metadataUpstreamFlowNodeSchema = z.object({
  luid: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  owner: metadataOwnerSchema.nullish(),
  downstreamFlows: z.array(linkedFlowRefSchema).nullish(),
});

const metadataDownstreamFlowNodeSchema = z.object({
  luid: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  owner: metadataOwnerSchema.nullish(),
  upstreamFlows: z.array(linkedFlowRefSchema).nullish(),
});

const flowConnectionPageInfoSchema = z
  .object({
    hasNextPage: z.boolean().optional(),
  })
  .nullish();

const upstreamFlowsConnectionSchema = z
  .object({
    totalCount: z.number().int().nonnegative().optional(),
    pageInfo: flowConnectionPageInfoSchema,
    nodes: z.array(metadataUpstreamFlowNodeSchema).nullish(),
  })
  .nullish();

const downstreamFlowsConnectionSchema = z
  .object({
    totalCount: z.number().int().nonnegative().optional(),
    pageInfo: flowConnectionPageInfoSchema,
    nodes: z.array(metadataDownstreamFlowNodeSchema).nullish(),
  })
  .nullish();

const publishedDatasourceNodeSchema = z.object({
  luid: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  hasExtracts: z.boolean().nullable().optional(),
  extractLastRefreshTime: z.string().nullable().optional(),
  extractLastIncrementalUpdateTime: z.string().nullable().optional(),
  extractLastUpdateTime: z.string().nullable().optional(),
  owner: metadataOwnerSchema.nullish(),
  tags: z.array(z.object({ name: z.string().nullable().optional() })).nullish(),
  upstreamFlowsConnection: upstreamFlowsConnectionSchema,
  downstreamFlowsConnection: downstreamFlowsConnectionSchema,
});

const graphqlErrorSchema = z.object({
  message: z.string().optional(),
});

const publishedDatasourceFlowLineageResponseSchema = z.object({
  data: z
    .object({
      publishedDatasourcesConnection: z
        .object({
          totalCount: z.number().int().nonnegative().optional(),
          pageInfo: z
            .object({
              hasNextPage: z.boolean().optional(),
              endCursor: z.string().nullable().optional(),
            })
            .nullish(),
          nodes: z.array(publishedDatasourceNodeSchema).nullish(),
        })
        .nullish(),
    })
    .nullish(),
  errors: z.array(graphqlErrorSchema).nullish(),
});

export type FlowOwnerSummary = {
  luid: string;
  name?: string;
  username?: string;
};

export type UpstreamFlowRole = 'direct_or_terminal' | 'upstream_of_another_writer';
export type DownstreamFlowRole = 'direct_or_entry' | 'downstream_of_another_consumer';

export type CatalogFlowRef = {
  luid: string;
  name: string;
  projectName?: string;
  owner?: FlowOwnerSummary;
  lineageRole: UpstreamFlowRole | DownstreamFlowRole;
};

export type PublishedDatasourceFlowLineage = {
  luid: string;
  name: string;
  projectName?: string;
  hasExtracts?: boolean;
  extractLastRefreshTime?: string;
  extractLastIncrementalUpdateTime?: string;
  extractLastUpdateTime?: string;
  owner?: FlowOwnerSummary;
  tags: string[];
  upstreamFlows: Array<CatalogFlowRef & { lineageRole: UpstreamFlowRole }>;
  downstreamFlows: Array<CatalogFlowRef & { lineageRole: DownstreamFlowRole }>;
  upstreamFlowsTotalCount: number;
  downstreamFlowsTotalCount: number;
  upstreamFlowsTruncated: boolean;
  downstreamFlowsTruncated: boolean;
};

export type PublishedDatasourceFlowLineagePage = {
  datasources: PublishedDatasourceFlowLineage[];
  totalCount?: number;
  hasNextPage: boolean;
  endCursor?: string;
  graphqlErrors: string[];
};

function toOwner(
  owner: z.infer<typeof metadataOwnerSchema> | null | undefined,
): FlowOwnerSummary | undefined {
  if (!owner?.luid) {
    return undefined;
  }
  return {
    luid: owner.luid,
    ...(owner.name ? { name: owner.name } : {}),
    ...(owner.username ? { username: owner.username } : {}),
  };
}

function toGraphqlStringArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(', ')}]`;
}

/**
 * Builds the Metadata API GraphQL query retrieving published data sources alongside
 * their upstream (writer) and downstream (consumer) Tableau Prep flows.
 *
 * `upstreamFlows` and `downstreamFlows` in Tableau's Metadata API are transitive
 * rollups. Fetching each upstream flow's `downstreamFlows { luid }` and each
 * downstream flow's `upstreamFlows { luid }` lets us distinguish flows closest to
 * the data source from flows separated by another flow in the same lineage set.
 */
export function buildPublishedDatasourceFlowLineageQuery({
  datasourceLuids,
  first = 100,
  after,
  flowsFirst = 100,
}: {
  datasourceLuids?: readonly string[];
  first?: number;
  after?: string;
  flowsFirst?: number;
}): string {
  const args: string[] = [`first: ${first}`];
  if (after) {
    args.push(`after: ${JSON.stringify(after)}`);
  }
  if (datasourceLuids && datasourceLuids.length > 0) {
    args.push(`filter: { luidWithin: ${toGraphqlStringArray(datasourceLuids)} }`);
  }

  return `
    query publishedDatasourceFlowLineage {
      publishedDatasourcesConnection(${args.join(', ')}) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          luid
          name
          projectName
          hasExtracts
          extractLastRefreshTime
          extractLastIncrementalUpdateTime
          extractLastUpdateTime
          owner {
            luid
            name
            username
          }
          tags {
            name
          }
          upstreamFlowsConnection(first: ${flowsFirst}) {
            totalCount
            pageInfo {
              hasNextPage
            }
            nodes {
              luid
              name
              projectName
              owner {
                luid
                name
                username
              }
              downstreamFlows {
                luid
              }
            }
          }
          downstreamFlowsConnection(first: ${flowsFirst}) {
            totalCount
            pageInfo {
              hasNextPage
            }
            nodes {
              luid
              name
              projectName
              owner {
                luid
                name
                username
              }
              upstreamFlows {
                luid
              }
            }
          }
        }
      }
    }
  `;
}

export function parsePublishedDatasourceFlowLineageResponse(
  raw: unknown,
): PublishedDatasourceFlowLineagePage {
  const parsed = publishedDatasourceFlowLineageResponseSchema.parse(raw);
  const graphqlErrors = (parsed.errors ?? [])
    .map((err) => err.message)
    .filter((msg): msg is string => typeof msg === 'string' && msg.length > 0);

  const connection = parsed.data?.publishedDatasourcesConnection;
  if (!connection) {
    return {
      datasources: [],
      hasNextPage: false,
      graphqlErrors,
    };
  }

  const datasources: PublishedDatasourceFlowLineage[] = [];
  for (const node of connection.nodes ?? []) {
    if (!node.luid) {
      continue;
    }

    const rawUpstream = (node.upstreamFlowsConnection?.nodes ?? []).filter(
      (f): f is z.infer<typeof metadataUpstreamFlowNodeSchema> & { luid: string } => !!f.luid,
    );
    const upstreamLuidSet = new Set(rawUpstream.map((f) => f.luid));
    const seenUpstream = new Set<string>();
    const upstreamFlows: Array<CatalogFlowRef & { lineageRole: UpstreamFlowRole }> = [];
    for (const flow of rawUpstream) {
      if (seenUpstream.has(flow.luid)) continue;
      seenUpstream.add(flow.luid);
      const feedsAnotherUpstreamWriter = (flow.downstreamFlows ?? []).some(
        (downstream) =>
          !!downstream.luid &&
          downstream.luid !== flow.luid &&
          upstreamLuidSet.has(downstream.luid),
      );
      const owner = toOwner(flow.owner);
      upstreamFlows.push({
        luid: flow.luid,
        name: flow.name || flow.luid,
        ...(flow.projectName ? { projectName: flow.projectName } : {}),
        ...(owner ? { owner } : {}),
        lineageRole: feedsAnotherUpstreamWriter
          ? 'upstream_of_another_writer'
          : 'direct_or_terminal',
      });
    }

    const rawDownstream = (node.downstreamFlowsConnection?.nodes ?? []).filter(
      (f): f is z.infer<typeof metadataDownstreamFlowNodeSchema> & { luid: string } => !!f.luid,
    );
    const downstreamLuidSet = new Set(rawDownstream.map((f) => f.luid));
    const seenDownstream = new Set<string>();
    const downstreamFlows: Array<CatalogFlowRef & { lineageRole: DownstreamFlowRole }> = [];
    for (const flow of rawDownstream) {
      if (seenDownstream.has(flow.luid)) continue;
      seenDownstream.add(flow.luid);
      const readsViaAnotherDownstreamConsumer = (flow.upstreamFlows ?? []).some(
        (upstream) =>
          !!upstream.luid && upstream.luid !== flow.luid && downstreamLuidSet.has(upstream.luid),
      );
      const owner = toOwner(flow.owner);
      downstreamFlows.push({
        luid: flow.luid,
        name: flow.name || flow.luid,
        ...(flow.projectName ? { projectName: flow.projectName } : {}),
        ...(owner ? { owner } : {}),
        lineageRole: readsViaAnotherDownstreamConsumer
          ? 'downstream_of_another_consumer'
          : 'direct_or_entry',
      });
    }

    const owner = toOwner(node.owner);
    const tags = (node.tags ?? [])
      .map((t) => t.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0);

    datasources.push({
      luid: node.luid,
      name: node.name || node.luid,
      ...(node.projectName ? { projectName: node.projectName } : {}),
      ...(typeof node.hasExtracts === 'boolean' ? { hasExtracts: node.hasExtracts } : {}),
      ...(node.extractLastRefreshTime
        ? { extractLastRefreshTime: node.extractLastRefreshTime }
        : {}),
      ...(node.extractLastIncrementalUpdateTime
        ? { extractLastIncrementalUpdateTime: node.extractLastIncrementalUpdateTime }
        : {}),
      ...(node.extractLastUpdateTime ? { extractLastUpdateTime: node.extractLastUpdateTime } : {}),
      ...(owner ? { owner } : {}),
      tags,
      upstreamFlows,
      downstreamFlows,
      upstreamFlowsTotalCount: node.upstreamFlowsConnection?.totalCount ?? upstreamFlows.length,
      downstreamFlowsTotalCount:
        node.downstreamFlowsConnection?.totalCount ?? downstreamFlows.length,
      upstreamFlowsTruncated: Boolean(node.upstreamFlowsConnection?.pageInfo?.hasNextPage),
      downstreamFlowsTruncated: Boolean(node.downstreamFlowsConnection?.pageInfo?.hasNextPage),
    });
  }

  return {
    datasources,
    ...(connection.totalCount !== undefined ? { totalCount: connection.totalCount } : {}),
    hasNextPage: Boolean(connection.pageInfo?.hasNextPage),
    ...(connection.pageInfo?.endCursor ? { endCursor: connection.pageInfo.endCursor } : {}),
    graphqlErrors,
  };
}
