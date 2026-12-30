import { desktopPresentation } from './desktop/presentation.js';
import { desktopToolNames } from './desktop/toolName.js';
import {
  iconKeys,
  queryDataUtterance,
  tableUtterance,
  withToolIcon,
  withUtterance,
} from './utterance.js';
import { webPresentation } from './web/presentation.js';
import { webToolNames } from './web/toolName.js';

describe('tool presentation', () => {
  it('classifies every tool with an allowed kind, body and icon', () => {
    expect(Object.keys(desktopPresentation).sort()).toEqual([...desktopToolNames].sort());
    expect(Object.keys(webPresentation).sort()).toEqual([...webToolNames, 'load-web-tools'].sort());
    for (const { iconKey, utterance } of [
      ...Object.values(desktopPresentation),
      ...Object.values(webPresentation),
    ]) {
      expect(iconKeys).toContain(iconKey);
      expect(['result', 'question', 'proposal', 'delivery']).toContain(utterance.defaultKind);
      expect(utterance.bodyTypes.length).toBeGreaterThan(0);
      for (const type of utterance.bodyTypes)
        expect(['text', 'code', 'table', 'ask', 'artifact']).toContain(type);
    }
  });

  it('declares the rich result bodies for the tools that emit them', () => {
    for (const presentation of [
      desktopPresentation['get-summary-data'],
      desktopPresentation['get-worksheet-underlying-data'],
      desktopPresentation['get-datasource-underlying-data'],
      webPresentation['query-datasource'],
    ]) {
      expect(presentation).toEqual({
        iconKey: 'dataTable',
        utterance: { defaultKind: 'result', bodyTypes: ['table'] },
      });
    }
    expect(desktopPresentation['ask-user']).toEqual({
      iconKey: 'question',
      utterance: { defaultKind: 'question', bodyTypes: ['ask'] },
    });
    expect(webPresentation['generate-pulse-metric-value-insight-bundle']).toEqual({
      iconKey: 'insight',
      utterance: { defaultKind: 'delivery', bodyTypes: ['artifact'] },
    });
  });

  it('preserves errors and private metadata without copying them into content', () => {
    const result = {
      isError: true,
      content: [],
      _meta: { approval: 'private', errorType: 'invalid' },
    };
    expect(withToolIcon(result, webPresentation['delete-content'])).toEqual({
      ...result,
      _meta: { ...result._meta, iconKey: 'edit' },
    });
  });

  it('preserves nextAction and the receipt alongside the utterance', () => {
    const nextAction = { kind: 'execute', label: 'Continue' };
    const result = { content: [], structuredContent: { nextAction } };
    const utterance = tableUtterance({ columns: ['Region'] });
    expect(withUtterance(result, { count: 0 }, utterance).structuredContent).toEqual({
      count: 0,
      nextAction,
      utterance: { kind: 'result', body: { type: 'table', columns: ['Region'], rows: [] } },
    });
  });

  it.each([
    {},
    { columns: [], rows: [[]] },
    { columns: ['State'], rows: [[]] },
    { columns: ['State'], rows: [['WA', 'CA']] },
    { columns: ['State'], rows: ['WA'] },
  ])('omits invalid Desktop tables %j', (data) => {
    expect(tableUtterance(data)).toBeUndefined();
  });

  it('omits query results without object columns', () => {
    expect(queryDataUtterance()).toBeUndefined();
    expect(queryDataUtterance([{}])).toBeUndefined();
    expect(queryDataUtterance([null, { Sales: 1 }])).toBeUndefined();
  });

  it('aligns sparse query rows and handles null and nested values', () => {
    const table = queryDataUtterance([
      { x: 0, y: null },
      { y: false, z: { value: 1 } },
      { constructor: 'a' },
    ]);
    expect(table?.body).toEqual({
      type: 'table',
      columns: ['x', 'y', 'z', 'constructor'],
      rows: [
        ['0', '', '', ''],
        ['', 'false', '{"value":1}', ''],
        ['', '', '', 'a'],
      ],
    });
  });
});
