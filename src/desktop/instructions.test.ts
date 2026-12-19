import { buildCombinedInstructions } from '../instructions.combined.js';
import { desktopToolNames } from '../tools/desktop/toolName.js';
import { WORKSHEET_PREVIEW_ROUTE } from './appInstructions.js';
import { TOOL_PROFILE_NAMES } from './episode-events.js';
import {
  buildDesktopInstructions,
  DESKTOP_ROUTE_TABLE,
  DesktopInstructionRoute,
  EXPERTISE_TOOL_NAMES,
  generateDesktopInstructions,
  renderInstructionEntry,
  SESSION_RESOLUTION_ID,
  SESSION_RESOLUTION_TEXT_PINNED,
  SESSION_RESOLUTION_TEXT_UNPINNED,
} from './instructions.js';

const routes = DESKTOP_ROUTE_TABLE.filter(
  (entry): entry is DesktopInstructionRoute => entry.kind === 'route',
);
const routesWithAppRoutes = [...routes, WORKSHEET_PREVIEW_ROUTE];

// WHY: boundary guards keep 'apply-dashboard' from matching inside 'build-and-apply-dashboard'.
const toolMentionsInFirstMentionOrder = (text: string): string[] =>
  desktopToolNames
    .map((tool) => ({
      tool,
      index: text.search(new RegExp(`(?<![a-z0-9-])${tool}(?![a-z0-9-])`)),
    }))
    .filter(({ index }) => index !== -1)
    .sort((a, b) => a.index - b.index)
    .map(({ tool }) => tool);

