import type { DesktopInstructionRoute } from './instructions.js';

// Lives outside instructions.ts, which served tools import, because it names an app-only tool.
export const WORKSHEET_PREVIEW_ROUTE: DesktopInstructionRoute = {
  kind: 'route',
  id: 'worksheet-preview',
  trigger: "a request to show, see or open a worksheet's data or rows",
  action: 'call show-worksheet-data; not for data-value questions.',
  toolSequence: ['show-worksheet-data'],
  stopConditions: ['not for data-value questions'],
  requiredEvidence: [],
};
