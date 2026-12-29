import { z } from 'zod';

/**
 * Zod schemas for the CES CABU REST surface
 * (`/content-exploration/analytics-assistant/cabu/...`), scoped to what the `tableau-agent-start-conversation`
 * and `tableau-agent-ask` tools actually send/consume for a conversation without a VizQL session,
 * on a published or a workbook-embedded data source (see
 * `.work/specs/W-24280234-cabu-tools.md`). Field shapes are read directly from the CES DTOs
 * (`CABUConversationRequestDTO`, `CABUConversationResponseDTO`, `CABUUtteranceRequestDTO`,
 * `CABUUtteranceResponseDTO`, `DatasourceEntry`, `DashboardDatasourceMetadataDTO`,
 * `LocalizationDTO`, `UtteranceDTO`) and the `response_complete` SSE event assembled by
 * `ResponseNode`/`ResponseFormatter`. Workbook/dashboard-only fields (sessionId, wgSessionId,
 * vizqlRoutingKey, dashboardName, artifacts, requestedClassification, sampling,
 * charts, the legacy non-WAII `data` field) are intentionally omitted: they are out of
 * scope for these tools (see spec Non-goals).
 */

// An embedded data source is sent as `{ name }` only: CES resolves it among `workbookLuid`'s
// connections and scans the workbook for row-level security. A `datasourceLuid` would mark it
// published and skip that scan.
export const dashboardDatasourceMetadataSchema = z
  .object({
    workbookDatasourceId: z.string(),
    datasourceLuid: z.string(),
    name: z.string(),
  })
  .partial();
export type DashboardDatasourceMetadata = z.infer<typeof dashboardDatasourceMetadataSchema>;

// CES sends explicit `null` (not an omitted field) for fields it has no value for, e.g.
// `workbookDatasourceId`, `datasourceName` and `vdsDatasourceLuid` in a PDS-only conversation.
// Zod's `.optional()` rejects `null`, so every response field below is `.nullish()`.
export const datasourceEntrySchema = z.object({
  sdmName: z.string().nullish(),
  workbookDatasourceId: z.string().nullish(),
  datasourceLuid: z.string().nullish(),
  datasourceName: z.string().nullish(),
  vdsDatasourceLuid: z.string().nullish(),
});
export type DatasourceEntry = z.infer<typeof datasourceEntrySchema>;

export const localizationSchema = z.object({
  locale: z.string(),
  language: z.string(),
});
export type Localization = z.infer<typeof localizationSchema>;

// CES `UtteranceDTO.Source`, `@JsonValue`-lowercased.
export const utteranceSourceSchema = z.enum([
  'user',
  'suggestion',
  'follow_on_suggestion',
  'calc_suggestion',
  'failure_suggestion',
  'multi_step',
  'retry_viz',
  'retry_create_calc',
  'retry_update_calc',
  'retry_describe_calc',
]);
export type UtteranceSource = z.infer<typeof utteranceSourceSchema>;

// --- POST conversations ---

export const cabuConversationRequestSchema = z.object({
  // With a workbook, CES samples field values from the workbook's connection to each datasource
  // (matched by `name`).
  workbookLuid: z.string().optional(),
  dashboardDatasources: z.array(dashboardDatasourceMetadataSchema),
  embedded: z.boolean().optional(),
});
export type CabuConversationRequest = z.infer<typeof cabuConversationRequestSchema>;

export const cabuConversationResponseSchema = z.object({
  conversationId: z.string().nullish(),
  scope: z.string().nullish(),
  datasources: z.array(datasourceEntrySchema).nullish(),
  b3TraceId: z.string().nullish(),
});
export type CabuConversationResponse = z.infer<typeof cabuConversationResponseSchema>;

// --- GET availability ---

// `CABUAvailabilityDTO`. `reason` is a plain string so a reason CES adds later doesn't fail the
// parse; `enabled` is the answer.
export const cabuAvailabilityResponseSchema = z.object({
  enabled: z.boolean(),
  reason: z.string().nullish(),
});
export type CabuAvailabilityResponse = z.infer<typeof cabuAvailabilityResponseSchema>;

// --- POST conversations/{id}/utterances ---

export const cabuUtteranceRequestSchema = z.object({
  utterance: z.object({
    content: z.string(),
    source: utteranceSourceSchema.optional(),
    planId: z.string().optional(),
  }),
  localization: localizationSchema,
  scope: z.string().optional(),
  datasources: z.array(datasourceEntrySchema),
  parentLuid: z.string().optional(),
  dashboardFilterContextEnabled: z.boolean().optional(),
  embedded: z.boolean().optional(),
  // Markdown in the workbook's BusinessPreferences.md format: each preference starts with an H1
  // heading. Without a VizQL session, CES can't read the workbook's own
  // preferences, so this is their only source. CES ignores it unless the site allows supplied
  // preferences.
  businessPreferences: z.string().optional(),
});
export type CabuUtteranceRequest = z.infer<typeof cabuUtteranceRequestSchema>;

export const cabuUtteranceResponseSchema = z.object({
  utteranceId: z.string().nullish(),
  b3TraceId: z.string().nullish(),
});
export type CabuUtteranceResponse = z.infer<typeof cabuUtteranceResponseSchema>;

// --- GET conversations/{id}/utterances/{utteranceId}/stream (SSE) ---

export const cabuDatatableSchema = z.object({
  name: z.string(),
  data: z.unknown(),
});
export type CabuDatatable = z.infer<typeof cabuDatatableSchema>;

// The `response_complete` event body. `node` is always `'response'`; every other field is
// present only when the server had something to put there (WAII data present vs. not, error vs.
// success) -- see `ResponseNode.emitResponseCompleteEvent`.
export const cabuResponseCompleteEventSchema = z.object({
  node: z.literal('response'),
  response: z.string().nullish(),
  datatables: z.array(cabuDatatableSchema).nullish(),
  dataDetails: z.string().nullish(),
  chatLuid: z.string().nullish(),
  error_code: z.string().nullish(),
  error_details: z.string().nullish(),
});
export type CabuResponseCompleteEvent = z.infer<typeof cabuResponseCompleteEventSchema>;

// The terminal `error` event body.
export const cabuStreamErrorEventSchema = z.object({
  error_code: z.string().nullish(),
  error_details: z.string().nullish(),
});
export type CabuStreamErrorEvent = z.infer<typeof cabuStreamErrorEventSchema>;