describe('DESKTOP_ROUTE_TABLE', () => {
  it('entry ids are unique', () => {
    const ids = DESKTOP_ROUTE_TABLE.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('contains the required desktop routes', () => {
    expect(routes.map((route) => route.id)).toEqual(
      expect.arrayContaining([
        'rounded-bar',
        'plain-chart',
        'dashboard',
        'data-value-question',
        'edit-in-place',
      ]),
    );
  });

  it('routes slight rounded ordinary bars before generic chart and mark edits', () => {
    const routeIds = routes.map((route) => route.id);
    const rounded = routes.find((route) => route.id === 'rounded-bar');

    expect(routeIds.indexOf('rounded-bar')).toBeLessThan(routeIds.indexOf('plain-chart'));
    expect(routeIds.indexOf('rounded-bar')).toBeLessThan(routeIds.indexOf('edit-in-place'));
    expect(rounded).toMatchObject({
      toolSequence: ['refine-worksheet'],
      stopConditions: expect.arrayContaining([
        'If refine refuses a workbook with actions, stop',
        'Do not fall back to shell commands or raw whole-workbook XML',
      ]),
      requiredEvidence: [
        'programmatic structure and summary readback, plus the worksheet caption or preserved caption suppression state and alt text; manually inspect rendered bar geometry; disclose that Data Guide and View Data may show internal polygon helper fields',
      ],
    });
    expect(`${rounded?.trigger} ${rounded?.action}`).toContain('slight rounded');
    expect(`${rounded?.trigger} ${rounded?.action}`).toContain('vertical or horizontal');
    expect(`${rounded?.trigger} ${rounded?.action}`).toContain('simple or stacked');
    expect(rounded?.action).toMatch(/New chart: follow plain-chart to build it/i);
    expect(rounded?.action).toMatch(/then call refine-worksheet on its returned worksheet/i);
    expect(rounded?.action).toMatch(/Existing or just-built compatible bar.*directly/i);
    expect(rounded?.action).toContain('operation=round_bar');
    expect(rounded?.action).toContain('preset=subtle');
    expect(rounded?.action).toContain('Polygon');
    expect(rounded?.action).toContain('not a native Bar corner property');
    expect(rounded?.action).toMatch(/grouped.*dual-axis.*specialty/i);
    expect(rounded?.action).toContain('separate dashboard rounded-corners route');
    expect(rounded?.action).toMatch(/dashboard object\/container/i);
    expect(rounded?.action).toContain(
      'Only accepts plain same-dashboard filter actions proven unrelated to this sheet; other actions remain refused.',
    );
    expect(rounded?.action).toContain('If refine refuses a workbook with actions, stop');
    expect(rounded?.action).toContain(
      'Do not fall back to shell commands or raw whole-workbook XML',
    );
    expect(rounded?.action).toContain(
      'programmatic structure and summary readback, plus the worksheet caption or preserved caption suppression state and alt text; manually inspect rendered bar geometry; disclose that Data Guide and View Data may show internal polygon helper fields',
    );
  });

  it('ships a compact command census for the common semantic path', () => {
    const rendered = generateDesktopInstructions(DESKTOP_ROUTE_TABLE);
    expect(rendered).toContain('Command census:');
    expect(rendered).toContain('activate-sheet');
  });

  it('requires explicit requested encodings to participate in template discovery', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');

    expect(plainChart?.action).toContain('Put named channels in requiredChannels');
    expect(plainChart?.action).toContain('guarded artifact');
  });

  it('preserves named measures, breakdowns, and filters in the second bind call', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');

    expect(plainChart?.action).toContain(
      'Call 2 must preserve every named measure, breakdown, and filter from the exact ask; if the contract cannot resolve one, call ask-user instead of substituting a measure or dropping a filter.',
    );
  });

  it('keeps filter-bearing blocked proposals instead of sending them to artifact fallback', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');

    expect(plainChart?.action).toContain(
      'On a blocked Call 2 with retained filters, call ask-user and keep the proposal.',
    );
    expect(plainChart?.action).toContain(
      'Use the guarded artifact fallback only for a block without retained filters',
    );
  });

  it('resolves a real lower-grain Detail before repairing dense scatter encodings', () => {
    const plainChartIndex = DESKTOP_ROUTE_TABLE.findIndex((entry) => entry.id === 'plain-chart');
    const guidance = DESKTOP_ROUTE_TABLE[plainChartIndex + 1];

    expect(guidance).toMatchObject({ kind: 'prose', id: 'dense-scatter-bubble' });
    const rendered = renderInstructionEntry(guidance!);
    expect(rendered).toContain('Dense scatter/bubble + categorical color');
    expect(rendered).toContain('overrides terminal bind');
    expect(rendered).toContain(
      'get-xml(kind:worksheet, mode:inline) → list-available-fields → add-field → apply-worksheet',
    );
    expect(rendered).toContain('Replace/supplement with bounded semantic discrete Detail');
    expect(rendered).toContain('finer than Color');
    expect(rendered).toContain('use exact column_ref');
    expect(rendered).toContain('None: report/ask-user; never invent');
    expect(rendered).toContain('one-mark-per-category');
    expect(rendered).toContain('continuous color');
    expect(rendered).toContain('claim only Detail/Color persisted');
    expect(rendered).toContain('mark density unverified');
  });

  it('recognizes a filter action in the trigger and defers scope detail to expertise', () => {
    const guidance = routes.find((route) => route.id === 'dynamic-authoring');

    expect(guidance).toBeDefined();
    expect(guidance?.trigger).toContain('interactivity on mark interaction');
    expect(guidance?.trigger).toContain('by selecting or hovering over marks');
    expect(guidance?.trigger).toContain('selecting a link in a tooltip menu');

    const rendered = renderInstructionEntry(guidance!);
    expect(rendered).toContain('author-action');
    expect(rendered).toContain('Before authoring, consult the expertise docs via search-expertise');
  });

  it('names add-field then apply-worksheet as the encoding edit path', () => {
    const editInPlace = routes.find((route) => route.id === 'edit-in-place');

    expect(editInPlace?.action).toContain('add-field');
    expect(editInPlace?.action).toContain('apply-worksheet');
    expect(editInPlace?.action).toContain('color');
    expect(editInPlace?.action).toContain('explicit mark-type changes');
    expect(editInPlace?.action).toContain('Never use shell commands or raw whole-workbook XML');
    expect(editInPlace?.toolSequence).toEqual([
      'get-sheets',
      'ask-user',
      'refine-worksheet',
      'set-member-colors',
      'add-field',
      'apply-worksheet',
    ]);
    expect(editInPlace?.action).toContain('existing-sheet tools only');
    expect(editInPlace?.action).not.toContain('requested new chart');
  });

  it('census names both rounded-corner routes and the encoding pair', () => {
    const rendered = generateDesktopInstructions(DESKTOP_ROUTE_TABLE);

    expect(rendered).toContain('refine-worksheet edits top-N/sort/mark type');
    expect(rendered).toContain('compatible rounded ordinary bars');
    expect(rendered).toContain('format-dashboard-zones rounds dashboard objects');
    expect(rendered).toContain('add-field + apply-worksheet change encodings.');
  });

  it('routes dashboard rounded-corner asks through a typed scoped tool', () => {
    const roundedCorners = routes.find((route) => route.id === 'rounded-corners');

    expect(roundedCorners?.trigger).toContain('rounded corners');
    expect(roundedCorners?.action).toContain('If the tool refuses, report the reason and stop');
    expect(roundedCorners?.action).toContain(
      'dashboard or container corners, call get-sheets with kind=dashboard, then call format-dashboard-zones',
    );
    expect(roundedCorners?.action).toContain(
      'Never claim dashboard or container rounded corners are impossible before the typed tool refuses',
    );
    expect(roundedCorners?.action).toContain(
      'Never use shell commands, raw whole-workbook XML, or cached XML for this ask',
    );
    expect(roundedCorners?.toolSequence).toEqual(['get-sheets', 'format-dashboard-zones']);
    expect(roundedCorners?.requiredEvidence).toEqual([
      'dashboard-zone readback receipt when dashboard corners were requested',
    ]);
  });

  it('routes unnamed derived metrics through semantic authoring before the modern flow', () => {
    const dynamicAuthoring = routes.find((route) => route.id === 'dynamic-authoring');

    expect(dynamicAuthoring?.trigger).toContain(
      'an explicit request to create or change a dynamic construct or non-conventional calculated field, or a visualization using one',
    );
    expect(dynamicAuthoring?.trigger).toContain('non-conventional calculated field');
    expect(dynamicAuthoring?.action).toContain('Use only the author-* verbs the request needs');
    expect(dynamicAuthoring?.action).toContain(
      'When a requested construct depends on a parameter, author and verify that parameter before its dependents.',
    );
    expect(dynamicAuthoring?.action).toContain(
      'For an author-only request, verify every requested author-* result and stop after all requested constructs have read back successfully.',
    );
    expect(dynamicAuthoring?.action).not.toContain('Use author-parameter first');
    expect(dynamicAuthoring?.action).toContain('author-calc');
    expect(dynamicAuthoring?.action).toContain('format-worksheets');
    expect(dynamicAuthoring?.action).not.toContain('format-labels');
    expect(dynamicAuthoring?.toolSequence).toEqual([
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
    ]);
    expect(dynamicAuthoring?.action).toContain('build-worksheets-from-templates');
  });

  it('authors a conventional derived metric before the modern flow', () => {
    const derivedMetric = routes.find((route) => route.id === 'derived-metric');

    expect(derivedMetric?.trigger).toContain(
      'an explicit request to create or change a conventional derived metric, or a visualization using one',
    );
    expect(derivedMetric?.action).toContain(
      "For a field-only request, stop after the requested field's readback.",
    );
    expect(derivedMetric?.toolSequence).toEqual([
      'author-calc',
      'list-templates',
      'list-available-fields',
      'build-worksheets-from-templates',
      'apply-worksheet',
    ]);
    expect(derivedMetric?.action).not.toContain('bind-template');
  });

  it('is self-contained and does not require skill loading', () => {
    const rendered = generateDesktopInstructions(DESKTOP_ROUTE_TABLE);
    expect(rendered).not.toContain('tableau-desktop-authoring');
    expect(rendered).not.toContain('tableau-agent-debug');
  });

  it('caps targeted expertise consultation at one read before authoring proceeds', () => {
    const expertise = routes.find((route) => route.id === 'expertise-consult');

    expect(expertise).toMatchObject({
      trigger:
        'an unfamiliar or non-trivial authoring ask (calc-heavy, uncertain which chart fits, formatting/design)',
      toolSequence: ['search-expertise', 'read-expertise-resource'],
      stopConditions: ['read the top hit once, then proceed'],
    });
  });

  it('places the deterministic plain-chart route before expertise consultation', () => {
    const routeIds = routes.map((route) => route.id);

    expect(routeIds.indexOf('plain-chart')).toBeLessThan(routeIds.indexOf('expertise-consult'));
  });

  it('allows direct and open-intent modern template choices', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');
    expect(plainChart?.action).toContain('bind-template');
    expect(plainChart?.action).toContain('auto_apply:true');
    expect(plainChart?.action).toContain('one exact call_2_contract proposal');
    expect(plainChart?.action).toContain(
      'Terminal only with applied:true plus clean host verification, or a verified fallback apply receipt (passed or warnings)',
    );
    expect(plainChart?.action).toContain('Never rephrase or resubmit the bare ask');
    expect(plainChart?.action).toContain(
      'Use the guarded artifact fallback only for a block without retained filters, or when Call 2 still proposes or escalates',
    );
    expect(plainChart?.action).toContain('templatePlan');
    expect(plainChart?.action).toContain('Open intent builds several distinct worksheets.');
    expect(plainChart?.action).toContain('Preview/no-change');
    expect(plainChart?.action).toContain('stop before apply-worksheet');
  });

  it.each([
    ['Compare Sales across Categories', 'plain-chart', 'semantic ask', 'bind-template'],
    ['Show Sales over time', 'plain-chart', 'semantic ask', 'bind-template'],
    ['Show relationship between Sales and Profit', 'plain-chart', 'semantic ask', 'bind-template'],
    ['explicit named single chart', 'plain-chart', 'explicit chart name', 'bind-template'],
    ['preview or no-change chart', 'plain-chart', 'artifact flow', 'skip bind-template'],
    ['open multi-chart request', 'plain-chart', 'artifact flow', 'skip bind-template'],
    [
      'existing-sheet edit',
      'edit-in-place',
      'existing-sheet tools only',
      'Never create new sheets',
    ],
    ['unnamed derived metric', 'derived-metric', 'author-calc', 'no named chart type'],
  ])('route precedence: %s uses %s', (_intent, routeId, requiredAction, requiredBoundary) => {
    const route = routes.find((candidate) => candidate.id === routeId);

    expect(`${route?.trigger} ${route?.action}`).toContain(requiredAction);
    expect(`${route?.trigger} ${route?.action}`).toContain(requiredBoundary);
  });

  it('uses bind first for recognizable single-view visualization requests', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');
    expect(plainChart?.trigger).toContain('single-view visualization request');
    expect(plainChart?.trigger).toContain('common semantic asks');
    expect(plainChart?.action).toContain('semantic ask may return one bounded proposal');
    expect(plainChart?.toolSequence).toEqual([
      'bind-template',
      'ask-user',
      'list-templates',
      'list-available-fields',
      'build-worksheets-from-templates',
      'apply-worksheet',
    ]);
    expect(plainChart?.action).not.toMatch(/confirm|expire|same.session|re-list/i);
  });

  it('uses template binding for a chart requested on an explicitly named blank worksheet', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');

    expect(plainChart?.action).toContain('explicitly named existing blank worksheet');
    expect(plainChart?.action).toContain('chart-creation target, not an edit');
    expect(plainChart?.action).toContain('bind-template with target_worksheet');
  });

  it('keeps populated existing-sheet edits on the manual edit-in-place route', () => {
    const plainChart = routes.find((route) => route.id === 'plain-chart');
    const editInPlace = routes.find((route) => route.id === 'edit-in-place');

    expect(plainChart?.action).toContain(
      'Existing-sheet edits on populated worksheets stay on the edit-in-place route',
    );
    expect(editInPlace?.trigger).toContain('populated');
    expect(editInPlace?.action).toContain('add-field');
    expect(editInPlace?.action).toContain('apply-worksheet');
    expect(editInPlace?.action).not.toContain('bind-template');
  });

  it('asks only when ambiguity changes written workbook content', () => {
    const ambiguity = DESKTOP_ROUTE_TABLE.find((entry) => entry.id === 'ask-user-ambiguity');

    expect(ambiguity).toMatchObject({
      kind: 'prose',
      text: expect.stringContaining('If ambiguity changes workbook content'),
    });
    expect(ambiguity?.kind === 'prose' ? ambiguity.text : '').toContain(
      'call ask-user with urgency=blocking; stop.',
    );
  });

  it('answers only from the rows get-summary-data returns', () => {
    const dataValueQuestion = routes.find((route) => route.id === 'data-value-question');

    expect(dataValueQuestion).toMatchObject({
      action: 'on a populated worksheet, call get-summary-data; answer only from returned rows.',
      stopConditions: ['answer only from returned rows'],
      requiredEvidence: ['get-summary-data returned rows'],
    });
  });

  it('states a plan-before-build gate with the MAGNITUDE/MEMBERSHIP classification', () => {
    const rendered = generateDesktopInstructions(DESKTOP_ROUTE_TABLE);
    expect(rendered).toContain('MAGNITUDE');
    expect(rendered).toContain('MEMBERSHIP');
  });

  it('routes dashboard composition through one bounded batch', () => {
    const dashboard = routes.find((route) => route.id === 'dashboard');
    expect(dashboard).toMatchObject({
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
    });
    expect(dashboard?.action).toContain('auto_apply:true');
    expect(dashboard?.action).toContain('only live non-KPI chart names');
    expect(dashboard?.action).toContain('ordered live KPI names');
    expect(dashboard?.action).toContain('KPI worksheet and title');
    expect(dashboard?.action).toContain('never pass a generic starter name');
    expect(dashboard?.action).toContain('separate guarded artifact fallback');
    expect(dashboard?.action).toContain('Top 10 before composition');
    expect(dashboard?.action).toContain('topN:10');
    expect(dashboard?.action).toContain('never add a native sort call');
    expect(dashboard?.action).toContain('clear measures from the data');
    expect(dashboard?.action).toContain('omit KPIs and ask');
    expect(dashboard?.action).not.toContain('otherwise Sales, Profit');
    expect(dashboard?.action).not.toContain('zero worksheet apply tasks');
    expect(dashboard?.action).toContain('Never replay a partial or unknown batch');
    expect(dashboard?.action).toContain('inspect live workbook state first');
    expect(dashboard?.action).toContain('run-dashboard-batch is for new dashboards only');
    expect(dashboard?.action).toContain(
      'never use it for formatting, polish, or refinement of an existing dashboard',
    );
    expect(dashboard?.action).toContain(
      'Set replaceExisting only after an explicit rebuild/replace request',
    );
    expect(dashboard?.action).not.toContain('dashboard-auto-apply');
  });

  it('does not send dashboard edits through worksheet-only tools', () => {
    const editInPlace = routes.find((route) => route.id === 'edit-in-place');

    expect(editInPlace?.trigger).not.toContain('dashboard');
  });

  it('routes unsupported dashboard edits through the scoped dashboard fallback', () => {
    const dashboardEdit = routes.find((route) => route.id === 'dashboard-edit-fallback');

    expect(dashboardEdit?.trigger).toBe(
      'an existing dashboard edit the bounded batch cannot express',
    );
    expect(dashboardEdit?.action).toContain(
      'get-sheets(kind:dashboard) -> format-worksheets for constituent worksheet properties',
    );
    expect(dashboardEdit?.action).toContain(
      'reserve cached dashboard editing for dashboard-level properties',
    );
    expect(dashboardEdit?.toolSequence).toEqual([
      'get-sheets',
      'format-worksheets',
      'get-xml',
      'read-cached-xml',
      'write-cached-xml',
      'apply-dashboard',
    ]);
    expect(dashboardEdit?.stopConditions).toEqual([
      'reserve cached dashboard editing for dashboard-level properties',
      'stay on the scoped dashboard path',
    ]);
    expect(dashboardEdit?.requiredEvidence).toEqual([
      'format-worksheets readback receipt or dashboard apply receipt',
    ]);
  });

  it('routes story edits through the scoped story fallback', () => {
    const storyEdit = routes.find((route) => route.id === 'story-edit-fallback');

    expect(storyEdit).toMatchObject({
      trigger: 'an existing story edit',
      toolSequence: [
        'compose-story',
        'get-xml',
        'read-cached-xml',
        'write-cached-xml',
        'apply-storyboard',
      ],
      stopConditions: ['stay on the scoped story path'],
    });
    expect(storyEdit?.action).toContain('ordered dashboard points');
    expect(storyEdit?.action).toContain(
      'Set replaceExisting only after an explicit rebuild/replace request',
    );
  });

  it('reserves whole-workbook apply for datasource definitions or cross-artifact changes', () => {
    const workbookFallback = routes.find((route) => route.id === 'whole-workbook-fallback');

    expect(workbookFallback).toMatchObject({
      trigger: 'a datasource-definition or cross-artifact change no scoped apply can express',
      toolSequence: ['get-xml', 'read-cached-xml', 'write-cached-xml', 'apply-workbook'],
      stopConditions: [
        'use only for datasource definitions or cross-artifact changes',
        'prefer a scoped apply whenever possible',
      ],
    });
  });

  it.each(routesWithAppRoutes)(
    'route "$id" declares a tool sequence and stop conditions',
    (route) => {
      expect(route.toolSequence.length).toBeGreaterThan(0);
      expect(route.stopConditions.length).toBeGreaterThan(0);
    },
  );

  it.each(routesWithAppRoutes)('route "$id" renders as "For <trigger>, <action>"', (route) => {
    expect(renderInstructionEntry(route)).toBe(`For ${route.trigger}, ${route.action}`);
  });

  it.each(routesWithAppRoutes)(
    'route "$id" toolSequence lists exactly the tools its rendered block names, in first-mention order',
    (route) => {
      expect(toolMentionsInFirstMentionOrder(renderInstructionEntry(route))).toEqual([
        ...route.toolSequence,
      ]);
    },
  );

  it.each(routesWithAppRoutes)(
    'route "$id" rendered block states each stop condition verbatim',
    (route) => {
      const rendered = renderInstructionEntry(route);
      for (const stopCondition of route.stopConditions) {
        expect(rendered).toContain(stopCondition);
      }
    },
  );
});

