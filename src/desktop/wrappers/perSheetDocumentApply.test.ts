import { Err, Ok } from 'ts-results-es';

import * as loggerModule from '../../logging/logger.js';
import { makeExecutorMock } from '../externalApi/executor.mock.js';
import * as validationRegistry from '../validation/registry.js';
import { LIVE_WITH_SETTINGS_XML, STALE_SCAFFOLD_XML } from './addInSettings.fixtures.js';
import { sourceSha256 } from './cacheFingerprint.js';
import { type PerSheetKind, tryApplyViaPerSheetRoute } from './perSheetDocumentApply.js';

// Focus is a required argument at every write seam; suites not about navigation pass the
// disposition that dispatches nothing.
const NO_FOCUS = { navigate: 'none', reason: 'intermediate-leg' } as const;

type KindFixture = {
  kind: PerSheetKind;
  sheetName: string;
  fragmentXml: string;
  listMethod: 'listWorksheets' | 'listDashboards' | 'listStoryboards';
  listValue: Record<string, Array<{ id: string; name: string }>>;
  applyMethod: 'applyWorksheetDocument' | 'applyDashboardDocument' | 'applyStoryboardDocument';
  getMethod: 'getWorksheetDocument' | 'getDashboardDocument' | 'getStoryboardDocument';
  id: string;
};

const FIXTURES: KindFixture[] = [
  {
    kind: 'worksheet',
    sheetName: 'Sheet 1',
    fragmentXml: "<worksheet name='Sheet 1'><table><rows /></table></worksheet>",
    listMethod: 'listWorksheets',
    listValue: { worksheets: [{ id: 'sheet-1', name: 'Sheet 1' }] },
    applyMethod: 'applyWorksheetDocument',
    getMethod: 'getWorksheetDocument',
    id: 'sheet-1',
  },
  {
    kind: 'dashboard',
    sheetName: 'Sales Dashboard',
    fragmentXml: "<dashboard name='Sales Dashboard'><zones /></dashboard>",
    listMethod: 'listDashboards',
    listValue: { dashboards: [{ id: 'dash-1', name: 'Sales Dashboard' }] },
    applyMethod: 'applyDashboardDocument',
    getMethod: 'getDashboardDocument',
    id: 'dash-1',
  },
  {
    kind: 'storyboard',
    sheetName: 'QBR Story',
    fragmentXml: "<dashboard name='QBR Story' type='storyboard'><zones /></dashboard>",
    listMethod: 'listStoryboards',
    listValue: { storyboards: [{ id: 'story-1', name: 'QBR Story' }] },
    applyMethod: 'applyStoryboardDocument',
    getMethod: 'getStoryboardDocument',
    id: 'story-1',
  },
];

