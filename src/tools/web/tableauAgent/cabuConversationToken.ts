import { z } from 'zod';

import {
  datasourceEntrySchema,
  Localization,
  localizationSchema,
} from '../../../sdks/tableau/types/cabu.js';
import { validateBusinessPreferences } from './cabuBusinessPreferences.js';

// tableau-agent-start-conversation has no caller-supplied locale, so every conversation uses this.
export const DEFAULT_LOCALIZATION: Localization = { locale: 'en-US', language: 'en' };

/**
 * Everything `tableau-agent-ask` needs to continue a conversation: the CES `conversationId`, the
 * fields CES requires on every utterance (`scope`, `datasources`, `localization`, `embedded`), and
 * the latest answer's `chatLuid` as the next question's `parentLuid`. The MCP server keeps no
 * conversation state, so both tools return these to the caller as one opaque token. One token
 * rather than several values means a client can't drop or mismatch part of it.
 */
const conversationTokenFieldsSchema = z.object({
  conversationId: z.string().nonempty(),
  scope: z.string().optional(),
  datasources: z.array(datasourceEntrySchema).nonempty(),
  // Left out of the token when they hold the defaults (DEFAULT_LOCALIZATION, false).
  localization: localizationSchema.optional(),
  embedded: z.boolean().optional(),
  // Not sent to CES: lets tableau-agent-ask re-check the workbook behind `vdsDatasourceLuid`.
  workbookLuid: z.string().optional(),
  // Not sent to CES: the conversation is about a data source embedded in `workbookLuid`, so each
  // `datasourceLuid` is that workbook's connection, not a published data source. Unrelated to
  // CES's `embedded`, which is about the client UI.
  embeddedDatasource: z.boolean().optional(),
  parentLuid: z.string().optional(),
  // The caller's rules, trimmed and unformatted. tableau-agent-ask formats them and sends them on
  // every utterance: CES remembers them only in a cookie, which no MCP call keeps.
  businessPreferences: z.array(z.string()).optional(),
});
export type ConversationTokenFields = z.infer<typeof conversationTokenFieldsSchema>;
export type DecodedConversationToken = ConversationTokenFields & {
  localization: Localization;
  embedded: boolean;
};

/**
 * Encodes the fields as an opaque base64url JSON token, leaving out empty and default fields to
 * keep it short. Not encrypted: not a secret.
 */
export function encodeConversationToken(fields: ConversationTokenFields): string {
  const { localization, embedded, embeddedDatasource, businessPreferences, ...rest } = fields;
  const json = JSON.stringify(
    {
      ...rest,
      ...(localization && !isDefaultLocalization(localization) && { localization }),
      ...(embedded && { embedded }),
      ...(embeddedDatasource && { embeddedDatasource }),
      ...(businessPreferences?.length && { businessPreferences }),
    },
    (_key, value) => (value === null ? undefined : value),
  );
  return Buffer.from(json, 'utf8').toString('base64url');
}

const RESTART_HINT =
  'Start a new conversation with tableau-agent-start-conversation and use the conversationToken it returns.';

/** Decodes a token, throwing an error that names the recovery path when it is invalid. */
export function decodeConversationToken(conversationToken: string): DecodedConversationToken {
  let fields: ConversationTokenFields;
  try {
    // Node's base64 decoder accepts both alphabets, so tokens issued before base64url still decode.
    const decoded = Buffer.from(conversationToken, 'base64').toString('utf8');
    fields = conversationTokenFieldsSchema.parse(JSON.parse(decoded));
  } catch {
    throw new Error(`conversationToken is invalid or corrupted. ${RESTART_HINT}`);
  }

  // The token is unsigned, so the caller can change its preferences between turns. Hold them to
  // the limits tableau-agent-start-conversation enforces.
  const businessPreferences = validateBusinessPreferences(fields.businessPreferences);
  if (businessPreferences.isErr()) {
    throw new Error(
      `conversationToken carries invalid businessPreferences: ${businessPreferences.error.message} ${RESTART_HINT}`,
    );
  }

  const { businessPreferences: _unchecked, ...rest } = fields;
  return {
    ...rest,
    ...(businessPreferences.value && { businessPreferences: businessPreferences.value }),
    localization: fields.localization ?? DEFAULT_LOCALIZATION,
    embedded: fields.embedded ?? false,
  };
}

function isDefaultLocalization({ locale, language }: Localization): boolean {
  return locale === DEFAULT_LOCALIZATION.locale && language === DEFAULT_LOCALIZATION.language;
}