describe('generateDesktopInstructions', () => {
  it('renders every entry in table order, one paragraph each, separated by blank lines', () => {
    const generated = generateDesktopInstructions(DESKTOP_ROUTE_TABLE);
    expect(generated.split('\n\n')).toEqual(DESKTOP_ROUTE_TABLE.map(renderInstructionEntry));
  });
});

describe('buildDesktopInstructions', () => {
  const sessionResolutionEntry = DESKTOP_ROUTE_TABLE.find(
    (entry) => entry.id === SESSION_RESOLUTION_ID && entry.kind === 'prose',
  );

  it('keeps the unpinned session-resolution guidance when no session is pinned', () => {
    const unpinned = buildDesktopInstructions({ sessionPinned: false, expertiseAvailable: true });
    expect(unpinned).toBe(generateDesktopInstructions(DESKTOP_ROUTE_TABLE));
    expect(unpinned).toContain(SESSION_RESOLUTION_TEXT_UNPINNED);
    expect(unpinned).toContain('list-instances');
  });

  it('adds only the worksheet preview route when available', () => {
    const options = { sessionPinned: false, expertiseAvailable: true };
    const off = generateDesktopInstructions(DESKTOP_ROUTE_TABLE);
    expect(buildDesktopInstructions({ ...options, appRoutes: [] })).toBe(off);
    const on = buildDesktopInstructions({ ...options, appRoutes: [WORKSHEET_PREVIEW_ROUTE] });
    const line =
      "For a request to show, see or open a worksheet's data or rows, call show-worksheet-data; not for data-value questions.";
    expect(on.split('\n\n').filter((entry) => entry.includes('show-worksheet-data'))).toEqual([
      line,
    ]);
    expect(buildCombinedInstructions({ ...options, appRoutes: [WORKSHEET_PREVIEW_ROUTE] })).toBe(
      buildCombinedInstructions(options),
    );
    expect(on.replace(`\n\n${line}`, '')).toBe(off);
    expect(
      buildDesktopInstructions({
        ...options,
        profile: 'demo',
        appRoutes: [WORKSHEET_PREVIEW_ROUTE],
      }),
    ).toBe(buildDesktopInstructions({ ...options, profile: 'demo' }));
  });

  it('swaps in pin-aware session guidance when a session is pinned', () => {
    const pinned = buildDesktopInstructions({ sessionPinned: true, expertiseAvailable: true });
    expect(sessionResolutionEntry?.kind).toBe('prose');
    expect(pinned).toContain(SESSION_RESOLUTION_TEXT_PINNED);
    // Still names list-instances — the pin is a default, and the agent may target another Desktop.
    expect(pinned).toContain('list-instances');
    expect(pinned).not.toContain(SESSION_RESOLUTION_TEXT_UNPINNED);
    // The other routes must survive untouched.
    expect(pinned).toContain('You control Tableau Desktop.');
  });

  it('uses binder-first explicit charts with a guarded artifact fallback for the default profile', () => {
    const instructions = buildDesktopInstructions({
      sessionPinned: false,
      profile: '',
      expertiseAvailable: true,
    });

    expect(instructions).toContain(
      'list-templates -> list-available-fields -> build-worksheets-from-templates -> apply-worksheet',
    );
    expect(instructions).toContain('artifacts coexist');
    expect(instructions).toContain('Open intent builds several distinct worksheets.');
    expect(instructions).toContain('stop before apply-worksheet');
    expect(instructions).toContain('Apply exact templatePlan sequentially');
    expect(instructions).toContain('never replay uncertain apply');
    expect(instructions).toContain('bind-template');
    expect(instructions).toContain('auto_apply:true');
    expect(instructions).toContain('one exact call_2_contract proposal');
    expect(instructions).toContain(
      'Terminal only with applied:true plus clean host verification, or a verified fallback apply receipt (passed or warnings)',
    );
    expect(instructions).toContain('Never rephrase or resubmit the bare ask');
    expect(instructions).not.toMatch(
      /re-list|turn gate|forced confirmation|build-one-then-apply|expiry|same-session invalidation/i,
    );
  });

  it.each([false, true])(
    'names no expertise tool when the corpus is empty, sessionPinned=%s',
    (sessionPinned) => {
      const instructions = buildDesktopInstructions({ sessionPinned, expertiseAvailable: false });

      expect(instructions).not.toMatch(/expertise/i);
      expect(instructions).toContain(
        'Do not create or change workbook content for an analytical question alone. Use only the author-* verbs the request needs',
      );
      expect(instructions).toContain(
        sessionPinned ? SESSION_RESOLUTION_TEXT_PINNED : SESSION_RESOLUTION_TEXT_UNPINNED,
      );
    },
  );

  it('keeps every non-expertise entry when the corpus is empty', () => {
    const withCorpus = buildDesktopInstructions({ sessionPinned: false, expertiseAvailable: true });
    const withoutCorpus = buildDesktopInstructions({
      sessionPinned: false,
      expertiseAvailable: false,
    });
    const expertiseEntryIds = new Set(
      routes
        .filter((route) => route.toolSequence.some((tool) => EXPERTISE_TOOL_NAMES.has(tool)))
        .map((route) => route.id),
    );

    expect([...expertiseEntryIds].sort()).toEqual(['dynamic-authoring', 'expertise-consult']);
    for (const entry of DESKTOP_ROUTE_TABLE.filter((e) => !expertiseEntryIds.has(e.id))) {
      expect(withoutCorpus).toContain(renderInstructionEntry(entry));
    }
    expect(withCorpus).toContain('FIRST search-expertise');
    expect(withoutCorpus).not.toContain('FIRST search-expertise');
  });

  it('keeps legacy template guidance only for demo', () => {
    const demo = buildDesktopInstructions({
      sessionPinned: false,
      profile: 'demo',
      expertiseAvailable: true,
    });

    expect(demo).toContain('bind-template');
    expect(demo).toContain('run-dashboard-batch');
    expect(demo).toContain('compose-only');
    expect(demo).toContain('live worksheet names');
    expect(demo).not.toContain('build-worksheets-from-templates');
  });

  it.each(['dynamic-authoring', 'full', 'combined-lean'])(
    'serves binder-first charts with the modern artifact fallback for profile %s',
    (profile) => {
      const instructions = buildDesktopInstructions({
        sessionPinned: false,
        profile,
        expertiseAvailable: true,
      });
      expect(instructions).toContain('build-worksheets-from-templates');
      expect(instructions).toContain('bind-template');
    },
  );

  it.each(['', 'dynamic-authoring', 'full'])(
    'advertises explicit workbook-change scope for profile %s',
    (profile) => {
      const instructions = buildDesktopInstructions({
        sessionPinned: false,
        profile,
        expertiseAvailable: true,
      });

      expect(instructions).toContain(
        'For an explicit request to create or change a conventional derived metric, or a visualization using one',
      );
      expect(instructions).toContain(
        'For an explicit request to create or change a dynamic construct or non-conventional calculated field, or a visualization using one',
      );
      expect(instructions).toContain('For an explicit request to create or rebuild a dashboard');
      expect(instructions).toContain(
        'Do not create or change workbook content for an analytical question alone.',
      );
    },
  );
});

