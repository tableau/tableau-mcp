import { applyAuthoringPatch } from './authoringPatch.js';
import { parseJson } from './jsonRuntime.js';

const document = JSON.stringify({
  format: 'tableau-prep-flow/v1',
  flow: {
    nodes: {
      input: {
        name: 'Input',
        connectionId: { $id: 'csv' },
        values: ['a', 'b'],
        'escaped/key~part': 1,
      },
    },
  },
});

describe('authoring JSON patch', () => {
  it('applies move, copy and escaped pointer segments in order', () => {
    const result = applyAuthoringPatch(
      document,
      JSON.stringify([
        { op: 'copy', from: '/name', path: '/copiedName' },
        { op: 'move', from: '/escaped~1key~0part', path: '/moved' },
        { op: 'replace', path: '/values/1', value: 'changed' },
        { op: 'add', path: '/values/-', value: 'tail' },
      ]),
      '/flow/nodes/input',
    );
    expect(result.operationCount).toBe(4);
    expect(result.affectedPaths).toEqual([
      '/flow/nodes/input/copiedName',
      '/flow/nodes/input/escaped~1key~0part',
      '/flow/nodes/input/moved',
      '/flow/nodes/input/values/1',
      '/flow/nodes/input/values/-',
    ]);
    expect(parseJson(Buffer.from(result.document))).toMatchObject({
      flow: {
        nodes: {
          input: {
            copiedName: 'Input',
            moved: 1,
            values: ['a', 'changed', 'tail'],
            connectionId: { $id: 'csv' },
          },
        },
      },
    });
  });

  it('rejects mismatched tests, moves into descendants and malformed patch shapes', () => {
    for (const operations of [
      [{ op: 'test', path: '/name', value: 'Other' }],
      [{ op: 'move', from: '/flow', path: '/flow/nodes/moved' }],
      [{ op: 'move', from: '', path: '/flow' }],
      [{ op: 'replace', path: 'name', value: 'x' }],
      [{ op: 'replace', path: '/name' }],
      [{ op: 'unknown', path: '/name' }],
    ])
      expect(() => applyAuthoringPatch(document, JSON.stringify(operations))).toThrow();
  });

  it('preserves integral float and bigint JSON tokens through a patch round trip', () => {
    const source =
      '{"flow":{"nodes":{"input":{"integral":1.0,"large":9007199254740993,"name":"Input"}}}}';
    const result = applyAuthoringPatch(
      source,
      JSON.stringify([{ op: 'replace', path: '/flow/nodes/input/name', value: 'Changed' }]),
    );
    expect(result.document).toContain('"integral":1.0');
    expect(result.document).toContain('"large":9007199254740993');
  });
});
