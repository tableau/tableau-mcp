import type { DesktopInstructionRoute } from './instructions.js';

// Lives outside instructions.ts, which served tools import, because it names an app-only tool.
export const WORKSHEET_PREVIEW_ROUTE: DesktopInstructionRoute = {
  kind: 'route',
  id: 'worksheet-preview',
  trigger: 'requests to browse worksheet rows in chat',
  action: 'call show-worksheet-data; not for data-value questions.',
  toolSequence: ['show-worksheet-data'],
  stopConditions: ['not for data-value questions'],
  requiredEvidence: [],
};