// Claude Code CLI 2.1.307 shows only this many UTF-16 units of server instructions by default.
const CLAUDE_CODE_DEFAULT_INSTRUCTIONS_LIMIT = 4_096;
// The limit TAS sets for its own Claude Code sessions.
const CLAUDE_CODE_RAISED_INSTRUCTIONS_LIMIT = 16_384;

const CORE_ENTRY_IDS = [
  'preamble',
  'ask-user-ambiguity',
  'analytical-question-no-write',
  'data-value-question',
  'no-native-tool-escape',
  SESSION_RESOLUTION_ID,
  'preflight-rejection',
  'rounded-bar',
  'plain-chart',
  'dense-scatter-bubble',
];

const PROFILES_WITHOUT_TABLE = ['demo'];
const TABLE_PROFILES = ['', 'not-a-profile', ...TOOL_PROFILE_NAMES].filter(
  (profile) => !PROFILES_WITHOUT_TABLE.includes(profile),
);

const visibleUnderCliCut = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const kept = text.slice(0, limit);
  const last = kept.charCodeAt(kept.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? kept.slice(0, -1) : kept;
};

type Variant = { name: string; text: string; profile: string; sessionPinned: boolean };

const variants = (profiles: readonly string[]): Variant[] =>
  profiles.flatMap((profile) =>
    [false, true].flatMap((sessionPinned) => {
      const desktop = buildDesktopInstructions({
        sessionPinned,
        profile,
        expertiseAvailable: true,
      });
      return [
        { name: 'standalone', text: desktop },
        {
          name: 'standalone with worksheet preview',
          text: buildDesktopInstructions({
            sessionPinned,
            profile,
            expertiseAvailable: true,
            appRoutes: [WORKSHEET_PREVIEW_ROUTE],
          }),
        },
        {
          name: 'combined',
          text: buildCombinedInstructions({ sessionPinned, profile, expertiseAvailable: true }),
        },
      ].map(({ name, text }) => ({
        name: `${name} profile=${JSON.stringify(profile)} pinned=${sessionPinned}`,
        text,
        profile,
        sessionPinned,
      }));
    }),
  );

