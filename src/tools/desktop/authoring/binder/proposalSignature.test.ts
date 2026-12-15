import { IDEMPOTENCY_TEMPLATE_PARAMETER, proposalSignature } from './proposalSignature.js';

const baseProposal = {
  template: 'ranking-ordered-bar',
  title: 'Sales by Region',
  bindings: [
    { slotId: 'measure', field: 'Sales', derivation: 'sum' },
    { slotId: 'dimension', field: 'Region' },
  ],
  confidence: 0.62,
  sort: { by: 'Sales', direction: 'desc' },
  topN: 10,
};

describe('proposalSignature', () => {
  it('treats title confidence minConfidence and binding order as non-semantic', () => {
    const sameSemantics = {
      ...baseProposal,
      title: 'A better display title',
      confidence: 0.99,
      minConfidence: 0.1,
      bindings: [...baseProposal.bindings].reverse(),
    };

    expect(proposalSignature(sameSemantics)).toBe(proposalSignature(baseProposal));
  });

  it('changes when the template changes', () => {
    expect(proposalSignature({ ...baseProposal, template: 'dot-plot' })).not.toBe(
      proposalSignature(baseProposal),
    );
  });

  it('changes when a binding slot changes', () => {
    expect(
      proposalSignature({
        ...baseProposal,
        bindings: [
          { slotId: 'measure', field: 'Sales', derivation: 'sum' },
          { slotId: 'color', field: 'Region' },
        ],
      }),
    ).not.toBe(proposalSignature(baseProposal));
  });

  it('changes when a binding field changes', () => {
    expect(
      proposalSignature({
        ...baseProposal,
        bindings: [
          { slotId: 'measure', field: 'Profit', derivation: 'sum' },
          { slotId: 'dimension', field: 'Region' },
        ],
      }),
    ).not.toBe(proposalSignature(baseProposal));
  });

  it('changes when sort changes', () => {
    expect(
      proposalSignature({
        ...baseProposal,
        sort: { by: 'Region', direction: 'asc' },
      }),
    ).not.toBe(proposalSignature(baseProposal));
  });

  it('changes when topN changes', () => {
    expect(proposalSignature({ ...baseProposal, topN: 5 })).not.toBe(
      proposalSignature(baseProposal),
    );
  });

  it('changes when histogram binSize changes', () => {
    expect(proposalSignature({ ...baseProposal, binSize: 250 })).not.toBe(
      proposalSignature(baseProposal),
    );
  });

  it('changes when a declarative filter is added (so an add-filter re-bind is not blocked as unchanged)', () => {
    // The recovery gate blocks a retry whose signature is unchanged. Adding an interactive
    // context filter is a real semantic change and MUST produce a distinct signature, else the
    // "add the Region context filter" re-bind would be refused as a duplicate.
    expect(
      proposalSignature({
        ...baseProposal,
        filters: [{ field: 'Region', context: true }],
      }),
    ).not.toBe(proposalSignature(baseProposal));
  });

  it('changes when only a template parameter value changes, and ignores parameter key order', () => {
    const a = { ...baseProposal, templateParameters: { DATE_MIN: '2020', DATE_MAX: '2021' } };
    expect(
      proposalSignature({ ...a, templateParameters: { DATE_MIN: '2019', DATE_MAX: '2021' } }),
    ).not.toBe(proposalSignature(a));
    expect(
      proposalSignature({ ...a, templateParameters: { DATE_MAX: '2021', DATE_MIN: '2020' } }),
    ).toBe(proposalSignature(a));
    expect(proposalSignature({ ...baseProposal, templateParameters: {} })).toBe(
      proposalSignature(baseProposal),
    );
  });

  it('treats filter order as non-semantic but values/context as semantic', () => {
    const a = {
      ...baseProposal,
      filters: [
        { field: 'Region', context: true },
        { field: 'Segment', values: ['Consumer'] },
      ],
    };
    const reordered = { ...baseProposal, filters: [...a.filters].reverse() };
    expect(proposalSignature(reordered)).toBe(proposalSignature(a));

    const contextFlipped = {
      ...baseProposal,
      filters: [
        { field: 'Region', context: false },
        { field: 'Segment', values: ['Consumer'] },
      ],
    };
    expect(proposalSignature(contextFlipped)).not.toBe(proposalSignature(a));
  });

  it('ignores the idempotency key but still counts other template parameters', () => {
    const withKey = (key: string): Parameters<typeof proposalSignature>[0] => ({
      ...baseProposal,
      templateParameters: { DATE_MIN: '2020', [IDEMPOTENCY_TEMPLATE_PARAMETER]: key },
    });

    expect(proposalSignature(withKey('run-1'))).toBe(proposalSignature(withKey('run-2')));
    expect(proposalSignature(withKey('run-1'))).not.toBe(proposalSignature(baseProposal));
  });
});
