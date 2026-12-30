import { DesktopToolName } from '../tools/desktop/toolName.js';

// WHY: product routing used to live as free prose in DESKTOP_INSTRUCTIONS and drifted
// silently (a dashboard-row routing incident); routes are data here so tests can pin each
// route's tool sequence and stop conditions and any edit shows up as a reviewable diff.
export type DesktopInstructionRoute = {
  readonly kind: 'route';
  readonly id: string;
  readonly trigger: string;
  readonly action: string;
  readonly toolSequence: readonly DesktopToolName[];
  readonly stopConditions: readonly string[];
  readonly requiredEvidence: readonly string[];
  readonly forbiddenTools?: readonly DesktopToolName[];
};

export type DesktopInstructionProse = {
  readonly kind: 'prose';
  readonly id: string;
  readonly text: string;
};

export type DesktopInstructionEntry = DesktopInstructionRoute | DesktopInstructionProse;

// The session-resolution prose points the agent at list-instances. The pin is a default,
// not an invariant, so the pinned variant still names list-instances (the tool stays
// registered) and tells the agent it may target another open Desktop.
export const SESSION_RESOLUTION_ID = 'session-resolution';

export const SESSION_RESOLUTION_TEXT_UNPINNED =
  'Omit session for one Desktop; use list-instances when multiple are open.';

export const SESSION_RESOLUTION_TEXT_PINNED =
  'Session defaults to the current Tableau Desktop; use list-instances to see all open Desktops and pass session to target another.';

export const EXPERTISE_TOOL_NAMES: ReadonlySet<DesktopToolName> = new Set<DesktopToolName>([
  'search-expertise',
  'read-expertise-resource',
]);

const CONSULT_EXPERTISE_SENTENCE =
  'Before authoring, consult the expertise docs via search-expertise. ';

export const TEMPLATE_FALLBACK_SEQUENCE =
  'list-templates -> list-available-fields -> build-worksheets-from-templates -> apply-worksheet';

