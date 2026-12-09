import { z } from 'zod';

import { datasourceEntrySchema, localizationSchema } from '../../../sdks/tableau/types/cabu.js';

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
  localization: localizationSchema,
  embedded: z.boolean().optional(),
  // Not sent to CES: lets tableau-agent-ask re-check the workbook behind `vdsDatasourceLuid`.
  workbookLuid: z.string().optional(),
  parentLuid: z.string().optional(),
});
export type ConversationTokenFields = z.infer<typeof conversationTokenFieldsSchema>;

/**
 * Encodes the fields as an opaque base64url JSON token, leaving out empty fields to keep it short.
 * Not encrypted: not a secret.
 */
export function encodeConversationToken(fields: ConversationTokenFields): string {
  const json = JSON.stringify(fields, (_key, value) => (value === null ? undefined : value));
  return Buffer.from(json, 'utf8').toString('base64url');
}

/** Decodes a token, throwing an error that names the recovery path when it is invalid. */
export function decodeConversationToken(conversationToken: string): ConversationTokenFields {
  try {
    // Node's base64 decoder accepts both alphabets, so tokens issued before base64url still decode.
    const decoded = Buffer.from(conversationToken, 'base64').toString('utf8');
    return conversationTokenFieldsSchema.parse(JSON.parse(decoded));
  } catch {
    throw new Error(
      'conversationToken is invalid or corrupted. Start a new conversation with tableau-agent-start-conversation and use the conversationToken it returns.',
    );
  }
}
