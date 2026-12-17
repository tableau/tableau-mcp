import type { CallToolResult } from '@modelcontextprotocol/server';

import invariant from '../utils/invariant.js';

export const iconKeys = [
  'dataTable',
  'worksheet',
  'dashboard',
  'workbook',
  'dataSource',
  'calculation',
  'search',
  'edit',
  'file',
  'question',
  'insight',
  'tool',
] as const;

type IconKey = (typeof iconKeys)[number];
type UtteranceBody =
  | { type: 'text'; text: string }
  | { type: 'code'; code: string; preview?: string }
  | { type: 'table'; columns: string[]; rows: string[][]; caption?: string }
  | {
      type: 'ask';
      stem: string;
      mode: 'binary' | 'radio' | 'chips';
      options: { pick: string; note?: string }[];
    }
  | { type: 'artifact'; artifactType: string; payload: unknown };

type Utterance = {
  kind: 'result' | 'delivery' | 'question' | 'proposal';
  body: UtteranceBody;
};

type BodyType = UtteranceBody['type'];
export type ToolPresentation = {
  iconKey: IconKey;
  utterance: { defaultKind: Utterance['kind']; bodyTypes: [BodyType, ...BodyType[]] };
};

export function textResult(iconKey: IconKey): ToolPresentation {
  return { iconKey, utterance: { defaultKind: 'result', bodyTypes: ['text'] } };
}

export const tableResult: ToolPresentation = {
  iconKey: 'dataTable',
  utterance: { defaultKind: 'result', bodyTypes: ['table'] },
};

export function withToolIcon(
  result: CallToolResult,
  { iconKey }: ToolPresentation,
): CallToolResult {
  return { ...result, _meta: { ...result._meta, iconKey } };
}

export function withUtterance(
  result: CallToolResult,
  receipt: object,
  utterance: Utterance | undefined,
): CallToolResult {
  const { structuredContent } = result;
  invariant(
    structuredContent === undefined || isRecord(structuredContent),
    'Expected an object receipt for the tool utterance.',
  );
  const content: Record<string, unknown> = { ...receipt, ...structuredContent };
  if (utterance) {
    content.utterance = utterance;
  } else {
    delete content.utterance;
  }
  return { ...result, structuredContent: content };
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function tableUtterance(
  { columns = [], rows = [] }: { columns?: unknown[]; rows?: unknown[] },
  caption?: string,
): Utterance | undefined {
  if (
    columns.length === 0 ||
    !rows.every(Array.isArray) ||
    rows.some((row) => row.length !== columns.length)
  ) {
    return undefined;
  }
  return {
    kind: 'result',
    body: {
      type: 'table',
      ...(caption && { caption }),
      columns: columns.map((column, index) => {
        const name = isRecord(column) ? column.name : column;
        return typeof name === 'string' && name.length > 0 ? name : `column_${index + 1}`;
      }),
      rows: rows.map((row) => row.map(cellText)),
    },
  };
}

export function queryDataUtterance(data: unknown[] = []): Utterance | undefined {
  if (!data.every(isRecord)) return undefined;
  const columns = new Set<string>();
  for (const row of data) {
    for (const key of Object.keys(row)) columns.add(key);
  }
  if (columns.size === 0) return undefined;
  const names = [...columns];
  return {
    kind: 'result',
    body: {
      type: 'table',
      columns: names,
      rows: data.map((row) =>
        names.map((name) => (Object.hasOwn(row, name) ? cellText(row[name]) : '')),
      ),
    },
  };
}
