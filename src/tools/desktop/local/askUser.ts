import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok } from 'ts-results-es';
import { z } from 'zod';

import { DesktopMcpServer } from '../../../server.desktop.js';
import { withUtterance } from '../../utterance.js';
import { DesktopTool } from '../tool.js';

const urgencySchema = z.enum(['blocking', 'soft']);

const paramsSchema = {
  question: z.string().trim().min(1).max(240).describe('Question for the user.'),
  urgency: urgencySchema
    .optional()
    .default('blocking')
    .describe('blocking=wait; soft=state a default.'),
  options: z
    .array(z.string().trim().min(1).max(80))
    .max(6)
    .refine((choices) => choices.length !== 1, 'Provide at least two choices or omit options.')
    .refine((choices) => new Set(choices).size === choices.length, 'Provide distinct choices.')
    .optional()
    .describe('2-6 distinct choices. Omit for free text.'),
};

const title = 'Ask the User a Clarifying Question';

export const getAskUserTool = (server: DesktopMcpServer): DesktopTool<typeof paramsSchema> => {
  const askUserTool = new DesktopTool({
    server,
    name: 'ask-user',
    title,
    description: 'Ask instead of guessing; stop and wait.',
    paramsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ question, urgency, options }, extra): Promise<CallToolResult> => {
      return await askUserTool.logAndExecute<string>({
        extra,
        args: { question, urgency, options },
        callback: async () => new Ok(renderAskUser({ question, urgency, options })),
        getSuccessResult: (text) =>
          withUtterance(
            { isError: false, content: [{ type: 'text', text }] },
            { question, urgency, ...(options && { options }) },
            {
              kind: urgency === 'soft' ? 'proposal' : 'question',
              body: {
                type: 'ask',
                stem: question,
                mode: options?.length === 2 ? 'binary' : 'chips',
                options: (options ?? []).map((pick) => ({ pick })),
              },
            },
          ),
      });
    },
  });

  return askUserTool;
};

function renderAskUser({
  question,
  urgency,
  options,
}: {
  question: string;
  urgency?: z.infer<typeof urgencySchema>;
  options?: string[];
}): string {
  const prefix = `[${(urgency ?? 'blocking').toUpperCase()}]`;
  const optionsBlock =
    options && options.length > 0
      ? `\n\nOptions:\n${options.map((option, index) => `${index + 1}. ${option}`).join('\n')}`
      : '';
  return `${prefix} ${question}${optionsBlock}`;
}