describe('instruction visibility under the Claude Code default cut', () => {
  it('puts the core entries first, in order', () => {
    expect(DESKTOP_ROUTE_TABLE.slice(0, CORE_ENTRY_IDS.length).map((entry) => entry.id)).toEqual(
      CORE_ENTRY_IDS,
    );
  });

  it.each(variants(TABLE_PROFILES).map((v) => [v.name, v] as const))(
    'shows every core entry whole in %s',
    (_name, { text, sessionPinned }) => {
      const visible = visibleUnderCliCut(text, CLAUDE_CODE_DEFAULT_INSTRUCTIONS_LIMIT);
      for (const id of CORE_ENTRY_IDS) {
        const entry = DESKTOP_ROUTE_TABLE.find((e) => e.id === id)!;
        const rendered =
          sessionPinned && id === SESSION_RESOLUTION_ID
            ? SESSION_RESOLUTION_TEXT_PINNED
            : renderInstructionEntry(entry);
        const end = text.indexOf(rendered) + rendered.length;
        expect(
          end,
          `${id} ends at ${end}, ${end - CLAUDE_CODE_DEFAULT_INSTRUCTIONS_LIMIT} over the limit`,
        ).toBeLessThanOrEqual(CLAUDE_CODE_DEFAULT_INSTRUCTIONS_LIMIT);
        expect(visible, `${id} is cut`).toContain(rendered);
      }
    },
  );

  it.each(variants(PROFILES_WITHOUT_TABLE).map((v) => [v.name, v] as const))(
    'fits demo whole within the default limit in %s',
    (_name, { text }) => {
      expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_DEFAULT_INSTRUCTIONS_LIMIT);
    },
  );

  it.each(
    variants([...TABLE_PROFILES, ...PROFILES_WITHOUT_TABLE]).map((v) => [v.name, v] as const),
  )('fits within the raised limit in %s', (_name, { text }) => {
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_RAISED_INSTRUCTIONS_LIMIT);
  });
});
