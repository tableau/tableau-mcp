export const IDEMPOTENCY_TEMPLATE_PARAMETER = '__TABLEAU_AGENT_IDEMPOTENCY_KEY__';

export interface ProposalSignatureBinding {
  slotId: string;
  field: string;
  derivation?: string;
}

export interface ProposalSignatureFilter {
  field: string;
  values?: string[];
  context?: boolean;
}

export interface ProposalSignatureInput {
  template: string;
  bindings: ProposalSignatureBinding[];
  sort?: {
    by: string;
    direction: string;
  };
  topN?: number;
  binSize?: number;
  filters?: ProposalSignatureFilter[];
  templateParameters?: Record<string, string>;
}

function compareText(a: string | undefined, b: string | undefined): number {
  return (a ?? '').localeCompare(b ?? '');
}

export function proposalSignature(proposal: ProposalSignatureInput): string {
  const bindings = proposal.bindings
    .map((binding) => ({
      slotId: binding.slotId,
      field: binding.field,
      ...(binding.derivation !== undefined ? { derivation: binding.derivation } : {}),
    }))
    .sort((a, b) => {
      const slot = compareText(a.slotId, b.slotId);
      if (slot !== 0) return slot;
      const field = compareText(a.field, b.field);
      if (field !== 0) return field;
      return compareText(a.derivation, b.derivation);
    });

  const filters = proposal.filters
    ?.map((filter) => ({
      field: filter.field,
      ...(filter.values !== undefined ? { values: [...filter.values].sort(compareText) } : {}),
      ...(filter.context !== undefined ? { context: filter.context } : {}),
    }))
    .sort((a, b) => compareText(a.field, b.field));

  const templateParameters = Object.entries(proposal.templateParameters ?? {})
    .filter(([key]) => key !== IDEMPOTENCY_TEMPLATE_PARAMETER)
    .sort(([a], [b]) => compareText(a, b));

  return JSON.stringify({
    template: proposal.template,
    bindings,
    ...(proposal.sort !== undefined
      ? { sort: { by: proposal.sort.by, direction: proposal.sort.direction } }
      : {}),
    ...(proposal.topN !== undefined ? { topN: proposal.topN } : {}),
    ...(proposal.binSize !== undefined ? { binSize: proposal.binSize } : {}),
    ...(filters !== undefined && filters.length > 0 ? { filters } : {}),
    ...(templateParameters.length > 0 ? { templateParameters } : {}),
  });
}
