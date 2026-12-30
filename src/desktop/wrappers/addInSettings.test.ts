import * as loggerModule from '../../logging/logger.js';
import { LIVE_WITH_SETTINGS_XML, STALE_SCAFFOLD_XML } from './addInSettings.fixtures.js';
import { addInSettingsDroppedIssue, droppedAddInSettings } from './addInSettings.js';

function addIn(attrs: string, settings: Array<[string, string]> | null): string {
  const inner =
    settings === null
      ? ''
      : settings.length === 0
        ? '<instance-settings />'
        : `<instance-settings>${settings
            .map(([key, value]) => `<setting key='${key}' value='${value}' />`)
            .join('')}</instance-settings>`;
  return `<add-in ${attrs}>${inner}</add-in>`;
}

function sheet(...addIns: string[]): string {
  return sheetNamed('S', ...addIns);
}

function sheetNamed(name: string, ...addIns: string[]): string {
  return `<worksheet name='${name}'><table><panes><pane>${addIns.join('')}</pane></panes></table></worksheet>`;
}

describe('droppedAddInSettings', () => {
  it('refuses the stale scaffold over the live sheet with saved settings', () => {
    expect(droppedAddInSettings(LIVE_WITH_SETTINGS_XML, STALE_SCAFFOLD_XML)).toEqual([
      {
        addInId: 'com.tableau.mcp.example-app.1a2b3c4d',
        instanceId: '0ED5406A49A096E9E4389BA86D572698',
        sheetName: 'Sheet 15',
        keys: ['data-app-state', 'one-app-receipt'],
      },
    ]);
  });

  it('passes the live document re-applied unchanged', () => {
    expect(droppedAddInSettings(LIVE_WITH_SETTINGS_XML, LIVE_WITH_SETTINGS_XML)).toEqual([]);
  });

  it('passes when values change but keys stay', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'old']]));
    const edited = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'new']]));
    expect(droppedAddInSettings(live, edited)).toEqual([]);
  });

  it('refuses when one of several keys is missing', () => {
    const live = sheet(
      addIn("add-in-id='a' instance-id='i1'", [
        ['k1', '1'],
        ['k2', '2'],
      ]),
    );
    const edited = sheet(addIn("add-in-id='a' instance-id='i1'", [['k1', '1']]));
    expect(droppedAddInSettings(live, edited).map((d) => d.keys)).toEqual([['k2']]);
  });

  it('passes when the add-in is gone from the fragment', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]));
    expect(droppedAddInSettings(live, sheet())).toEqual([]);
  });

  it('passes on a different instance-id', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]));
    const replaced = sheet(addIn("add-in-id='a' instance-id='i2'", []));
    expect(droppedAddInSettings(live, replaced)).toEqual([]);
  });

  it('passes when live has no settings or an empty instance-settings', () => {
    const fragment = sheet(addIn("add-in-id='a' instance-id='i1'", []));
    expect(
      droppedAddInSettings(sheet(addIn("add-in-id='a' instance-id='i1'", [])), fragment),
    ).toEqual([]);
    expect(
      droppedAddInSettings(sheet(addIn("add-in-id='a' instance-id='i1'", null)), fragment),
    ).toEqual([]);
  });

  it('matches two instances of one add-in-id by instance-id', () => {
    const live = sheet(
      addIn("add-in-id='a' instance-id='i1'", [['k1', 'v']]),
      addIn("add-in-id='a' instance-id='i2'", [['k2', 'v']]),
    );
    const fragment = sheet(
      addIn("add-in-id='a' instance-id='i1'", [['k2', 'v']]),
      addIn("add-in-id='a' instance-id='i2'", [['k2', 'v']]),
    );
    expect(droppedAddInSettings(live, fragment)).toEqual([
      { addInId: 'a', instanceId: 'i1', sheetName: 'S', keys: ['k1'] },
    ]);
  });

  it('falls back to add-in-id when the fragment has no instance-id and it is unique live', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]));
    const fragment = sheet(addIn("add-in-id='a'", []));
    expect(droppedAddInSettings(live, fragment)).toHaveLength(1);
  });

  it('does not match on add-in-id alone when two live add-ins share it', () => {
    const live = sheet(
      addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]),
      addIn("add-in-id='a' instance-id='i2'", [['k', 'v']]),
    );
    const fragment = sheet(addIn("add-in-id='a'", []));
    expect(droppedAddInSettings(live, fragment)).toEqual([]);
  });

  it('compares keys after XML unescaping', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['a&amp;b&quot;c', 'v']]));
    const same = sheet(addIn("add-in-id='a' instance-id='i1'", [['a&amp;b&quot;c', 'w']]));
    const gone = sheet(addIn("add-in-id='a' instance-id='i1'", [['a&amp;b', 'w']]));
    expect(droppedAddInSettings(live, same)).toEqual([]);
    expect(droppedAddInSettings(live, gone)[0].keys).toEqual(['a&b"c']);
  });

  it('never returns setting values', () => {
    const result = JSON.stringify(droppedAddInSettings(LIVE_WITH_SETTINGS_XML, STALE_SCAFFOLD_XML));
    expect(result).not.toContain('Bronx');
    expect(result).not.toContain('revision');
  });

  it('returns no drops (and does not throw) when the live side is malformed', () => {
    const broken = LIVE_WITH_SETTINGS_XML.replace('</table>', '');
    expect(droppedAddInSettings(broken, STALE_SCAFFOLD_XML)).toEqual([]);
  });

  it('refuses an unparseable incoming file when live has saved settings', () => {
    const broken = STALE_SCAFFOLD_XML.replace('<style />', '<style><foo:bar /></style>');
    const dropped = droppedAddInSettings(LIVE_WITH_SETTINGS_XML, broken);
    expect(dropped).toHaveLength(1);
    expect(dropped[0].unreadable).toBe(true);
    expect(addInSettingsDroppedIssue(dropped, { kind: 'worksheet', sheetName: 'S' })).toMatchObject(
      {
        ruleId: 'add-in-settings-dropped',
        message:
          "Could not read this file's extensions to check their saved settings: the XML did not parse. Fix the XML and retry. No changes were sent to Tableau.",
      },
    );
  });

  it('passes an unparseable incoming file when live has no saved settings', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", []));
    expect(droppedAddInSettings(live, '<worksheet name="S"><foo:bar /></worksheet>')).toEqual([]);
    expect(droppedAddInSettings(sheet(), '<worksheet name="S"><foo:bar /></worksheet>')).toEqual(
      [],
    );
  });

  it('passes two same-instance copies left unchanged, in either order', () => {
    const full = addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]);
    const empty = addIn("add-in-id='a' instance-id='i1'", []);
    expect(droppedAddInSettings(sheet(full, empty), sheet(full, empty))).toEqual([]);
    expect(droppedAddInSettings(sheet(empty, full), sheet(empty, full))).toEqual([]);
    expect(droppedAddInSettings(sheet(full, empty), sheet(empty, full))).toEqual([]);
  });

  it('refuses once, naming each key once, when both same-instance copies are emptied', () => {
    const full = addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]);
    const empty = addIn("add-in-id='a' instance-id='i1'", []);
    expect(droppedAddInSettings(sheet(full, full), sheet(empty, empty))).toEqual([
      { addInId: 'a', instanceId: 'i1', sheetName: 'S', keys: ['k'] },
    ]);
  });

  it('refuses when the instance-id match lacks a key that a no-id copy of the add-in has', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]));
    const fragment = sheet(
      addIn("add-in-id='a' instance-id='i1'", []),
      addIn("add-in-id='a'", [['k', 'v']]),
    );
    expect(droppedAddInSettings(live, fragment).map((d) => d.keys)).toEqual([['k']]);
  });

  it('matches within the same sheet first when two sheets share an instance-id', () => {
    const full = addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]);
    const empty = addIn("add-in-id='a' instance-id='i1'", []);
    const live = `<workbook>${sheetNamed('A', full)}${sheetNamed('B', full)}</workbook>`;
    const bEmptied = `<workbook>${sheetNamed('A', full)}${sheetNamed('B', empty)}</workbook>`;
    expect(droppedAddInSettings(live, bEmptied).map((d) => d.sheetName)).toEqual(['B']);
    expect(droppedAddInSettings(live, live)).toEqual([]);
  });

  it('falls back to the same instance-id in another sheet when the sheet was renamed', () => {
    const full = addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]);
    const empty = addIn("add-in-id='a' instance-id='i1'", []);
    expect(droppedAddInSettings(sheetNamed('A', full), sheetNamed('Renamed', full))).toEqual([]);
    expect(droppedAddInSettings(sheetNamed('A', full), sheetNamed('Renamed', empty))).toHaveLength(
      1,
    );
  });

  it('does not use another sheet that keeps its own copy of a shared instance-id', () => {
    const live = `<workbook>${sheetNamed('A', addIn("add-in-id='x' instance-id='i1'", [['k', 'v']]))}${sheetNamed('B', addIn("add-in-id='x' instance-id='i1'", []))}</workbook>`;
    const file = `<workbook>${sheetNamed('A', '')}${sheetNamed('B', addIn("add-in-id='x' instance-id='i1'", []))}</workbook>`;
    expect(droppedAddInSettings(live, file)).toEqual([]);
  });

  it.each([
    ['NFD spelling', 'Cafe\u0301'],
    ['edge spaces', ' Caf\u00e9 '],
  ])('claims a sheet by its normalized name (%s)', (_n, spelled) => {
    const live = `<workbook>${sheetNamed('A', addIn("add-in-id='x' instance-id='i1'", [['k', 'v']]))}${sheetNamed('Caf\u00e9', addIn("add-in-id='x' instance-id='i1'", []))}</workbook>`;
    const file = `<workbook>${sheetNamed('A', '')}${sheetNamed(spelled, addIn("add-in-id='x' instance-id='i1'", []))}</workbook>`;
    expect(droppedAddInSettings(live, file)).toEqual([]);
  });

  it('counts the no-id fallback over distinct instance-ids, not sheet-scoped groups', () => {
    const full = addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]);
    const live = `<workbook>${sheetNamed('A', full)}${sheetNamed('B', full)}</workbook>`;
    const fragment = `<workbook>${sheetNamed('A', addIn("add-in-id='a'", []))}${sheetNamed('B', addIn("add-in-id='a'", []))}</workbook>`;
    expect(droppedAddInSettings(live, fragment).map((d) => d.sheetName)).toEqual(['A', 'B']);
  });

  it('prefers a true instance-id match over a no-id copy placed before it', () => {
    const live = sheet(addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]));
    const fragment = sheet(
      addIn("add-in-id='a'", []),
      addIn("add-in-id='a' instance-id='i1'", [['k', 'v']]),
    );
    expect(droppedAddInSettings(live, fragment)).toEqual([]);
  });

  it('names the nearest worksheet or dashboard of a live add-in', () => {
    const live =
      "<workbook><dashboards><dashboard name='Dash'><zones><zone><add-in add-in-id='a' instance-id='i1'><instance-settings><setting key='k' value='v' /></instance-settings></add-in></zone></zones></dashboard></dashboards></workbook>";
    expect(
      droppedAddInSettings(live, sheetNamed('Dash', addIn("add-in-id='a' instance-id='i1'", []))),
    ).toEqual([{ addInId: 'a', instanceId: 'i1', sheetName: 'Dash', keys: ['k'] }]);
  });

  it('logs one debug line with no XML content when the live document is unreadable', () => {
    const logSpy = vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
    const broken = LIVE_WITH_SETTINGS_XML.replace('</table>', '');
    expect(droppedAddInSettings(broken, STALE_SCAFFOLD_XML)).toEqual([]);
    expect(logSpy).toHaveBeenCalledOnce();
    const entry = logSpy.mock.calls[0][0];
    expect(entry.level).toBe('debug');
    expect(JSON.stringify(entry)).not.toContain('Bronx');
    expect(JSON.stringify(entry)).not.toContain('add-in-id');
    logSpy.mockRestore();
  });
});

