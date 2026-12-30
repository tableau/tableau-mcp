import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Err, Ok } from 'ts-results-es';

import * as loggerModule from '../../logging/logger.js';
import invariant from '../../utils/invariant.js';
import { makeExecutorMock } from '../externalApi/executor.mock.js';
import { ExternalApiToolExecutor } from '../externalApi/executorTypes.js';
import * as validationRegistry from '../validation/registry.js';
import { sourceSha256 } from './cacheFingerprint.js';
import { describeLoadWorkbookXmlError, loadWorkbookXml } from './loadWorkbookXml.js';

const REAL_FIXTURE = join(
  process.cwd(),
  'src/tools/desktop/authoring/datasource/__fixtures__/real-superstore-document.twb.xml',
);

// Focus is a required argument at every write seam. Suites that are not about
// navigation pass the disposition that dispatches nothing.
const NO_FOCUS = { navigate: 'none', reason: 'intermediate-leg' } as const;
vi.mock('../validation/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../validation/registry.js')>();
  return { ...actual, runValidation: vi.fn() };
});

describe('loadWorkbookXml (External Client API transport)', () => {
  const mockSignal = new AbortController().signal;
  const validXml =
    '<?xml version="1.0"?><workbook>' +
    '<worksheets><worksheet name="Sheet 1"><table /></worksheet></worksheets>' +
    '</workbook>';
  const validXmlWithWindows =
    '<?xml version="1.0"?><workbook>' +
    '<worksheets><worksheet name="Sheet 1"><table /></worksheet><worksheet name="Sheet 2"><table /></worksheet></worksheets>' +
    '<windows><window class="worksheet" name="Sheet 1" active="true" maximized="true"/>' +
    '<window class="worksheet" name="Sheet 2"/></windows></workbook>';

  // Executor that records workbook document applies so the External Client API path is assertable.
  function dispatchingExecutor(): {
    executor: ExternalApiToolExecutor;
    appliedXml: string[];
  } {
    const appliedXml: string[] = [];
    let liveXml = validXml;
    const applyWorkbookDocument = vi.fn(async (xml: string) => {
      appliedXml.push(xml);
      liveXml = xml;
      return Ok({ command_id: 'cmd', status: 'completed' as const, submitted_at: '' });
    });
    const getWorkbookDocument = vi.fn(async () =>
      Ok({ xml: liveXml, applicationVersion: undefined, xsdPayloadVersion: undefined }),
    );
    return {
      executor: makeExecutorMock({
        applyWorkbookDocument,
        getWorkbookDocument,
      }),
      appliedXml,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({ valid: true, issues: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies via a single whole-document POST without live-workbook pruning', async () => {
    const { executor, appliedXml } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);

    expect(appliedXml).toEqual([validXml]);
    expect(executor.applyWorkbookDocument).toHaveBeenCalledWith(validXml, mockSignal, undefined);
  });

  it('drops auto-generated device-layout zones for sheets removed from the main layout', async () => {
    const { executor, appliedXml } = dispatchingExecutor();
    const dashboard = (phoneZones: string): string =>
      '<dashboards><dashboard name="D"><zones><zone id="1" name="Sheet 1"/></zones>' +
      `<devicelayouts><devicelayout auto-generated="true" name="Phone"><zones>${phoneZones}</zones></devicelayout></devicelayouts>` +
      '</dashboard></dashboards>';
    const withPhone = (phoneZones: string): string =>
      validXml.replace('</worksheets>', `</worksheets>${dashboard(phoneZones)}`);

    const result = await loadWorkbookXml({
      xml: withPhone('<zone id="2" name="Sheet 1"/><zone id="3" name="Sheet 2"/>'),
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(appliedXml).toHaveLength(1);
    expect(appliedXml[0]).toContain(dashboard('<zone id="2" name="Sheet 1"/>'));
  });

  it('forwards transactional apply options to the whole-document POST', async () => {
    const { executor } = dispatchingExecutor();
    const onDispatch = vi.fn();
    const applyOptions = { expectedInstanceId: 'inst-expected', onDispatch };

    const result = await loadWorkbookXml({
      xml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
      applyOptions,
    });

    expect(result.isOk()).toBe(true);
    expect(executor.applyWorkbookDocument).toHaveBeenCalledWith(validXml, mockSignal, applyOptions);
  });

  it('retains native document warnings and aggregate diagnostics from a completed workbook apply', async () => {
    const diagnostics = {
      worksheets: [
        { worksheetId: 'sheet-1', status: 'complete' as const, invalidFields: [] },
        {
          worksheetId: 'sheet-2',
          status: 'partial' as const,
          invalidFields: [],
          message: 'Some fields could not be checked.',
        },
      ],
    };
    const documentWarnings = [
      { code: 'document-warning', message: 'Dropped unsupported formatting.' },
    ];
    const executor = makeExecutorMock({
      applyWorkbookDocument: vi.fn().mockResolvedValue(
        Ok({
          command_id: 'apply-1',
          status: 'completed',
          submitted_at: '',
          documentWarnings,
          warnings: documentWarnings,
          diagnostics,
        }),
      ),
    });

    const result = await loadWorkbookXml({
      xml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(result.unwrap()).toMatchObject({
      validationWarnings: [],
      documentWarnings,
      diagnostics,
    });
  });

  it('keeps malformed optional diagnostics separate from document warnings', async () => {
    const executor = makeExecutorMock({
      applyWorkbookDocument: vi.fn().mockResolvedValue(
        Ok({
          command_id: 'apply-malformed-diagnostics',
          status: 'completed',
          submitted_at: '',
          diagnosticsInvalid: true,
        }),
      ),
    });

    const result = await loadWorkbookXml({
      xml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(result.unwrap()).toMatchObject({
      validationWarnings: [],
      documentWarnings: [],
      diagnosticsInvalid: true,
    });
    expect(executor.applyWorkbookDocument).toHaveBeenCalledOnce();
  });

  it('accepts a guarded apply when the live workbook still matches the expected workbook', async () => {
    const { executor, appliedXml } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: validXmlWithWindows,
      expectedWorkbookXml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(executor.getWorkbookDocument).toHaveBeenCalledOnce();
    expect(appliedXml).toEqual([validXmlWithWindows]);
  });

  it('refuses a guarded apply before dispatch when the live workbook has drifted', async () => {
    const applyWorkbookDocument = vi.fn();
    const getWorkbookDocument = vi.fn().mockResolvedValue(
      Ok({
        xml: validXmlWithWindows,
        applicationVersion: undefined,
        xsdPayloadVersion: undefined,
      }),
    );
    const executor = makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument });

    const result = await loadWorkbookXml({
      xml: validXmlWithWindows,
      expectedWorkbookXml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'load-workbook-xml-error');
      expect(result.error.error).toEqual({ type: 'workbook-drift' });
    }
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('refuses a source-hash guarded apply before dispatch when the live workbook has drifted', async () => {
    const applyWorkbookDocument = vi.fn();
    const getWorkbookDocument = vi.fn().mockResolvedValue(
      Ok({
        xml: validXmlWithWindows,
        applicationVersion: undefined,
        xsdPayloadVersion: undefined,
      }),
    );
    const executor = makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument });

    const result = await loadWorkbookXml({
      xml: validXmlWithWindows,
      expectedSourceHash: '912f06601b9eb97f14293fdbcdc6f3d26c5b6c74735610d61fec30a578f9967c',
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'load-workbook-xml-error');
      expect(result.error.error.type).toBe('workbook-drift');
    }
    expect(getWorkbookDocument).toHaveBeenCalledOnce();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('returns the guarded read failure and does not dispatch', async () => {
    const readError = { type: 'command-timed-out' as const, error: 'Read timed out' };
    const applyWorkbookDocument = vi.fn();
    const getWorkbookDocument = vi.fn().mockResolvedValue(Err(readError));
    const executor = makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument });

    const result = await loadWorkbookXml({
      xml: validXmlWithWindows,
      expectedWorkbookXml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'execute-command-error');
      expect(result.error.error).toEqual(readError);
    }
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('serializes guarded applies and rejects the stale second candidate', async () => {
    const candidateB = validXmlWithWindows;
    const candidateC = validXmlWithWindows.replace('Sheet 2', 'Sheet 3');
    let liveXml = validXml;
    const applyWorkbookDocument = vi.fn(async (xml: string) => {
      liveXml = xml;
      return Ok({ command_id: 'cmd', status: 'completed' as const, submitted_at: '' });
    });
    const getWorkbookDocument = vi.fn(async () =>
      Ok({ xml: liveXml, applicationVersion: undefined, xsdPayloadVersion: undefined }),
    );
    const executor = makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument });

    const [first, second] = await Promise.all([
      loadWorkbookXml({
        xml: candidateB,
        expectedWorkbookXml: validXml,
        executor,
        signal: mockSignal,
        focus: NO_FOCUS,
      }),
      loadWorkbookXml({
        xml: candidateC,
        expectedWorkbookXml: validXml,
        executor,
        signal: mockSignal,
        focus: NO_FOCUS,
      }),
    ]);

    expect(first.isOk()).toBe(true);
    expect(second.isErr()).toBe(true);
    if (second.isErr()) {
      invariant(second.error.type === 'load-workbook-xml-error');
      expect(second.error.error).toEqual({ type: 'workbook-drift' });
    }
    expect(getWorkbookDocument).toHaveBeenCalledTimes(2);
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
    expect(applyWorkbookDocument).toHaveBeenCalledWith(candidateB, mockSignal, undefined);
  });

  it('does not attempt pruning when the whole-document POST fails', async () => {
    const error = { type: 'command-timed-out' as const, error: 'Timeout' };
    const appliedXml: string[] = [];
    const applyWorkbookDocument = vi.fn(async (xml: string) => {
      appliedXml.push(xml);
      return Err(error);
    });
    const mockExecutor = makeExecutorMock({ applyWorkbookDocument });

    const result = await loadWorkbookXml({
      xml: validXml,
      executor: mockExecutor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'execute-command-error');
      expect(result.error.error).toEqual(error);
    }
    expect(appliedXml).toEqual([validXml]);
  });

  it('should return error when XML is invalid', async () => {
    const result = await loadWorkbookXml({
      xml: 'not xml',
      executor: makeExecutorMock(),
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'load-workbook-xml-error');
      expect(result.error.error.type).toBe('invalid-xml');
    }
  });

  it('should return error when XML is empty', async () => {
    const result = await loadWorkbookXml({
      xml: '',
      executor: makeExecutorMock(),
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.type).toBe('load-workbook-xml-error');
    }
  });

  it('should return error when validation fails', async () => {
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({
      valid: false,
      issues: [{ ruleId: 'test-rule', severity: 'error', message: 'Invalid structure' }],
    });

    const result = await loadWorkbookXml({
      xml: validXml,
      executor: makeExecutorMock(),
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'load-workbook-xml-error');
      expect(result.error.error.type).toBe('validation-failed');
    }
  });

  it('cached live-relative apply accepts an unchanged preexisting blocker with one live GET', async () => {
    const existing = { ruleId: 'existing', severity: 'error' as const, message: 'already broken' };
    vi.spyOn(validationRegistry, 'runValidation')
      .mockReturnValueOnce({ valid: false, issues: [existing] })
      .mockReturnValueOnce({ valid: false, issues: [existing] });
    const applyWorkbookDocument = vi
      .fn()
      .mockResolvedValue(Ok({ command_id: 'cmd', status: 'completed', submitted_at: '' }));
    const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: validXml }));
    const executor = makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument });

    const result = await loadWorkbookXml({
      xml: validXml,
      expectedSourceHash: '912f06601b9eb97f14293fdbcdc6f3d26c5b6c74735610d61fec30a578f9967c',
      cachedLiveRelative: true,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) expect(result.value.validationWarnings).toEqual([]);
    expect(getWorkbookDocument).toHaveBeenCalledOnce();
    expect(applyWorkbookDocument).toHaveBeenCalledOnce();
  });

  it.each([
    ['new', [], [{ ruleId: 'new', severity: 'error' as const, message: 'new blocker' }]],
    [
      'worsened',
      [{ ruleId: 'same', severity: 'error' as const, message: 'same', occurrenceCount: 1 }],
      [{ ruleId: 'same', severity: 'error' as const, message: 'same', occurrenceCount: 2 }],
    ],
  ])(
    'cached live-relative apply blocks a %s finding before POST',
    async (_label, liveIssues, candidateIssues) => {
      vi.spyOn(validationRegistry, 'runValidation')
        .mockReturnValueOnce({ valid: false, issues: candidateIssues })
        .mockReturnValueOnce({ valid: liveIssues.length === 0, issues: liveIssues });
      const applyWorkbookDocument = vi.fn();
      const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: validXml }));

      const result = await loadWorkbookXml({
        xml: validXml,
        cachedLiveRelative: true,
        executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
        signal: mockSignal,
        focus: NO_FOCUS,
      });

      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        invariant(result.error.type === 'load-workbook-xml-error');
        expect(result.error.error).toEqual({ type: 'validation-failed', issues: candidateIssues });
      }
      expect(getWorkbookDocument).toHaveBeenCalledOnce();
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    },
  );

  it('cached live-relative apply checks stale hash before validation and never POSTs', async () => {
    const validation = vi.spyOn(validationRegistry, 'runValidation');
    const applyWorkbookDocument = vi.fn();
    const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: validXml }));

    const result = await loadWorkbookXml({
      xml: validXml,
      expectedSourceHash: '0'.repeat(64),
      cachedLiveRelative: true,
      executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    expect(getWorkbookDocument).toHaveBeenCalledOnce();
    expect(validation).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  describe('add-in saved settings guard (apply-workbook config)', () => {
    const sheet = (name: string, instanceId: string, settings: string): string =>
      `<worksheet name='${name}'><table><panes><pane><add-in add-in-id='com.example.sankey' instance-id='${instanceId}'>${settings}</add-in></pane></panes></table></worksheet>`;
    const workbook = (...sheets: string[]): string =>
      `<?xml version='1.0'?><workbook><worksheets>${sheets.join('')}</worksheets></workbook>`;
    const SAVED =
      "<instance-settings><setting key='colors' value='private-blue' /></instance-settings>";
    const EMPTY = '<instance-settings />';

    async function run(
      xml: string,
      liveXml: string,
      cachedLiveRelative = true,
    ): Promise<{
      result: Awaited<ReturnType<typeof loadWorkbookXml>>;
      applyWorkbookDocument: ReturnType<typeof vi.fn>;
    }> {
      const applyWorkbookDocument = vi
        .fn()
        .mockResolvedValue(Ok({ command_id: 'cmd', status: 'completed', submitted_at: '' }));
      const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: liveXml }));
      const result = await loadWorkbookXml({
        xml,
        cachedLiveRelative,
        executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
        signal: mockSignal,
        focus: NO_FOCUS,
      });
      return { result, applyWorkbookDocument };
    }

    it('refuses a stale sheet that would erase saved settings and never POSTs', async () => {
      const { result, applyWorkbookDocument } = await run(
        workbook(sheet('Data App', 'I1', EMPTY)),
        workbook(sheet('Data App', 'I1', SAVED)),
      );
      expect(result.isErr()).toBe(true);
      if (!result.isErr()) return;
      invariant(result.error.type === 'load-workbook-xml-error');
      invariant(result.error.error.type === 'validation-failed');
      expect(result.error.error.issues).toHaveLength(1);
      const [issue] = result.error.error.issues;
      expect(issue.ruleId).toBe('add-in-settings-dropped');
      expect(issue.message).toContain("'colors'");
      expect(issue.message).toContain("on 'Data App'");
      expect(issue.message).toContain('get-xml (no kind)');
      expect(issue.message).not.toContain('private-blue');
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it.each([
      ['configured first', [SAVED, EMPTY]],
      ['unconfigured first', [EMPTY, SAVED]],
    ])(
      'passes an unchanged workbook where two sheets share one instance-id (%s)',
      async (_n, [a, b]) => {
        const xml = workbook(sheet('One', 'I1', a), sheet('Two', 'I1', b));
        const { result, applyWorkbookDocument } = await run(xml, xml);
        expect(result.isOk()).toBe(true);
        expect(applyWorkbookDocument).toHaveBeenCalledOnce();
      },
    );

    describe('tool-built applies that read live for a drift check', () => {
      type Args = Omit<Parameters<typeof loadWorkbookXml>[0], 'xml' | 'executor' | 'signal'>;
      // Each row is the argument shape that caller passes to loadWorkbookXml.
      const CALLERS: Array<[string, (live: string, onDispatch: () => void) => Args]> = [
        [
          'bind-template',
          (live) => ({
            baselineXml: live,
            expectedWorkbookXml: live,
            skipValidation: true,
            focus: { navigate: 'artifact', sheetName: 'Data App' },
            applyOptions: { expectedInstanceId: 'inst-1' },
          }),
        ],
        [
          'compose-dashboard',
          (live) => ({
            baselineXml: live,
            expectedWorkbookXml: live,
            focus: { navigate: 'artifact', sheetName: 'D' },
          }),
        ],
        [
          'run-dashboard-batch',
          (live, onDispatch) => ({
            baselineXml: live,
            expectedWorkbookXml: live,
            focus: NO_FOCUS,
            applyOptions: { expectedInstanceId: 'inst-1', onDispatch },
          }),
        ],
        [
          'applyAndVerify (author-* tools)',
          (live) => ({
            baselineXml: live,
            expectedWorkbookXml: live,
            focus: { navigate: 'restore' },
          }),
        ],
        [
          'source hash only',
          (live) => ({ expectedSourceHash: sourceSha256(live), focus: NO_FOCUS }),
        ],
      ];

      async function runAs(
        caller: (live: string, onDispatch: () => void) => Args,
        xml: string,
        live: string,
      ): Promise<{
        result: Awaited<ReturnType<typeof loadWorkbookXml>>;
        applyWorkbookDocument: ReturnType<typeof vi.fn>;
        onDispatch: ReturnType<typeof vi.fn>;
      }> {
        const onDispatch = vi.fn();
        const applyWorkbookDocument = vi.fn(
          async (_xml: string, _signal: AbortSignal, options?: { onDispatch?: () => void }) => {
            options?.onDispatch?.();
            return Ok({ command_id: 'cmd', status: 'completed' as const, submitted_at: '' });
          },
        );
        const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: live }));
        const result = await loadWorkbookXml({
          ...caller(live, onDispatch),
          xml,
          executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
          signal: mockSignal,
        });
        return { result, applyWorkbookDocument, onDispatch };
      }

      const LIVE = workbook(sheet('Data App', 'I1', SAVED));
      const NO_EXTENSION = "<worksheet name='Data App'><table /></worksheet>";
      const NEW_VALUE =
        "<instance-settings><setting key='colors' value='red' /></instance-settings>";
      const zoned = (first: string, second: string): string =>
        workbook("<worksheet name='S'><table /></worksheet>").replace(
          '</workbook>',
          `<dashboards><dashboard name='D'><zones><zone id='3' type-v2='layout-basic'>${first}</zone>` +
            `<zone id='5' type-v2='layout-basic'>${second}</zone></zones></dashboard></dashboards></workbook>`,
        );
      const EXTENSION_ZONE = `<zone id='4' type-v2='extension'><add-in add-in-id='com.example.sankey' instance-id='I1'>${SAVED}</add-in></zone>`;

      it.each(CALLERS)(
        '%s: refuses an apply that empties a configured extension and sends nothing',
        async (_caller, caller) => {
          const { result, applyWorkbookDocument, onDispatch } = await runAs(
            caller,
            workbook(sheet('Data App', 'I1', EMPTY)),
            LIVE,
          );
          invariant(result.isErr());
          invariant(result.error.type === 'load-workbook-xml-error');
          invariant(result.error.error.type === 'validation-failed');
          const [issue] = result.error.error.issues;
          expect(issue.ruleId).toBe('add-in-settings-dropped');
          expect(issue.message).toContain("on 'Data App'");
          expect(issue.message).toContain('Build on a new sheet instead');
          expect(issue.message).not.toContain('get-xml');
          expect(issue.message).not.toContain('private-blue');
          expect(applyWorkbookDocument).not.toHaveBeenCalled();
          expect(onDispatch).not.toHaveBeenCalled();
        },
      );

      const ACCEPTS: Array<[string, string, string]> = [
        ['renames the sheet', workbook(sheet('Renamed App', 'I1', SAVED)), LIVE],
        ['changes only a value', workbook(sheet('Data App', 'I1', NEW_VALUE)), LIVE],
        ['removes the whole extension', workbook(NO_EXTENSION), LIVE],
        [
          'adds a sheet next to the configured one',
          workbook(sheet('Data App', 'I1', SAVED), "<worksheet name='New'><table /></worksheet>"),
          LIVE,
        ],
        [
          'moves the extension between dashboard zones',
          zoned('', EXTENSION_ZONE),
          zoned(EXTENSION_ZONE, ''),
        ],
      ];

      describe.each(CALLERS)('%s', (_caller, caller) => {
        it.each(ACCEPTS)('applies when the change %s', async (_n, xml, live) => {
          const { result, applyWorkbookDocument } = await runAs(caller, xml, live);
          expect(result.isOk()).toBe(true);
          expect(applyWorkbookDocument).toHaveBeenCalledOnce();
        });
      });
    });

    async function refusal(
      xml: string,
      liveXml: string,
    ): Promise<{ message: string; applyWorkbookDocument: ReturnType<typeof vi.fn> }> {
      const { result, applyWorkbookDocument } = await run(xml, liveXml);
      expect(result.isErr()).toBe(true);
      invariant(result.isErr());
      invariant(result.error.type === 'load-workbook-xml-error');
      invariant(result.error.error.type === 'validation-failed');
      expect(result.error.error.issues).toHaveLength(1);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
      return { message: result.error.error.issues[0].message, applyWorkbookDocument };
    }

    const BOTH = "<instance-settings><setting key='colors' value='x' /></instance-settings>";

    it('WB11: two sheets share one instance-id, both configured, B rebuilt empty: names B', async () => {
      const live = workbook(sheet('A', 'I1', BOTH), sheet('B', 'I1', BOTH));
      const { message } = await refusal(
        workbook(sheet('A', 'I1', BOTH), sheet('B', 'I1', EMPTY)),
        live,
      );
      expect(message).toContain("on 'B'");
      expect(message).not.toContain("'A'");
    });

    it('WB11b: A rebuilt empty: names A', async () => {
      const live = workbook(sheet('A', 'I1', BOTH), sheet('B', 'I1', BOTH));
      const { message } = await refusal(
        workbook(sheet('A', 'I1', EMPTY), sheet('B', 'I1', BOTH)),
        live,
      );
      expect(message).toContain("on 'A'");
      expect(message).not.toContain("'B'");
    });

    it('WB12: B emptied names B with both of its keys', async () => {
      const colors = "<instance-settings><setting key='colors' value='x' /></instance-settings>";
      const both =
        "<instance-settings><setting key='colors' value='x' /><setting key='size' value='y' /></instance-settings>";
      const live = workbook(sheet('A', 'I1', colors), sheet('B', 'I1', both));
      const { message } = await refusal(
        workbook(sheet('A', 'I1', colors), sheet('B', 'I1', EMPTY)),
        live,
      );
      expect(message).toContain("on 'B'");
      expect(message).toContain("'colors', 'size'");
      expect(message).not.toContain("'A'");
    });

    it('X2: live One empty first, Two configured, file empties Two: names Two', async () => {
      const live = workbook(sheet('One', 'I1', EMPTY), sheet('Two', 'I1', SAVED));
      const { message } = await refusal(
        workbook(sheet('One', 'I1', EMPTY), sheet('Two', 'I1', EMPTY)),
        live,
      );
      expect(message).toContain("on 'Two'");
      expect(message).not.toContain("'One'");
    });

    describe('a shared instance-id across sheets', () => {
      const KEEP = (n: string, body = EMPTY): string => sheet(n, 'I1', body);
      const NONE = (n: string): string => `<worksheet name='${n}'><table /></worksheet>`;
      const SIZE = "<instance-settings><setting key='size' value='9' /></instance-settings>";

      async function applies(xml: string, live: string): Promise<void> {
        const { result, applyWorkbookDocument } = await run(xml, live);
        expect(result.isOk()).toBe(true);
        expect(applyWorkbookDocument).toHaveBeenCalledOnce();
      }

      it('F1: removing the extension from A applies when B keeps an empty copy', async () => {
        await applies(workbook(NONE('A'), KEEP('B')), workbook(KEEP('A', SAVED), KEEP('B')));
      });

      it('F1b: same, B listed first', async () => {
        await applies(workbook(KEEP('B'), NONE('A')), workbook(KEEP('B'), KEEP('A', SAVED)));
      });

      it('F2: removing the extension from A applies when B has other settings', async () => {
        await applies(
          workbook(NONE('A'), KEEP('B', SIZE)),
          workbook(KEEP('A', SAVED), KEEP('B', SIZE)),
        );
      });

      it('F5: moving the extension to a new sheet C with its settings applies', async () => {
        await applies(workbook(NONE('A'), KEEP('C', SAVED)), workbook(KEEP('A', SAVED)));
      });

      it('F6: moving the extension to a new sheet C with empty settings is refused naming A', async () => {
        const { message } = await refusal(
          workbook(NONE('A'), KEEP('C')),
          workbook(KEEP('A', SAVED)),
        );
        expect(message).toContain("on 'A'");
      });

      it('S7: removing the extension from A while a new sheet C gets a fresh copy is refused', async () => {
        const { message } = await refusal(
          workbook(NONE('A'), KEEP('B'), KEEP('C')),
          workbook(KEEP('A', SAVED), KEEP('B')),
        );
        expect(message).toContain("on 'A'");
      });

      const ADD_IN = (id: string): string =>
        `<add-in add-in-id='com.example.sankey' instance-id='${id}'>${EMPTY}</add-in>`;
      const withPane = (id: string, name: string, body: string): string =>
        sheet(name, id, EMPTY).replace('</pane>', `</pane><pane>${body}</pane>`);

      it('G10: an empty copy moved into a sheet that holds a different id stands in for A and is refused naming A', async () => {
        const { message } = await refusal(
          workbook(NONE('A'), withPane('I2', 'B', ADD_IN('I1'))),
          workbook(KEEP('A', SAVED), sheet('B', 'I2', EMPTY)),
        );
        expect(message).toContain("on 'A'");
      });

      it('G9: the same on a dashboard that holds a different id', async () => {
        const dash = (zones: string): string =>
          `<dashboards><dashboard name='D'><zones>${zones}</zones></dashboard></dashboards>`;
        const wb = (a: string, zones: string): string =>
          workbook(a).replace('</workbook>', `${dash(zones)}</workbook>`);
        const { message } = await refusal(
          wb(NONE('A'), `<zone>${ADD_IN('J1')}</zone><zone>${ADD_IN('I1')}</zone>`),
          wb(KEEP('A', SAVED), `<zone>${ADD_IN('J1')}</zone>`),
        );
        expect(message).toContain("on 'A'");
      });

      it('G7b: a duplicate sheet holding the keys does not excuse A being reset', async () => {
        const { message } = await refusal(
          workbook(KEEP('A'), KEEP('A (2)', SAVED)),
          workbook(KEEP('A', SAVED)),
        );
        expect(message).toContain("on 'A'");
      });

      it('G11: a new sheet C carrying the keys does not excuse A being reset', async () => {
        const { message } = await refusal(
          workbook(KEEP('A'), KEEP('C', SAVED)),
          workbook(KEEP('A', SAVED)),
        );
        expect(message).toContain("on 'A'");
      });
    });

    it('refuses an unparseable file over saved settings and never POSTs', async () => {
      const broken = workbook(sheet('Data App', 'I1', EMPTY)).replace(
        '<table>',
        '<table><foo:bar />',
      );
      const { message } = await refusal(broken, workbook(sheet('Data App', 'I1', SAVED)));
      expect(message).toContain('the XML did not parse');
      expect(message).not.toContain('private-blue');
    });

    it('passes an unparseable file over live with no saved settings, as before', async () => {
      const broken = workbook(sheet('Data App', 'I1', EMPTY)).replace(
        '<table>',
        '<table><foo:bar />',
      );
      const { result } = await run(broken, workbook(sheet('Data App', 'I1', EMPTY)));
      if (result.isErr()) {
        const error = result.error as { error?: { issues?: Array<{ ruleId: string }> } };
        expect(error.error?.issues?.map((issue) => issue.ruleId) ?? []).not.toContain(
          'add-in-settings-dropped',
        );
      }
    });
  });

  describe('cached live-relative sheet-removal guard', () => {
    const realLiveXml = readFileSync(REAL_FIXTURE, 'utf8');

    async function run(
      xml: string,
      extra: { expectedSourceHash?: string; skipValidation?: boolean } = {},
    ): Promise<{
      result: Awaited<ReturnType<typeof loadWorkbookXml>>;
      applyWorkbookDocument: ReturnType<typeof vi.fn>;
    }> {
      const applyWorkbookDocument = vi
        .fn()
        .mockResolvedValue(Ok({ command_id: 'cmd', status: 'completed', submitted_at: '' }));
      const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: realLiveXml }));
      const result = await loadWorkbookXml({
        xml,
        cachedLiveRelative: true,
        executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
        signal: mockSignal,
        focus: NO_FOCUS,
        ...extra,
      });
      return { result, applyWorkbookDocument };
    }

    function expectRemoved(
      result: Awaited<ReturnType<typeof loadWorkbookXml>>,
      names: string[],
    ): void {
      expect(result.isErr()).toBe(true);
      if (!result.isErr()) return;
      invariant(result.error.type === 'load-workbook-xml-error');
      invariant(result.error.error.type === 'sheets-removed');
      expect(result.error.error.sheetNames).toEqual(names);
      for (const name of names) expect(result.error.error.message).toContain(`'${name}'`);
    }

    it('refuses a submission that drops a worksheet and never POSTs', async () => {
      const xml = realLiveXml.replace(
        /<worksheet name='stage-encore-canon'>[\s\S]*?<\/worksheet>/,
        '',
      );
      expect(xml).not.toBe(realLiveXml);

      const { result, applyWorkbookDocument } = await run(xml);

      expectRemoved(result, ['stage-encore-canon']);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('refuses a submission that drops the dashboard and never POSTs', async () => {
      const xml = realLiveXml.replace(/<dashboards>[\s\S]*?<\/dashboards>/, '');
      expect(xml).not.toBe(realLiveXml);

      const { result, applyWorkbookDocument } = await run(xml);

      expectRemoved(result, ['Sales by Region']);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it.each([
      ['worksheet', 'dashboard', "<worksheet name='A'/>", "<dashboard name='A'/>"],
      ['dashboard', 'worksheet', "<dashboard name='A'/>", "<worksheet name='A'/>"],
      ['dashboard', 'story', "<dashboard name='A'/>", "<dashboard name='A' type='storyboard'/>"],
      ['story', 'dashboard', "<dashboard name='A' type='storyboard'/>", "<dashboard name='A'/>"],
    ])('refuses a same-name %s -> %s replacement before POST', async (_from, _to, live, edited) => {
      const actual = await vi.importActual<typeof validationRegistry>('../validation/registry.js');
      vi.spyOn(validationRegistry, 'runValidation').mockImplementation(actual.runValidation);
      const document = (sheet: string): string =>
        "<workbook><datasources><datasource name='ds'/></datasources>" +
        `<worksheets><worksheet name='B'/>${sheet.startsWith('<worksheet ') ? sheet : ''}</worksheets>` +
        `<dashboards>${sheet.startsWith('<dashboard ') ? sheet : ''}</dashboards></workbook>`;
      const liveXml = document(live);
      const applyWorkbookDocument = vi.fn();
      const result = await loadWorkbookXml({
        xml: document(edited),
        expectedSourceHash: sourceSha256(liveXml),
        cachedLiveRelative: true,
        executor: makeExecutorMock({
          applyWorkbookDocument,
          getWorkbookDocument: vi.fn().mockResolvedValue(Ok({ xml: liveXml })),
        }),
        signal: mockSignal,
        focus: NO_FOCUS,
      });

      expectRemoved(result, ['A']);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('POSTs an equivalent NFC sheet name without a false removal', async () => {
      const liveXml = validXml.replace('Sheet 1', 'Cafe\u0301');
      const xml = validXml.replace('Sheet 1', ' Caf\u00e9 ');
      const applyWorkbookDocument = vi
        .fn()
        .mockResolvedValue(Ok({ command_id: 'cmd', status: 'completed', submitted_at: '' }));
      const result = await loadWorkbookXml({
        xml,
        cachedLiveRelative: true,
        expectedSourceHash: sourceSha256(liveXml),
        executor: makeExecutorMock({
          applyWorkbookDocument,
          getWorkbookDocument: vi.fn().mockResolvedValue(Ok({ xml: liveXml })),
        }),
        signal: mockSignal,
        focus: NO_FOCUS,
      });

      expect(result.isOk()).toBe(true);
      expect(applyWorkbookDocument).toHaveBeenCalledOnce();
    });

    it.each([
      ['\t', '&#9;'],
      ['\n', '&#10;'],
      ['\r', '&#13;'],
      ['\r\n', '&#10;'],
    ])(
      'refuses literal %j replacing %s with either validation setting',
      async (literal, reference) => {
        const actual = await vi.importActual<typeof validationRegistry>(
          '../validation/registry.js',
        );
        vi.spyOn(validationRegistry, 'runValidation').mockImplementation(actual.runValidation);
        const liveXml = realLiveXml.replace('stage-encore-canon', `A${reference}B`);
        const xml = liveXml.replace(`A${reference}B`, `A${literal}B`);
        const decoded = reference === '&#9;' ? '\t' : reference === '&#13;' ? '\r' : '\n';

        for (const skipValidation of [false, true]) {
          const applyWorkbookDocument = vi.fn();
          const result = await loadWorkbookXml({
            xml,
            cachedLiveRelative: true,
            expectedSourceHash: sourceSha256(liveXml),
            skipValidation,
            executor: makeExecutorMock({
              applyWorkbookDocument,
              getWorkbookDocument: vi.fn().mockResolvedValue(Ok({ xml: liveXml })),
            }),
            signal: mockSignal,
            focus: NO_FOCUS,
          });

          expectRemoved(result, [`A${decoded}B`]);
          expect(applyWorkbookDocument).not.toHaveBeenCalled();
        }
      },
    );

    it.each(['edited', 'open'] as const)(
      'does not log parser input from the %s document',
      async (document) => {
        const marker = 'synthetic_sensitive_marker';
        const malformed = `<workbook password="${marker}/>`;
        const applyWorkbookDocument = vi.fn();
        const result = await loadWorkbookXml({
          xml: document === 'edited' ? malformed : validXml,
          cachedLiveRelative: true,
          executor: makeExecutorMock({
            applyWorkbookDocument,
            getWorkbookDocument: vi
              .fn()
              .mockResolvedValue(Ok({ xml: document === 'open' ? malformed : validXml })),
          }),
          signal: mockSignal,
          focus: NO_FOCUS,
        });

        expect(result.unwrapErr()).toMatchObject({
          type: 'load-workbook-xml-error',
          error: { type: 'sheet-check-failed' },
        });
        expect(loggerModule.log).toHaveBeenCalledWith(
          expect.objectContaining({ level: 'error', logger: 'workbookCommands' }),
        );
        expect(JSON.stringify(vi.mocked(loggerModule.log).mock.calls)).not.toContain(marker);
        expect(JSON.stringify(result)).not.toContain(marker);
        expect(applyWorkbookDocument).not.toHaveBeenCalled();
      },
    );

    it('still refuses with skipValidation and with no expectedSourceHash', async () => {
      const xml = realLiveXml.replace(/<dashboards>[\s\S]*?<\/dashboards>/, '');

      const { result, applyWorkbookDocument } = await run(xml, { skipValidation: true });

      expectRemoved(result, ['Sales by Region']);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('POSTs when the submission keeps every sheet and adds one', async () => {
      const xml = realLiveXml.replace(
        '</worksheets>',
        "<worksheet name='Brand New'><table /></worksheet></worksheets>",
      );

      const { result, applyWorkbookDocument } = await run(xml);

      expect(result.isOk()).toBe(true);
      expect(applyWorkbookDocument).toHaveBeenCalledOnce();
    });

    it('POSTs the unchanged real Desktop document (no false refusal)', async () => {
      const { result, applyWorkbookDocument } = await run(realLiveXml);

      expect(result.isOk()).toBe(true);
      expect(applyWorkbookDocument).toHaveBeenCalledOnce();
    });

    it('reports drift, not removed sheets, when the hash is stale', async () => {
      const xml = realLiveXml.replace(/<dashboards>[\s\S]*?<\/dashboards>/, '');

      const { result, applyWorkbookDocument } = await run(xml, {
        expectedSourceHash: '0'.repeat(64),
      });

      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        invariant(result.error.type === 'load-workbook-xml-error');
        expect(result.error.error.type).toBe('workbook-drift');
      }
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it('refuses a dashboard drop when the hash matches the live document (production path)', async () => {
      const xml = realLiveXml.replace(/<dashboards>[\s\S]*?<\/dashboards>/, '');

      const { result, applyWorkbookDocument } = await run(xml, {
        expectedSourceHash: sourceSha256(realLiveXml),
      });

      expectRemoved(result, ['Sales by Region']);
      expect(applyWorkbookDocument).not.toHaveBeenCalled();
    });

    it.each([
      ['edited', '<!DOCTYPE x><workbook />', validXml, 'edited workbook document'],
      ['open', validXml, '<!DOCTYPE x><workbook />', 'open workbook'],
      ['open', validXml, '', 'open workbook'],
      ['open', validXml, '<workbook>', 'open workbook'],
      ['open', validXml, '<html><error>bad</error></html>', 'open workbook'],
      ['open', validXml, '<workbook/><workbook/>', 'open workbook'],
      [
        'open',
        validXml,
        "<workbook><worksheets><worksheet name='A'/></worksheets><worksheets><worksheet name='Sheet 1'/></worksheets></workbook>",
        'open workbook',
      ],
      [
        'open',
        validXml,
        '<workbook><worksheets><worksheet/></worksheets></workbook>',
        'open workbook',
      ],
    ])(
      'fails closed naming the %s document when it cannot be parsed',
      async (_which, xml, liveXml, phrase) => {
        const actual = await vi.importActual<typeof validationRegistry>(
          '../validation/registry.js',
        );
        vi.spyOn(validationRegistry, 'runValidation').mockImplementation(actual.runValidation);
        const applyWorkbookDocument = vi.fn();
        const getWorkbookDocument = vi.fn().mockResolvedValue(Ok({ xml: liveXml }));

        const result = await loadWorkbookXml({
          xml,
          cachedLiveRelative: true,
          executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
          signal: mockSignal,
          focus: NO_FOCUS,
        });

        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          invariant(result.error.type === 'load-workbook-xml-error');
          invariant(result.error.error.type === 'sheet-check-failed');
          expect(result.error.error.message).toContain(`could not read the ${phrase}`);
          expect(describeLoadWorkbookXmlError(result.error.error)).toBe(result.error.error.message);
        }
        expect(applyWorkbookDocument).not.toHaveBeenCalled();
      },
    );
  });

  it('keeps direct no-baseline validation strict without reading live workbook', async () => {
    const issue = { ruleId: 'strict', severity: 'error' as const, message: 'block direct' };
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({
      valid: false,
      issues: [issue],
    });
    const applyWorkbookDocument = vi.fn();
    const getWorkbookDocument = vi.fn();

    const result = await loadWorkbookXml({
      xml: validXml,
      executor: makeExecutorMock({ applyWorkbookDocument, getWorkbookDocument }),
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    expect(getWorkbookDocument).not.toHaveBeenCalled();
    expect(applyWorkbookDocument).not.toHaveBeenCalled();
  });

  it('should return execute-command-error when the apply POST fails', async () => {
    const error = { type: 'command-timed-out' as const, error: 'Timeout' };
    const applyWorkbookDocument = vi.fn().mockResolvedValue(Err(error));
    const mockExecutor = makeExecutorMock({ applyWorkbookDocument });

    const result = await loadWorkbookXml({
      xml: validXml,
      executor: mockExecutor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'execute-command-error');
      expect(result.error.error).toEqual(error);
    }
    expect(applyWorkbookDocument).toHaveBeenCalledTimes(1);
  });

  it('should trim whitespace from XML before validating and applying', async () => {
    const { executor, appliedXml } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: `\n      ${validXml}\n    `,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(validationRegistry.runValidation).toHaveBeenCalledWith(validXml, 'workbook');
    expect(appliedXml).toEqual([validXml]);
  });

  it('should proceed with warnings but not errors', async () => {
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({
      valid: true,
      issues: [{ ruleId: 'test-rule', severity: 'warning', message: 'Deprecated element' }],
    });

    const { executor, appliedXml } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(appliedXml).toEqual([validXml]);
  });

  it('World Cup workbook repro: telemetry-only parameter findings never block auto-apply', async () => {
    const telemetryIssues = [
      {
        ruleId: 'calc-field-names',
        severity: 'warning' as const,
        message:
          'Non-standard internal name detected (telemetry only): [Parameter 1]. If this field works correctly in Tableau, this warning can be ignored.',
      },
      {
        ruleId: 'calc-field-names',
        severity: 'info' as const,
        message:
          'Non-standard internal name detected (telemetry only): [Parameter 2]. If this field works correctly in Tableau, this warning can be ignored.',
      },
    ];
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({
      // Reproduce the inconsistent aggregate observed by the live apply boundary:
      // issue severity remains authoritative for deciding whether apply is safe.
      valid: false,
      issues: telemetryIssues,
    });
    const { executor, appliedXml } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: validXml,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(appliedXml).toEqual([validXml]);
    if (result.isOk()) {
      expect(result.value.validationWarnings).toEqual(telemetryIssues);
    }
  });

  it('returns only real blocking errors when warnings accompany a failed preflight', async () => {
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({
      valid: false,
      issues: [
        {
          ruleId: 'calc-field-names',
          severity: 'warning',
          message: 'Non-standard internal name detected (telemetry only): [Parameter 1].',
        },
        {
          ruleId: 'worksheet-missing-window',
          severity: 'error',
          message: 'Worksheet "Sheet 1" has no matching window.',
        },
      ],
    });

    const result = await loadWorkbookXml({
      xml: validXml,
      executor: makeExecutorMock(),
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      invariant(result.error.type === 'load-workbook-xml-error');
      invariant(result.error.error.type === 'validation-failed');
      expect(result.error.error.issues).toEqual([
        expect.objectContaining({
          ruleId: 'worksheet-missing-window',
          severity: 'error',
        }),
      ]);
    }
  });

  it('keeps the primary workbook apply focus-neutral when activation is not requested', async () => {
    const { executor, appliedXml } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: validXmlWithWindows,
      executor,
      signal: mockSignal,
      focus: NO_FOCUS,
    });

    expect(result.isOk()).toBe(true);
    expect(appliedXml).toEqual([validXmlWithWindows]);
  });
});

// A whole-document POST always moves the view: Tableau picks the destination itself and
// ignores the window flags we post (live probe 2026-07-25 — three content-only applies
// from three different sheets all landed on the same dashboard). These executors model
// that: the document read back after the apply is NOT the document we posted.
describe('loadWorkbookXml focus dispositions', () => {
  const mockSignal = new AbortController().signal;

  function workbookDoc(maximized: string): string {
    return (
      "<?xml version='1.0'?><workbook>" +
      '<worksheets><worksheet name="Sheet 1"><table /></worksheet><worksheet name="Sheet 2"><table /></worksheet></worksheets>' +
      '<dashboards><dashboard name="Dashboard 1"><zones /></dashboard></dashboards>' +
      '<windows>' +
      ['Sheet 1', 'Sheet 2']
        .map(
          (name) =>
            `<window class="worksheet" name="${name}"${name === maximized ? ' maximized="true"' : ''}/>`,
        )
        .join('') +
      `<window class="dashboard" name="Dashboard 1"${maximized === 'Dashboard 1' ? ' maximized="true"' : ''}/>` +
      '</windows></workbook>'
    );
  }

  // Desktop's own post-apply pick, taken from the probe: the dashboard, whatever we posted.
  // Navigating moves the live document, which is what the verify pass reads back —
  // unless `gotoLands` is false, which models a dispatch Desktop dropped.
  function dispatchingExecutor({
    postApplyMaximized = 'Dashboard 1',
    gotoLands = true,
  }: { postApplyMaximized?: string; gotoLands?: boolean } = {}): {
    executor: ExternalApiToolExecutor;
    gotoSheets: string[];
    reads: () => number;
  } {
    const gotoSheets: string[] = [];
    let maximized = postApplyMaximized;
    let reads = 0;
    const applyWorkbookDocument = vi.fn(async () =>
      Ok({ command_id: 'cmd', status: 'completed' as const, submitted_at: '' }),
    );
    const getWorkbookDocument = vi.fn(async () => {
      reads++;
      return Ok({
        xml: workbookDoc(maximized),
        applicationVersion: undefined,
        xsdPayloadVersion: undefined,
      });
    });
    const sheetItem = (name: string): { id: string; name: string; hidden: boolean } => ({
      id: `id-${name}`,
      name,
      hidden: false,
    });
    const getWorkbook = vi.fn(async () =>
      Ok({
        title: 'Workbook',
        unsavedChanges: false,
        worksheets: ['Sheet 1', 'Sheet 2'].map(sheetItem),
        dashboards: ['Dashboard 1'].map(sheetItem),
      }),
    );
    const goToSheet = vi.fn(async (sheetId: string) => {
      const sheetName = sheetId.replace(/^id-/, '');
      gotoSheets.push(sheetName);
      if (gotoLands) maximized = sheetName;
      return Ok({ command_id: 'goto', status: 'completed' as const, submitted_at: '' });
    });
    return {
      executor: makeExecutorMock({
        applyWorkbookDocument,
        getWorkbookDocument,
        getWorkbook,
        goToSheet,
      }),
      gotoSheets,
      reads: () => reads,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(validationRegistry, 'runValidation').mockReturnValue({ valid: true, issues: [] });
    vi.spyOn(loggerModule, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('navigates to the artifact the call produced', async () => {
    const { executor, gotoSheets } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: workbookDoc('Sheet 1'),
      focus: { navigate: 'artifact', sheetName: 'Sheet 2' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual(['Sheet 2']);
  });

  it('restores the sheet the user was on before the apply', async () => {
    const { executor, gotoSheets } = dispatchingExecutor();

    // The posted document carries the pre-apply windows, so the sheet the user was on is
    // already on the wire — a restore costs no extra read.
    const result = await loadWorkbookXml({
      xml: workbookDoc('Sheet 2'),
      focus: { navigate: 'restore' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual(['Sheet 2']);
  });

  it('dispatches nothing for an intermediate leg', async () => {
    const { executor, gotoSheets } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml: workbookDoc('Sheet 1'),
      focus: { navigate: 'none', reason: 'intermediate-leg' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual([]);
  });

  it('dispatches nothing when the target window is already maximized after the apply', async () => {
    const { executor, gotoSheets } = dispatchingExecutor({ postApplyMaximized: 'Sheet 2' });

    const result = await loadWorkbookXml({
      xml: workbookDoc('Sheet 1'),
      focus: { navigate: 'artifact', sheetName: 'Sheet 2' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual([]);
  });

  it('dispatches nothing when the restore target no longer exists', async () => {
    const { executor, gotoSheets } = dispatchingExecutor();

    const result = await loadWorkbookXml({
      xml:
        "<?xml version='1.0'?><workbook>" +
        '<worksheets><worksheet name="Sheet 1"><table /></worksheet></worksheets>' +
        '<windows><window class="worksheet" name="Deleted Sheet" maximized="true"/></windows>' +
        '</workbook>',
      focus: { navigate: 'restore' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual([]);
  });

  it('reissues the navigation once when the first dispatch did not land', async () => {
    const { executor, gotoSheets } = dispatchingExecutor({ gotoLands: false });

    const result = await loadWorkbookXml({
      xml: workbookDoc('Sheet 1'),
      focus: { navigate: 'artifact', sheetName: 'Sheet 2' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual(['Sheet 2', 'Sheet 2']);
  });

  it('keeps the apply successful when the navigation command fails', async () => {
    const { executor, gotoSheets } = dispatchingExecutor();
    vi.mocked(executor.goToSheet).mockResolvedValue(
      Err({ type: 'command-timed-out' as const, error: 'goto timeout' }),
    );

    const result = await loadWorkbookXml({
      xml: workbookDoc('Sheet 1'),
      focus: { navigate: 'artifact', sheetName: 'Sheet 2' },
      executor,
      signal: mockSignal,
    });

    expect(result.isOk()).toBe(true);
    expect(gotoSheets).toEqual([]);
  });
});