// Claude Code shows only the first 4,096 characters of server instructions by default, so the entries every client needs are ordered first.
export const DESKTOP_ROUTE_TABLE: readonly DesktopInstructionEntry[] = [
  {
    kind: 'prose',
    id: 'preamble',
    text: 'You control Tableau Desktop. Use Tableau terms: workbook/viz/sheet/field, Columns/Rows.',
  },
  {
    kind: 'prose',
    id: 'ask-user-ambiguity',
    text: 'If ambiguity changes workbook content, call ask-user with urgency=blocking; stop.',
  },
  {
    kind: 'prose',
    id: 'analytical-question-no-write',
    text: 'Do not create or change workbook content for an analytical question alone.',
  },
  {
    kind: 'route',
    id: 'data-value-question',
    trigger: 'a data-value question',
    action: 'on a populated worksheet, call get-summary-data; answer only from returned rows.',
    toolSequence: ['get-summary-data'],
    stopConditions: ['answer only from returned rows'],
    requiredEvidence: ['get-summary-data returned rows'],
  },
  {
    kind: 'prose',
    id: 'no-native-tool-escape',
    text: 'If no native or sanctioned cached-file route covers the ask, say so plainly; never invent an unsupported path.',
  },
  {
    kind: 'prose',
    id: SESSION_RESOLUTION_ID,
    text: SESSION_RESOLUTION_TEXT_UNPINNED,
  },
  {
    kind: 'prose',
    id: 'preflight-rejection',
    text: 'If preflight rejects apply, fix per FIX lines. Prefer file mode',
  },
  {
    kind: 'route',
    id: 'rounded-bar',
    trigger:
      'a request for slight rounded outer corners on a compatible ordinary vertical or horizontal simple or stacked bar chart',
    action:
      'New chart: follow plain-chart to build it, then call refine-worksheet on its returned worksheet. Existing or just-built compatible bar: call refine-worksheet directly. Use operation=round_bar and preset=subtle. It rebuilds compatible bars as Polygon geometry, not a native Bar corner property. Grouped, dual-axis, and specialty bars are outside this route; report a refusal and stop. Only accepts plain same-dashboard filter actions proven unrelated to this sheet; other actions remain refused. If refine refuses a workbook with actions, stop. Dashboard object/container radius stays with the separate dashboard rounded-corners route. After success require programmatic structure and summary readback, plus the worksheet caption or preserved caption suppression state and alt text; manually inspect rendered bar geometry; disclose that Data Guide and View Data may show internal polygon helper fields. Do not fall back to shell commands or raw whole-workbook XML.',
    toolSequence: ['refine-worksheet'],
    stopConditions: [
      'If refine refuses a workbook with actions, stop',
      'Dashboard object/container radius stays with the separate dashboard rounded-corners route',
      'Do not fall back to shell commands or raw whole-workbook XML',
    ],
    requiredEvidence: [
      'programmatic structure and summary readback, plus the worksheet caption or preserved caption suppression state and alt text; manually inspect rendered bar geometry; disclose that Data Guide and View Data may show internal polygon helper fields',
    ],
  },
  {
    kind: 'route',
    id: 'plain-chart',
    trigger:
      'a single-view visualization request with enough analytic intent or field cues to recognize, including explicit chart names and common semantic asks',
    action: `route precedence: Preview/no-change or open multi-chart asks skip bind-template and use the artifact flow. An explicitly named existing blank worksheet is a chart-creation target, not an edit: call bind-template with target_worksheet set to that sheet. Existing-sheet edits on populated worksheets stay on the edit-in-place route. Unnamed derived metrics stay on the derived-metric route. Otherwise call bind-template with the user's exact ask and auto_apply:true first; an explicit chart name may bind immediately, while a semantic ask may return one bounded proposal. If call 1 proposes, make one second bind-template call with one exact call_2_contract proposal. Call 2 must preserve every named measure, breakdown, and filter from the exact ask; if the contract cannot resolve one, call ask-user instead of substituting a measure or dropping a filter. On a blocked Call 2 with retained filters, call ask-user and keep the proposal. Use the guarded artifact fallback only for a block without retained filters, or when Call 2 still proposes or escalates: ${TEMPLATE_FALLBACK_SEQUENCE}. Terminal only with applied:true plus clean host verification, or a verified fallback apply receipt (passed or warnings); Never rephrase or resubmit the bare ask. Put named channels in requiredChannels. Preview artifacts stop before apply-worksheet; artifacts coexist. Open intent builds several distinct worksheets. Apply exact templatePlan sequentially; never replay uncertain apply.`,
    toolSequence: [
      'bind-template',
      'ask-user',
      'list-templates',
      'list-available-fields',
      'build-worksheets-from-templates',
      'apply-worksheet',
    ],
    stopConditions: [
      'Terminal only with applied:true plus clean host verification, or a verified fallback apply receipt (passed or warnings)',
      'Never rephrase or resubmit the bare ask',
      'stop before apply-worksheet',
      'Apply exact templatePlan sequentially',
      'never replay uncertain apply',
    ],
    requiredEvidence: ['each applied worksheet returns a success receipt'],
  },
  {
    kind: 'prose',
    id: 'dense-scatter-bubble',
    text: 'Dense scatter/bubble + categorical color overrides terminal bind: get-xml(kind:worksheet, mode:inline) → list-available-fields → add-field → apply-worksheet. Replace/supplement with bounded semantic discrete Detail finer than Color; use exact column_ref. None: report/ask-user; never invent. Skip one-mark-per-category or continuous color. Readback: claim only Detail/Color persisted; mark density unverified.',
  },
  {
    kind: 'prose',
    id: 'plan-before-build',
    text: 'Before dashboards, plan MAGNITUDE vs MEMBERSHIP; MEMBERSHIP uses buckets, not gradients. State plan, build.',
  },
  {
    kind: 'route',
    id: 'derived-metric',
    trigger:
      'an explicit request to create or change a conventional derived metric, or a visualization using one, with no named chart type (margin %, ratio/rate/per, growth/change %)',
    action: `Do not create or change workbook content for an analytical question alone. Author the conventional calculation with author-calc. For a field-only request, stop after the requested field's readback. For a visualization request, then use ${TEMPLATE_FALLBACK_SEQUENCE}.`,
    toolSequence: [
      'author-calc',
      'list-templates',
      'list-available-fields',
      'build-worksheets-from-templates',
      'apply-worksheet',
    ],
    stopConditions: [
      'Do not create or change workbook content for an analytical question alone',
      'Author the conventional calculation with author-calc',
      "For a field-only request, stop after the requested field's readback",
    ],
    requiredEvidence: [
      'requested calculation readback, plus worksheet apply receipt for a visualization request',
    ],
  },
  {
    kind: 'route',
    id: 'expertise-consult',
    trigger:
      'an unfamiliar or non-trivial authoring ask (calc-heavy, uncertain which chart fits, formatting/design)',
    action:
      'FIRST search-expertise; use read-expertise-resource to read the top hit once, then proceed.',
    toolSequence: ['search-expertise', 'read-expertise-resource'],
    stopConditions: ['read the top hit once, then proceed'],
    requiredEvidence: ['one targeted expertise module or no search hit'],
  },
  {
    kind: 'route',
    id: 'dashboard',
    trigger: 'an explicit request to create or rebuild a dashboard',
    action:
      "Do not create or change workbook content for an analytical question alone. A dashboard preview does not enter this route. For a dashboard, use the normal bind-template proposal protocol with auto_apply:true on every call; finish one applied sheet per analytical view. For an overview, executive, leadership, performance, or summary dashboard, or one with explicit KPIs, also finish one applied kpi-text sheet per KPI metric, at most three KPIs by default, in user order; otherwise use clear measures from the data, or omit KPIs and ask. Name each KPI worksheet and title for its metric; never pass a generic starter name such as Sheet 1 or this-one. Pass only live non-KPI chart names in existingWorksheetNames and ordered live KPI names in kpiWorksheetNames to run-dashboard-batch with layoutType executive-summary. For a plain four-view dashboard without KPIs, pass its live chart names with layoutType auto-grid and gridColumns 2. Omit artifactIds unless using the separate guarded artifact fallback; use rows or columns only when explicitly asked. For an executive first draft, limit a top/best products view to the Top 10 before composition unless the user gives another N: pass top_n:10 to bind-template or topN:10 in the guarded artifact fallback. Keep the computed descending sort authored by the template/refinement; never add a native sort call. run-dashboard-batch is for new dashboards only; never use it for formatting, polish, or refinement of an existing dashboard. Set replaceExisting only after an explicit rebuild/replace request. On a retry-safe name preflight, correct it once and retry with the same layout; never downgrade executive-summary. Never replay a partial or unknown batch; inspect live workbook state first. After a successful run-dashboard-batch for a dashboard with 2+ chart sheets, offer once to make clicking a mark filter the other sheets, unless a sheet on it has rounded bars; never add actions unasked. On a yes, call author-action once: mode filter, caption 'Click to filter (<dashboard name>)', sourceWorksheet '', sourceDashboard and targetSheet the dashboard name, clearSelection show-all, excludeSourceSheets its KPI sheets. On a caption collision or readback miss, do not retry.",
    toolSequence: ['bind-template', 'run-dashboard-batch', 'author-action'],
    forbiddenTools: ['sort-worksheet'],
    stopConditions: [
      'Do not create or change workbook content for an analytical question alone',
      'A dashboard preview does not enter this route',
      'use the normal bind-template proposal protocol with auto_apply:true on every call',
      'finish one applied sheet per analytical view',
      'finish one applied kpi-text sheet per KPI metric',
      'never downgrade executive-summary',
      'Never replay a partial or unknown batch',
      'inspect live workbook state first',
      'never add actions unasked',
      'do not retry',
    ],
    requiredEvidence: [
      'one applied worksheet receipt per requested KPI metric and analytical view',
      'one batch receipt with the requested layout',
      'author-action readback when the click-to-filter offer was accepted',
    ],
  },
  {
    kind: 'route',
    id: 'dashboard-edit-fallback',
    trigger: 'an existing dashboard edit the bounded batch cannot express',
    action:
      'use get-sheets(kind:dashboard) -> format-worksheets for constituent worksheet properties; reserve cached dashboard editing for dashboard-level properties: get-xml(kind:dashboard) -> read-cached-xml -> write-cached-xml -> apply-dashboard; stay on the scoped dashboard path.',
    toolSequence: [
      'get-sheets',
      'format-worksheets',
      'get-xml',
      'read-cached-xml',
      'write-cached-xml',
      'apply-dashboard',
    ],
    stopConditions: [
      'reserve cached dashboard editing for dashboard-level properties',
      'stay on the scoped dashboard path',
    ],
    requiredEvidence: ['format-worksheets readback receipt or dashboard apply receipt'],
  },
  {
    kind: 'route',
    id: 'story-edit-fallback',
    trigger: 'an existing story edit',
    action:
      'use compose-story for ordered dashboard points and matching size. Set replaceExisting only after an explicit rebuild/replace request; otherwise use get-xml(kind:storyboard) -> read-cached-xml -> write-cached-xml -> apply-storyboard; stay on the scoped story path.',
    toolSequence: [
      'compose-story',
      'get-xml',
      'read-cached-xml',
      'write-cached-xml',
      'apply-storyboard',
    ],
    stopConditions: ['stay on the scoped story path'],
    requiredEvidence: ['story apply receipt'],
  },
  {
    kind: 'route',
    id: 'whole-workbook-fallback',
    trigger: 'a datasource-definition or cross-artifact change no scoped apply can express',
    action:
      'use get-xml (no kind) -> read-cached-xml -> write-cached-xml -> apply-workbook; use only for datasource definitions or cross-artifact changes, and prefer a scoped apply whenever possible.',
    toolSequence: ['get-xml', 'read-cached-xml', 'write-cached-xml', 'apply-workbook'],
    stopConditions: [
      'use only for datasource definitions or cross-artifact changes',
      'prefer a scoped apply whenever possible',
    ],
    requiredEvidence: ['workbook apply receipt'],
  },
  {
    kind: 'route',
    id: 'rounded-corners',
    trigger: 'rounded corners on dashboard objects or containers',
    action:
      'For dashboard or container corners, call get-sheets with kind=dashboard, then call format-dashboard-zones. If the tool refuses, report the reason and stop. Never claim dashboard or container rounded corners are impossible before the typed tool refuses. Never use shell commands, raw whole-workbook XML, or cached XML for this ask.',
    toolSequence: ['get-sheets', 'format-dashboard-zones'],
    stopConditions: [
      'If the tool refuses, report the reason and stop',
      'Never claim dashboard or container rounded corners are impossible before the typed tool refuses',
      'Never use shell commands, raw whole-workbook XML, or cached XML for this ask',
    ],
    requiredEvidence: ['dashboard-zone readback receipt when dashboard corners were requested'],
  },
  {
    kind: 'route',
    id: 'dynamic-authoring',
    trigger:
      'an explicit request to create or change a dynamic construct or non-conventional calculated field, or a visualization using one (examples include running total, LOD, and interactivity on mark interaction such as by selecting or hovering over marks or selecting a link in a tooltip menu)',
    action: `Do not create or change workbook content for an analytical question alone. ${CONSULT_EXPERTISE_SENTENCE}Use only the author-* verbs the request needs: author-parameter, author-set, author-calc, author-action, and format-worksheets. When a requested construct depends on a parameter, author and verify that parameter before its dependents. For an author-only request, verify every requested author-* result and stop after all requested constructs have read back successfully. For a visualization request, then use ${TEMPLATE_FALLBACK_SEQUENCE}.`,
    toolSequence: [
      'search-expertise',
      'author-parameter',
      'author-set',
      'author-calc',
      'author-action',
      'format-worksheets',
      'list-templates',
      'list-available-fields',
      'build-worksheets-from-templates',
      'apply-worksheet',
    ],
    stopConditions: [
      'Do not create or change workbook content for an analytical question alone',
      'Use only the author-* verbs the request needs',
      'When a requested construct depends on a parameter, author and verify that parameter before its dependents',
      'For an author-only request, verify every requested author-* result and stop after all requested constructs have read back successfully',
    ],
    requiredEvidence: ["each author-* verb's readback-verified result object"],
  },
  {
    kind: 'route',
    id: 'edit-in-place',
    trigger: 'an edit to a populated current/existing sheet/chart/view',
    action:
      'use existing-sheet tools only: get-sheets -> ask-user if ambiguous. Use refine-worksheet for top-N, sort, explicit mark-type changes, or operation=round_bar on compatible ordinary vertical or horizontal simple or stacked bars; grouped, dual-axis, and specialty bars are excluded. Use set-member-colors to color specific members; add-field -> apply-worksheet for color, size, detail, Rows, or Columns. Never use shell commands or raw whole-workbook XML where refine-worksheet applies. Never create new sheets unless asked.',
    toolSequence: [
      'get-sheets',
      'ask-user',
      'refine-worksheet',
      'set-member-colors',
      'add-field',
      'apply-worksheet',
    ],
    stopConditions: ['Never create new sheets unless asked'],
    requiredEvidence: ['resolved worksheet/dashboard target before applying'],
  },
  {
    kind: 'prose',
    id: 'command-census',
    text: 'Command census: activate-sheet switches sheets; author-* tools author semantics; refine-worksheet edits top-N/sort/mark type or compatible rounded ordinary bars; format-dashboard-zones rounds dashboard objects; set-member-colors sets colors for members of the field on Color; add-field + apply-worksheet change encodings.',
  },
];