describe('addInSettingsDroppedIssue', () => {
  const dropped = [{ addInId: 'a', instanceId: 'i1', sheetName: 'Sheet 15', keys: ['k1', 'k2'] }];

  it('gives a runnable per-sheet hint and states the no-removal rule', () => {
    const issue = addInSettingsDroppedIssue(dropped, { kind: 'dashboard', sheetName: 'Dash' });
    expect(issue.ruleId).toBe('add-in-settings-dropped');
    expect(issue.message).toContain("on 'Dash'");
    expect(issue.message).toContain('get-xml (kind=dashboard)');
    expect(issue.message).toContain(
      "may change a saved setting's value but may not remove its key",
    );
    expect(issue.message).toContain('rewrite the extension package and reload extensions instead');
  });

  it('uses a whole-workbook hint and names the sheet from the live document', () => {
    const issue = addInSettingsDroppedIssue(dropped, { kind: 'workbook', source: 'cached-file' });
    expect(issue.message).toContain("on 'Sheet 15'");
    expect(issue.message).toContain('get-xml (no kind)');
  });

  it('points a tool-built whole-workbook apply at a new sheet, not at a file to edit', () => {
    const issue = addInSettingsDroppedIssue(dropped, { kind: 'workbook', source: 'tool' });
    expect(issue.message).toContain("on 'Sheet 15'");
    expect(issue.message).toContain('Build on a new sheet instead, or ask the user.');
    expect(issue.message).not.toContain('get-xml');
    expect(issue.message).toContain('No changes were sent to Tableau.');
  });

  it('lists a key once when two entries drop it, with the total as occurrenceCount', () => {
    const two = [
      { addInId: 'a', instanceId: 'i1', sheetName: 'A', keys: ['colors'] },
      { addInId: 'a', instanceId: 'i1', sheetName: 'B', keys: ['colors', 'size'] },
    ];
    const issue = addInSettingsDroppedIssue(two, { kind: 'workbook', source: 'cached-file' });
    expect(issue.occurrenceCount).toBe(3);
    expect(issue.message).toContain('erase 2 saved setting(s)');
    expect(issue.message).toContain("'colors', 'size'.");
    expect(issue.message).toContain("'A', 'B'");
  });

  it('cuts a listed key at 80 characters', () => {
    const long = 'k'.repeat(200);
    const issue = addInSettingsDroppedIssue(
      [{ addInId: 'a', instanceId: 'i1', sheetName: 'S', keys: [long] }],
      { kind: 'worksheet', sheetName: 'S' },
    );
    expect(issue.message).toContain(`'${'k'.repeat(80)}…'`);
    expect(issue.message).not.toContain('k'.repeat(81));
  });

  it('cuts a key by code point, never leaving half of a surrogate pair', () => {
    const key = `${'a'.repeat(79)}😀more text`;
    const issue = addInSettingsDroppedIssue(
      [{ addInId: 'a', instanceId: 'i1', sheetName: 'S', keys: [key] }],
      { kind: 'worksheet', sheetName: 'S' },
    );
    expect(issue.message).toContain(`'${'a'.repeat(79)}😀…'`);
    expect(issue.message).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });

  it('caps the listed sheets and extension ids at 10 each', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      addInId: `ext${i}`,
      instanceId: `i${i}`,
      sheetName: `Sheet${i}`,
      keys: ['k'],
    }));
    const { message } = addInSettingsDroppedIssue(many, {
      kind: 'workbook',
      source: 'cached-file',
    });
    expect(message).toContain("'Sheet9' and 2 more");
    expect(message).not.toContain('Sheet10');
    expect(message).toContain('ext9 and 2 more');
    expect(message).not.toContain('ext10');
  });

  it('names no tool that a profile may lack for loading extension code', () => {
    const issue = addInSettingsDroppedIssue(dropped, { kind: 'worksheet', sheetName: 'S' });
    expect(issue.message).not.toContain('reload-extensions');
  });
});