describe('tryApplyViaPerSheetRoute', () => {
  const mockSignal = new AbortController().signal;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(FIXTURES)(
    'posts the $kind fragment as-is to its per-sheet route and reports applied',
    async ({ kind, sheetName, fragmentXml, listMethod, listValue, applyMethod, id }) => {
      const apply = vi
        .fn()
        .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
      const executor = makeExecutorMock({
        [listMethod]: vi.fn().mockResolvedValue(Ok(listValue)),
        [applyMethod]: apply,
      });

      const result = await tryApplyViaPerSheetRoute({
        kind,
        sheetName,
        fragmentXml,
        focus: NO_FOCUS,
        executor,
        signal: mockSignal,
      });

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value).toEqual({
          status: 'applied',
          id,
          name: sheetName,
          fragmentXml,
          documentWarnings: [],
        });
      }
      // The route resolves by id, and the posted body is the sheet fragment as-is (Tableau Desktop
      // wraps it into the live workbook server-side — the MCP does not build a <workbook> envelope).
      expect(apply).toHaveBeenCalledTimes(1);
      const [postedId, postedXml] = apply.mock.calls[0];
      expect(postedId).toBe(id);
      expect(postedXml).toBe(fragmentXml);
      expect(postedXml).not.toContain('<workbook>');
    },
  );

  it('retains inline diagnostics for the exact worksheet addressed by the document POST', async () => {
    const fixture = FIXTURES[0];
    const diagnostics = {
      worksheets: [
        {
          worksheetId: fixture.id,
          status: 'partial' as const,
          invalidFields: [],
          message: 'Some fields could not be checked.',
        },
      ],
    };
    const applyWorksheetDocument = vi.fn().mockResolvedValue(
      Ok({
        command_id: 'cmd-apply',
        status: 'completed',
        submitted_at: '',
        diagnostics,
      }),
    );
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(Ok(fixture.listValue)),
      applyWorksheetDocument,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: fixture.kind,
      sheetName: fixture.sheetName,
      fragmentXml: fixture.fragmentXml,
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(result.unwrap()).toMatchObject({ status: 'applied', id: fixture.id, diagnostics });
  });

  it.each([
    {
      ...FIXTURES[0],
      sheetName: 'sheet-1',
      fragmentXml:
        "<worksheet name='Old worksheet'><table><rows /></table><simple-id uuid='sheet-1' /></worksheet>",
      currentName: 'Renamed worksheet',
      listValue: { worksheets: [{ id: 'sheet-1', name: 'Renamed worksheet' }] },
    },
    {
      ...FIXTURES[1],
      sheetName: 'dash-1',
      fragmentXml:
        "<dashboard name='Old dashboard'><zones /><simple-id uuid='dash-1' /></dashboard>",
      currentName: 'Renamed dashboard',
      listValue: { dashboards: [{ id: 'dash-1', name: 'Renamed dashboard' }] },
    },
    {
      ...FIXTURES[2],
      sheetName: 'story-1',
      fragmentXml:
        "<dashboard name='Old story' type='storyboard'><zones /><simple-id uuid='story-1' /></dashboard>",
      currentName: 'Renamed story',
      listValue: { storyboards: [{ id: 'story-1', name: 'Renamed story' }] },
    },
  ])(
    'refuses a $kind fragment whose name differs from the live name, with a hash and zero applies',
    async ({
      kind,
      sheetName,
      fragmentXml,
      listMethod,
      listValue,
      applyMethod,
      getMethod,
      currentName,
      id,
    }) => {
      const apply = vi.fn();
      const liveXml = fragmentXml.replace(/name='[^']*'/, `name='${currentName}'`);
      const executor = makeExecutorMock({
        [listMethod]: vi.fn().mockResolvedValue(Ok(listValue)),
        [getMethod]: vi.fn().mockResolvedValue(Ok({ xml: liveXml })),
        [applyMethod]: apply,
      });

      const result = await tryApplyViaPerSheetRoute({
        kind,
        sheetName,
        fragmentXml,
        expectedSourceHash: sourceSha256(liveXml),
        focus: NO_FOCUS,
        executor,
        signal: mockSignal,
      });

      expect(result.unwrap()).toEqual({
        type: 'name-differs',
        submittedName: fragmentXml.match(/name='([^']*)'/)?.[1],
        liveName: currentName,
      });
      expect(id).toBeTruthy();
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: 'by id', ref: 'sheet-1' },
    { label: 'by name', ref: 'Renamed worksheet' },
  ])('refuses a renamed worksheet with no hash, resolved $label', async ({ ref }) => {
    const applyWorksheetDocument = vi.fn();
    const executor = makeExecutorMock({
      listWorksheets: vi
        .fn()
        .mockResolvedValue(Ok({ worksheets: [{ id: 'sheet-1', name: 'Renamed worksheet' }] })),
      applyWorksheetDocument,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: ref,
      fragmentXml:
        "<worksheet name='Old worksheet'><column formula=\"real:&#13;\" /><simple-id uuid='sheet-1' /></worksheet>",
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.unwrap()).toEqual({
      type: 'name-differs',
      submittedName: 'Old worksheet',
      liveName: 'Renamed worksheet',
    });
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'NFD vs NFC', fragment: 'Cafe\u0301', live: 'Caf\u00e9' },
    { label: 'trailing space', fragment: 'Sales ', live: 'Sales' },
    { label: 'numeric entity vs decoded name', fragment: 'Caf&#233;', live: 'Caf\u00e9' },
  ])('applies unchanged when names differ only by $label', async ({ fragment, live }) => {
    const apply = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
    const executor = makeExecutorMock({
      listWorksheets: vi
        .fn()
        .mockResolvedValue(Ok({ worksheets: [{ id: 'sheet-1', name: live }] })),
      applyWorksheetDocument: apply,
    });
    const fragmentXml = `<worksheet name='${fragment}'><simple-id uuid='sheet-1' /></worksheet>`;

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'sheet-1',
      fragmentXml,
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.unwrap()).toMatchObject({ status: 'applied' });
    expect(apply).toHaveBeenCalledWith('sheet-1', fragmentXml, mockSignal);
  });

  it('accepts an unchanged preexisting blocker using one live target GET', async () => {
    const fixture = FIXTURES[0];
    const issue = { ruleId: 'existing', severity: 'error' as const, message: 'already broken' };
    vi.spyOn(validationRegistry, 'runValidation')
      .mockReturnValueOnce({ valid: false, issues: [issue] })
      .mockReturnValueOnce({ valid: false, issues: [issue] });
    const getDocument = vi.fn().mockResolvedValue(Ok({ xml: fixture.fragmentXml }));
    const apply = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
    const executor = makeExecutorMock({
      [fixture.listMethod]: vi.fn().mockResolvedValue(Ok(fixture.listValue)),
      [fixture.getMethod]: getDocument,
      [fixture.applyMethod]: apply,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: fixture.kind,
      sheetName: fixture.sheetName,
      fragmentXml: fixture.fragmentXml,
      expectedSourceHash: sourceSha256(fixture.fragmentXml),
      validationContext: 'worksheet',
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) expect(result.value).toMatchObject({ status: 'applied' });
    expect(getDocument).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
  });

  it.each([
    ['new', [], [{ ruleId: 'new', severity: 'error' as const, message: 'new blocker' }]],
    [
      'worsened',
      [{ ruleId: 'same', severity: 'error' as const, message: 'same', occurrenceCount: 1 }],
      [{ ruleId: 'same', severity: 'error' as const, message: 'same', occurrenceCount: 2 }],
    ],
  ])(
    'returns validation-failed before POST for a %s blocker',
    async (_label, liveIssues, candidateIssues) => {
      const fixture = FIXTURES[0];
      vi.spyOn(validationRegistry, 'runValidation')
        .mockReturnValueOnce({ valid: liveIssues.length === 0, issues: liveIssues })
        .mockReturnValueOnce({ valid: false, issues: candidateIssues });
      const apply = vi.fn();
      const getDocument = vi.fn().mockResolvedValue(Ok({ xml: fixture.fragmentXml }));
      const executor = makeExecutorMock({
        [fixture.listMethod]: vi.fn().mockResolvedValue(Ok(fixture.listValue)),
        [fixture.getMethod]: getDocument,
        [fixture.applyMethod]: apply,
      });

      const result = await tryApplyViaPerSheetRoute({
        kind: fixture.kind,
        sheetName: fixture.sheetName,
        fragmentXml: fixture.fragmentXml,
        validationContext: 'worksheet',
        focus: NO_FOCUS,
        executor,
        signal: mockSignal,
      });

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value).toEqual({ type: 'validation-failed', issues: candidateIssues });
      }
      expect(getDocument).toHaveBeenCalledOnce();
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('checks source hash before differential validation and never posts stale input', async () => {
    const fixture = FIXTURES[0];
    const validation = vi.spyOn(validationRegistry, 'runValidation');
    const apply = vi.fn();
    const getDocument = vi.fn().mockResolvedValue(Ok({ xml: fixture.fragmentXml }));
    const executor = makeExecutorMock({
      [fixture.listMethod]: vi.fn().mockResolvedValue(Ok(fixture.listValue)),
      [fixture.getMethod]: getDocument,
      [fixture.applyMethod]: apply,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: fixture.kind,
      sheetName: fixture.sheetName,
      fragmentXml: fixture.fragmentXml,
      expectedSourceHash: '0'.repeat(64),
      validationContext: 'worksheet',
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isOk() && result.value).toBe('source-drift');
    expect(getDocument).toHaveBeenCalledOnce();
    expect(validation).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('blocks populating a blank worksheet that is already a dashboard member', async () => {
    const blankWorksheet = `<worksheet name='Sheet 1'><table>
      <view><datasources><datasource name='Sample - Superstore' /></datasources>
        <datasource-dependencies datasource='Sample - Superstore'>
          <column name='[Category]' datatype='string' role='dimension' type='nominal' />
          <column-instance name='[none:Category:nk]' column='[Category]' derivation='None' pivot='key' type='nominal' />
        </datasource-dependencies>
        <aggregation value='true' />
      </view>
      <style /><panes><pane><view><breakdown value='auto' /></view><mark class='Automatic' /></pane></panes>
      <rows /><cols />
    </table><simple-id uuid='sheet-1' /></worksheet>`;
    const populatedWorksheet = `<worksheet name='Sheet 1'><table>
      <view><datasources><datasource name='Sample - Superstore' /></datasources>
        <datasource-dependencies datasource='Sample - Superstore' />
        <aggregation value='true' />
      </view>
      <style /><panes><pane><view><breakdown value='auto' /></view><mark class='Automatic' /></pane></panes>
      <rows>[Sample - Superstore].[none:Category:nk]</rows>
      <cols>[Sample - Superstore].[sum:Profit:qk]</cols>
    </table><simple-id uuid='sheet-1' /></worksheet>`;
    const applyWorksheetDocument = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(
        Ok({
          worksheets: [
            {
              id: 'sheet-1',
              name: 'Sheet 1',
              hidden: false,
              isActiveSheet: true,
              isAutoUpdatesPaused: false,
              index: 0,
              datasources: [],
            },
          ],
        }),
      ),
      getWorksheetDocument: vi.fn().mockResolvedValue(Ok({ xml: blankWorksheet })),
      listDashboards: vi.fn().mockResolvedValue(
        Ok({
          dashboards: [
            {
              id: 'dashboard-1',
              name: 'Dashboard 1',
              hidden: false,
              isActiveSheet: false,
              isAutoUpdatesPaused: false,
              index: 1,
              containedSheets: ['sheet-1'],
            },
          ],
        }),
      ),
      applyWorksheetDocument,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 1',
      fragmentXml: populatedWorksheet,
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toEqual({
        type: 'dashboard-member-blank-transition',
        dashboards: ['Dashboard 1'],
      });
    }
    expect(applyWorksheetDocument).not.toHaveBeenCalled();
  });

  it('keeps encoding-only dashboard-member worksheet edits on the per-sheet route', async () => {
    const liveWorksheet = `<worksheet name='Sheet 1'><table>
      <view><datasources><datasource name='Sample - Superstore' /></datasources>
        <datasource-dependencies datasource='Sample - Superstore'>
          <column name='[Category]' datatype='string' role='dimension' type='nominal' />
          <column-instance name='[none:Category:nk]' column='[Category]' derivation='None' pivot='key' type='nominal' />
        </datasource-dependencies>
      </view>
      <panes><pane><encodings><encoding attr='color' field='[none:Category:nk]' type='palette' /></encodings></pane></panes>
      <rows /><cols />
    </table></worksheet>`;
    const editedWorksheet = liveWorksheet.replace(
      '<rows />',
      '<rows>[Sample - Superstore].[none:Category:nk]</rows>',
    );
    const applyWorksheetDocument = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(
        Ok({
          worksheets: [
            {
              id: 'sheet-1',
              name: 'Sheet 1',
              hidden: false,
              isActiveSheet: true,
              isAutoUpdatesPaused: false,
              index: 0,
              datasources: ['Sample - Superstore'],
            },
          ],
        }),
      ),
      getWorksheetDocument: vi.fn().mockResolvedValue(Ok({ xml: liveWorksheet })),
      listDashboards: vi.fn().mockResolvedValue(
        Ok({
          dashboards: [
            {
              id: 'dashboard-1',
              name: 'Dashboard 1',
              hidden: false,
              isActiveSheet: false,
              isAutoUpdatesPaused: false,
              index: 1,
              containedSheets: ['sheet-1'],
            },
          ],
        }),
      ),
      applyWorksheetDocument,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 1',
      fragmentXml: editedWorksheet,
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isOk() && result.value).toMatchObject({ status: 'applied' });
    expect(applyWorksheetDocument).toHaveBeenCalledOnce();
  });

  it('keeps populated dashboard-member worksheet edits on the per-sheet route', async () => {
    const liveWorksheet = `<worksheet name='Sheet 1'><table>
      <view><datasources><datasource name='Sample - Superstore' /></datasources>
        <datasource-dependencies datasource='Sample - Superstore' />
      </view>
      <rows>[Sample - Superstore].[none:Category:nk]</rows>
      <cols>[Sample - Superstore].[sum:Sales:qk]</cols>
    </table></worksheet>`;
    const editedWorksheet = liveWorksheet.replace('[sum:Sales:qk]', '[sum:Profit:qk]');
    const applyWorksheetDocument = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(
        Ok({
          worksheets: [
            {
              id: 'sheet-1',
              name: 'Sheet 1',
              hidden: false,
              isActiveSheet: true,
              isAutoUpdatesPaused: false,
              index: 0,
              datasources: ['Sample - Superstore'],
            },
          ],
        }),
      ),
      getWorksheetDocument: vi.fn().mockResolvedValue(Ok({ xml: liveWorksheet })),
      listDashboards: vi.fn().mockResolvedValue(
        Ok({
          dashboards: [
            {
              id: 'dashboard-1',
              name: 'Dashboard 1',
              hidden: false,
              isActiveSheet: false,
              isAutoUpdatesPaused: false,
              index: 1,
              containedSheets: ['sheet-1'],
            },
          ],
        }),
      ),
      applyWorksheetDocument,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 1',
      fragmentXml: editedWorksheet,
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) expect(result.value).toMatchObject({ status: 'applied' });
    expect(applyWorksheetDocument).toHaveBeenCalledOnce();
  });

  it.each(FIXTURES.filter(({ kind }) => kind !== 'worksheet'))(
    'refuses a stale $kind source before posting the target fragment',
    async ({ kind, sheetName, fragmentXml, listMethod, listValue, applyMethod, getMethod }) => {
      const apply = vi.fn();
      const getDocument = vi.fn().mockResolvedValue(Ok({ xml: `${fragmentXml}<!-- changed -->` }));
      const executor = makeExecutorMock({
        [listMethod]: vi.fn().mockResolvedValue(Ok(listValue)),
        [getMethod]: getDocument,
        [applyMethod]: apply,
      });

      const result = await tryApplyViaPerSheetRoute({
        kind,
        sheetName,
        fragmentXml,
        expectedSourceHash: '0'.repeat(64),
        focus: NO_FOCUS,
        executor,
        signal: mockSignal,
      });

      expect(result.isOk()).toBe(true);
      if (result.isOk()) expect(result.value).toBe('source-drift');
      expect(getDocument).toHaveBeenCalledOnce();
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it.each(FIXTURES.filter(({ kind }) => kind !== 'worksheet'))(
    'allows a $kind apply when its target is unchanged even if an unrelated sheet changed',
    async ({ kind, sheetName, fragmentXml, listMethod, listValue, applyMethod, getMethod }) => {
      const apply = vi
        .fn()
        .mockResolvedValue(Ok({ command_id: 'cmd-apply', status: 'completed', submitted_at: '' }));
      const getWorkbookDocument = vi
        .fn()
        .mockResolvedValue(
          Ok({ xml: '<workbook><worksheet name="Unrelated changed"/></workbook>' }),
        );
      const executor = makeExecutorMock({
        [listMethod]: vi.fn().mockResolvedValue(Ok(listValue)),
        [getMethod]: vi.fn().mockResolvedValue(Ok({ xml: fragmentXml })),
        [applyMethod]: apply,
        getWorkbookDocument,
      });

      const result = await tryApplyViaPerSheetRoute({
        kind,
        sheetName,
        fragmentXml,
        expectedSourceHash:
          kind === 'dashboard'
            ? '8eb05f71faec6763ba147ca53b742f12613cc296459438470cc1f084c128cf68'
            : 'ee506c8c5138212a5b0af8c9ef394dd2efa8ecbf74a103a7609cf1c2716cc877',
        focus: NO_FOCUS,
        executor,
        signal: mockSignal,
      });

      expect(result.isOk()).toBe(true);
      if (result.isOk()) expect(result.value).toMatchObject({ status: 'applied' });
      expect(getWorkbookDocument).not.toHaveBeenCalled();
      expect(apply).toHaveBeenCalledOnce();
    },
  );

  it.each(FIXTURES)(
    'reports sheet-absent for an unresolved $kind name without posting',
    async ({ kind, fragmentXml, listMethod, applyMethod }) => {
      const apply = vi.fn();
      const executor = makeExecutorMock({
        // Empty list: the name resolves to nothing, so the route (which cannot create) is skipped.
        [listMethod]: vi.fn().mockResolvedValue(Ok({})),
        [applyMethod]: apply,
      });

      const result = await tryApplyViaPerSheetRoute({
        kind,
        sheetName: 'Nonexistent',
        fragmentXml,
        focus: NO_FOCUS,
        executor,
        signal: mockSignal,
      });

      expect(result.isOk()).toBe(true);
      if (result.isOk()) {
        expect(result.value).toBe('sheet-absent');
      }
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('surfaces a list error', async () => {
    const listError = {
      type: 'command-failed' as const,
      error: { code: 'boom', message: 'internal error', recoverable: false },
    };
    const executor = makeExecutorMock({
      listWorksheets: vi.fn().mockResolvedValue(Err(listError)),
      applyWorksheetDocument: vi.fn(),
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 1',
      fragmentXml: "<worksheet name='Sheet 1'><table /></worksheet>",
      focus: NO_FOCUS,
      executor,
      signal: mockSignal,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toEqual(listError);
    }
  });
});

describe('root name comparison for entity-like names', () => {
  it('refuses a fragment named literally `A &amp; B` for the live sheet `A & B`', async () => {
    const apply = vi.fn();
    const executor = makeExecutorMock({
      listWorksheets: vi
        .fn()
        .mockResolvedValue(Ok({ worksheets: [{ id: 'sheet-1', name: 'A & B' }] })),
      applyWorksheetDocument: apply,
    });

    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'sheet-1',
      fragmentXml: "<worksheet name='A &amp;amp; B'><simple-id uuid='sheet-1' /></worksheet>",
      focus: NO_FOCUS,
      executor,
      signal: new AbortController().signal,
    });

    expect(result.unwrap()).toEqual({
      type: 'name-differs',
      submittedName: 'A &amp; B',
      liveName: 'A & B',
    });
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('saved extension settings guard', () => {
  const signal = new AbortController().signal;
  function setup(liveXml: string): {
    apply: ReturnType<typeof vi.fn>;
    getDocument: ReturnType<typeof vi.fn>;
    executor: ReturnType<typeof makeExecutorMock>;
  } {
    const apply = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'c', status: 'completed', submitted_at: '' }));
    const getDocument = vi.fn().mockResolvedValue(Ok({ xml: liveXml }));
    const executor = makeExecutorMock({
      listWorksheets: vi
        .fn()
        .mockResolvedValue(Ok({ worksheets: [{ id: 'sheet-15', name: 'Sheet 15' }] })),
      getWorksheetDocument: getDocument,
      applyWorksheetDocument: apply,
    });
    return { apply, getDocument, executor };
  }

  beforeEach(() => {
    vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each([
    ['no sidecar or context', {}],
    ["apply-worksheet's config (validationContext worksheet)", { validationContext: 'worksheet' }],
    [
      "refine-worksheet's config (expectedSourceHash, no context)",
      { expectedSourceHash: sourceSha256(LIVE_WITH_SETTINGS_XML) },
    ],
  ] as const)('refuses a stale fragment: %s', (_name, extra) => {
    it('returns validation-failed and sends no POST', async () => {
      const { apply, executor } = setup(LIVE_WITH_SETTINGS_XML);
      const result = await tryApplyViaPerSheetRoute({
        kind: 'worksheet',
        sheetName: 'Sheet 15',
        fragmentXml: STALE_SCAFFOLD_XML,
        focus: NO_FOCUS,
        executor,
        signal,
        ...extra,
      });
      expect(result.isOk()).toBe(true);
      const outcome = result.isOk() ? result.value : undefined;
      expect(outcome).toMatchObject({
        type: 'validation-failed',
        issues: [{ ruleId: 'add-in-settings-dropped', severity: 'error' }],
      });
      const message = (outcome as { issues: Array<{ message: string }> }).issues[0].message;
      expect(message).toContain("'data-app-state', 'one-app-receipt'");
      expect(message).toContain("on 'Sheet 15'");
      expect(message).toContain('get-xml (kind=worksheet)');
      expect(message).toContain('rewrite the extension package and reload extensions instead');
      expect(message).not.toContain('Bronx');
      expect(apply).not.toHaveBeenCalled();
    });
  });

  describe('dashboard extension zone (validationContext dashboard)', () => {
    const zone = (settings: string): string =>
      `<dashboard name='Dash'><zones><zone id='4' type-v2='extension'><add-in add-in-id='com.example.ext' instance-id='D1'>${settings}</add-in></zone></zones></dashboard>`;
    const LIVE_DASHBOARD = zone(
      "<instance-settings><setting key='state' value='secret-1' /></instance-settings>",
    );

    function dashboardSetup(): ReturnType<typeof setup> {
      const apply = vi
        .fn()
        .mockResolvedValue(Ok({ command_id: 'c', status: 'completed', submitted_at: '' }));
      const getDocument = vi.fn().mockResolvedValue(Ok({ xml: LIVE_DASHBOARD }));
      const executor = makeExecutorMock({
        listDashboards: vi
          .fn()
          .mockResolvedValue(Ok({ dashboards: [{ id: 'dash-1', name: 'Dash' }] })),
        getDashboardDocument: getDocument,
        applyDashboardDocument: apply,
      });
      return { apply, getDocument, executor };
    }

    function run(
      fragmentXml: string,
      s: ReturnType<typeof setup>,
    ): ReturnType<typeof tryApplyViaPerSheetRoute> {
      return tryApplyViaPerSheetRoute({
        kind: 'dashboard',
        sheetName: 'Dash',
        fragmentXml,
        validationContext: 'dashboard',
        focus: NO_FOCUS,
        executor: s.executor,
        signal,
      });
    }

    it('passes the round trip with an edited value', async () => {
      const s = dashboardSetup();
      const result = await run(LIVE_DASHBOARD.replace('secret-1', 'secret-2'), s);
      expect(result.isOk() && typeof result.value === 'object' && result.value).toMatchObject({
        status: 'applied',
      });
      expect(s.apply).toHaveBeenCalledOnce();
    });

    it('refuses a stale zone with empty settings and sends no POST', async () => {
      const s = dashboardSetup();
      const result = await run(zone('<instance-settings />'), s);
      const outcome = result.isOk() ? result.value : undefined;
      expect(outcome).toMatchObject({
        type: 'validation-failed',
        issues: [{ ruleId: 'add-in-settings-dropped' }],
      });
      const message = (outcome as { issues: Array<{ message: string }> }).issues[0].message;
      expect(message).toContain('get-xml (kind=dashboard)');
      expect(message).not.toContain('secret-1');
      expect(s.apply).not.toHaveBeenCalled();
    });
  });

  it('applies the live document re-applied with an edited setting value', async () => {
    const { apply, executor } = setup(LIVE_WITH_SETTINGS_XML);
    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 15',
      fragmentXml: LIVE_WITH_SETTINGS_XML.replace('Bronx', 'Queens'),
      focus: NO_FOCUS,
      executor,
      signal,
    });
    expect(result.isOk() && typeof result.value === 'object' && result.value).toMatchObject({
      status: 'applied',
    });
    expect(apply).toHaveBeenCalledOnce();
  });

  it('reads the live document once for an add-in fragment with no sidecar or context', async () => {
    const { getDocument, executor } = setup(LIVE_WITH_SETTINGS_XML);
    await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 15',
      fragmentXml: LIVE_WITH_SETTINGS_XML,
      focus: NO_FOCUS,
      executor,
      signal,
    });
    expect(getDocument).toHaveBeenCalledOnce();
  });

  it('makes no live read for a fragment without an add-in', async () => {
    const { getDocument, executor } = setup(LIVE_WITH_SETTINGS_XML);
    await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 15',
      fragmentXml: "<worksheet name='Sheet 15'><table><rows /></table></worksheet>",
      focus: NO_FOCUS,
      executor,
      signal,
    });
    expect(getDocument).not.toHaveBeenCalled();
  });

  it('refuses an unparseable file over saved settings with no POST (no context)', async () => {
    const { apply, executor } = setup(LIVE_WITH_SETTINGS_XML);
    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 15',
      fragmentXml: STALE_SCAFFOLD_XML.replace('<style />', '<style><foo:bar /></style>'),
      focus: NO_FOCUS,
      executor,
      signal,
    });
    const outcome = result.isOk() ? result.value : undefined;
    expect(outcome).toMatchObject({
      type: 'validation-failed',
      issues: [{ ruleId: 'add-in-settings-dropped' }],
    });
    expect((outcome as { issues: Array<{ message: string }> }).issues[0].message).toContain(
      'the XML did not parse',
    );
    expect(apply).not.toHaveBeenCalled();
  });

  it('reports malformed XML as well-formed-xml validation-failed with no POST', async () => {
    const { apply, executor } = setup(LIVE_WITH_SETTINGS_XML);
    const result = await tryApplyViaPerSheetRoute({
      kind: 'worksheet',
      sheetName: 'Sheet 15',
      fragmentXml: LIVE_WITH_SETTINGS_XML.replace('</table>', ''),
      validationContext: 'worksheet',
      focus: NO_FOCUS,
      executor,
      signal,
    });
    expect(result.isOk()).toBe(true);
    expect(result.isOk() ? result.value : undefined).toMatchObject({
      type: 'validation-failed',
      issues: expect.arrayContaining([expect.objectContaining({ ruleId: 'well-formed-xml' })]),
    });
    expect(apply).not.toHaveBeenCalled();
  });
});