export function renderInstructionEntry(entry: DesktopInstructionEntry): string {
  return entry.kind === 'prose' ? entry.text : `For ${entry.trigger}, ${entry.action}`;
}

export function generateDesktopInstructions(table: readonly DesktopInstructionEntry[]): string {
  return table.map(renderInstructionEntry).join('\n\n');
}

const DEMO_PROFILE_INSTRUCTIONS = [
  'You control Tableau Desktop. Use Tableau terms: workbook/viz/sheet/field, Columns/Rows.',
  "For a chart request, use bind-template with the user's ask. Use the returned fallback tools when it cannot apply.",
  'For a dashboard, use bind-template to place views, then call run-dashboard-batch compose-only with existingWorksheetNames set to the live worksheet names.',
] as const;

/**
 * Instructions for a given session-pinning state. When pinned, the session-resolution
 * prose switches to the pinned variant (pin is the default; the agent can still target
 * another open Desktop via list-instances) rather than being dropped. Without an expertise
 * corpus the expertise tools are not registered, so routes stop naming them.
 */
export function buildDesktopInstructions({
  sessionPinned,
  profile = '',
  expertiseAvailable,
  appRoutes = [],
}: {
  sessionPinned: boolean;
  profile?: string;
  expertiseAvailable: boolean;
  appRoutes?: readonly DesktopInstructionRoute[];
}): string {
  const normalizedProfile = profile.trim().toLowerCase();
  if (normalizedProfile === 'demo') {
    return [
      ...DEMO_PROFILE_INSTRUCTIONS,
      sessionPinned ? SESSION_RESOLUTION_TEXT_PINNED : SESSION_RESOLUTION_TEXT_UNPINNED,
    ].join('\n\n');
  }

  const pinAware = sessionPinned
    ? DESKTOP_ROUTE_TABLE.map((entry) =>
        entry.id === SESSION_RESOLUTION_ID
          ? { ...entry, text: SESSION_RESOLUTION_TEXT_PINNED }
          : entry,
      )
    : DESKTOP_ROUTE_TABLE;
  const routes = expertiseAvailable ? pinAware : withoutExpertise(pinAware);
  return generateDesktopInstructions(
    routes.flatMap((entry) =>
      entry.id === 'data-value-question' ? [entry, ...appRoutes] : [entry],
    ),
  );
}

function withoutExpertise(table: readonly DesktopInstructionEntry[]): DesktopInstructionEntry[] {
  return table.flatMap((entry) => {
    if (entry.kind !== 'route' || !entry.toolSequence.some((t) => EXPERTISE_TOOL_NAMES.has(t))) {
      return [entry];
    }
    const toolSequence = entry.toolSequence.filter((t) => !EXPERTISE_TOOL_NAMES.has(t));
    return toolSequence.length === 0
      ? []
      : [{ ...entry, action: entry.action.replace(CONSULT_EXPERTISE_SENTENCE, ''), toolSequence }];
  });
}
