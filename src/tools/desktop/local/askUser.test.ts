import { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { DesktopMcpServer } from '../../../server.desktop.js';
import invariant from '../../../utils/invariant.js';
import { Provider } from '../../../utils/provider.js';
import { getMockRequestHandlerExtra } from '../toolContext.mock.js';
import { getAskUserTool } from './askUser.js';

describe('askUserTool', () => {
  it('should create a tool instance with correct properties', () => {
    const tool = getAskUserTool(new DesktopMcpServer());
    expect(tool.name).toBe('ask-user');
    expect(tool.title).toBe('Ask the User a Clarifying Question');
    expect(tool.description).toContain('Ask instead of guessing');
    expect(tool.paramsSchema).toMatchObject({
      question: expect.any(Object),
      urgency: expect.any(Object),
      options: expect.any(Object),
    });
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('includes a blocking question even without options', async () => {
    const result = await getToolResult({ question: 'Which field?' });
    expect(result.structuredContent).toEqual({
      question: 'Which field?',
      urgency: 'blocking',
      utterance: {
        kind: 'question',
        body: { type: 'ask', stem: 'Which field?', mode: 'chips', options: [] },
      },
    });
  });

  it('includes the soft proposal and choices in order', async () => {
    const args = { question: 'Use Sales?', urgency: 'soft' as const, options: ['Yes', 'No'] };
    const result = await getToolResult(args);
    expect(result.structuredContent).toEqual({
      ...args,
      utterance: {
        kind: 'proposal',
        body: {
          type: 'ask',
          stem: args.question,
          mode: 'binary',
          options: [{ pick: 'Yes' }, { pick: 'No' }],
        },
      },
    });
  });

  it('defaults to blocking urgency', async () => {
    const text = await getToolText({ question: 'Which Sales field should I use?' });
    expect(text).toBe('[BLOCKING] Which Sales field should I use?');
  });

  it('renders soft urgency', async () => {
    const text = await getToolText({
      question: 'Should I use monthly grain?',
      urgency: 'soft',
    });
    expect(text).toBe('[SOFT] Should I use monthly grain?');
  });

  it('renders options as a numbered list', async () => {
    const text = await getToolText({
      question: 'Which field should I use?',
      options: ['Sales', 'Profit', 'Revenue'],
    });
    expect(text).toBe(
      '[BLOCKING] Which field should I use?\n\nOptions:\n1. Sales\n2. Profit\n3. Revenue',
    );
  });

  it.each([
    { question: '  ' },
    { question: 'x'.repeat(241) },
    { question: '?', options: ['one'] },
    { question: '?', options: ['one', ' one '] },
    { question: '?', options: ['one', '  '] },
    { question: '?', options: ['one', 'x'.repeat(81)] },
    { question: '?', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
  ])('rejects an invalid ask %j', async (args) => {
    const tool = getAskUserTool(new DesktopMcpServer());
    const schema = z.object(await Provider.from(tool.paramsSchema));
    expect(schema.safeParse(args).success).toBe(false);
  });

  it('trims choices and questions before applying bounds', async () => {
    const question = 'q'.repeat(240);
    const options = ['a'.repeat(80), 'b', 'c', 'd', 'e', 'f'];
    const result = await getToolResult({
      question: ' ' + question,
      options: options.map((value) => value + ' '),
    });
    expect(result.structuredContent).toMatchObject({
      question,
      options,
      utterance: { body: { stem: question, options: options.map((pick) => ({ pick })) } },
    });
  });

  it('rejects an empty question at the schema layer', async () => {
    const tool = getAskUserTool(new DesktopMcpServer());
    const schema = z.object(await Provider.from(tool.paramsSchema));

    expect(schema.safeParse({ question: '' }).success).toBe(false);
    expect(schema.safeParse({ question: '?', options: [] }).success).toBe(true);
    expect(schema.safeParse({ question: 'Which field?' }).success).toBe(true);
  });
});

async function getToolText(args: {
  question: string;
  urgency?: 'blocking' | 'soft';
  options?: string[];
}): Promise<string> {
  const result = await getToolResult(args);
  expect(result.isError).toBe(false);
  invariant(result.content[0].type === 'text');
  return result.content[0].text;
}

async function getToolResult(args: {
  question: string;
  urgency?: 'blocking' | 'soft';
  options?: string[];
}): Promise<CallToolResult> {
  const tool = getAskUserTool(new DesktopMcpServer());
  const schema = z.object(await Provider.from(tool.paramsSchema));
  const parsed = schema.parse(args);
  const callback = await Provider.from(tool.callback);
  return await callback(
    { question: parsed.question, urgency: parsed.urgency, options: parsed.options },
    getMockRequestHandlerExtra(),
  );
}
