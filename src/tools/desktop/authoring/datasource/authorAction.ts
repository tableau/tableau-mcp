import { CallToolResult } from '@modelcontextprotocol/server';
import { Ok, Result } from 'ts-results-es';
import { z } from 'zod';

import { bareName, summarizeSchema } from '../../../../desktop/binder/schema-summary.js';
import { validateWorkbookDocumentApply } from '../../../../desktop/guards/workbookDocumentGuard.js';
import { listDashboardRefs } from '../../../../desktop/metadata/dashboards.js';
import { listWorksheetRefs } from '../../../../desktop/metadata/sheets.js';
import { resolveSession } from '../../../../desktop/session/sessionResolution.js';
import { getWorkbookXml } from '../../../../desktop/wrappers/getWorkbookXml.js';
import { DesktopCommandExecutionError } from '../../../../errors/mcpToolError.desktop.js';
import { ArgsValidationError, XmlModificationError } from '../../../../errors/mcpToolError.js';
import { DesktopMcpServer } from '../../../../server.desktop.js';
import { objectIdParam, sessionParam } from '../../params.js';
import { DesktopTool } from '../../tool.js';
import { applyAndVerify } from './applyAndVerify.js';
import {
  actionNamesMatch,
  appendedActionsError,
  editedActionSettingsMatch,
  editRecoveryError,
  parseXmlBoolean,
  readWorkbookActions,
  removeWorkbookAction,
  WorkbookAction,
} from './authorActionLifecycle.js';
import {
  DatasourceElement,
  findDatasourceElements,
  findWorkbookParameters,
  selectTargetDatasource,
} from './authorCalcCore.js';

const activationSchema = z.enum(['on-select', 'on-hover', 'on-menu']);
const modeSchema = z.enum(['parameter', 'set', 'url', 'filter', 'highlight']);
const highlightBySchema = z.enum(['all-fields', 'dates-and-times']);
const setMembershipSchema = z.enum(['assign', 'add', 'remove']);
const clearSelectionSchema = z.enum(['do-nothing', 'show-all', 'exclude-all']);
const urlTargetSchema = z.enum(['default-zone-or-browser', 'browser', 'specific-zone']);
// Desktop's two "Clearing the selection will" radios. See resolveClearOption.
const onClearSchema = z.enum(['keep-current', 'set-value']);

// The aggregations a parameter action can apply to its source field before pushing it to the
// parameter (twb_2026.2.0.xsd, ActionList-Agg-ST). 'attr' is Tableau's default for a click-to-set
// action and its floor: omitting <agg-type> does not stick — Desktop backfills 'attr' on the
// document round-trip (field-observed), so there is no "no aggregation" value to offer.
const sourceFieldAggregationSchema = z.enum([
  'attr',
  'sum',
  'average',
  'min',
  'max',
  'median',
  'collect',
  'union',
  'count',
  'count-d',
  'std-dev',
  'std-dev-p',
  'var',
  'var-p',
  'concatenate',
  'quart1',
  'quart3',
]);
export type SourceFieldAggregation = z.infer<typeof sourceFieldAggregationSchema>;

// Primitives in, action XML server-side, readback out. An action wires a mark
// interaction on a source sheet to a target parameter, set, URL, filter, or highlight.
// Full workbook applies replace the action list. Editing keeps the selected action's
// internal name so persisted references and undo/redo track the same action.
const paramsSchema = {
  session: sessionParam(),
  operation: z.enum(['create', 'edit', 'delete']).optional().describe('Default create.'),
  actionName: z.string().optional().describe('edit/delete: internal name.'),
  mode: modeSchema
    .optional()
    .describe(
      'parameter:sourceField+targetParameter;set:targetSet;url;filter/highlight:targetSheetId',
    ),
  caption: z.string().optional().describe('Name of the action; must be unique in the workbook.'),
  sourceWorksheetId: objectIdParam('worksheet').optional(),
  sourceField: z.string().optional().describe('Field whose value sets targetParameter.'),
  targetParameter: z.string().optional().describe('[Parameters].[Name].'),
  targetSet: z.string().optional().describe('Name or caption of the set to change.'),
  targetSheetId: objectIdParam('sheet').optional(),
  filterFields: z.array(z.string()).optional().describe(''),
  highlightFields: z.array(z.string()).optional().describe('Captions.'),
  highlightBy: highlightBySchema.optional(),
  datasourceId: objectIdParam('datasource').optional(),
  setMembership: setMembershipSchema.default('assign').describe(''),
  clearSelection: clearSelectionSchema.optional().describe('filter/set; highlight: show-all only.'),
  sourceFieldAggregation: sourceFieldAggregationSchema.optional().describe('Default attr.'),
  onClear: onClearSchema.optional().describe('Default set-value if clearValue set.'),
  clearValue: z.string().optional().describe('Reset on clear; no datetime.'),
  singleSelect: z.boolean().optional().describe(''),
  activation: activationSchema.default('on-select').describe(''),
  url: z.string().optional().describe('Raw URL; <[Field]> substitutes.'),
  sourceDashboardId: objectIdParam('dashboard').optional(),
  excludeSourceSheetIds: z.array(z.string()).optional(),
  excludeTargetSheetIds: z.array(z.string()).optional(),
  urlTarget: urlTargetSchema.optional().describe(''),
  zoneId: z.string().optional().describe(''),
  urlEncode: z.boolean().optional().describe(''),
};

type AuthorActionResultBase = {
  actionName: string;
  caption: string;
  target: string;
  hint: string;
};

// Names are '' when the slot is unset.
type ActionSheetScope = {
  targetSheetId?: string;
  targetSheetName: string;
  sourceWorksheetId?: string;
  sourceWorksheetName: string;
  sourceDashboardId?: string;
  sourceDashboardName: string;
  excludeSourceSheetIds: string[];
  excludeSourceSheetNames: string[];
  excludeTargetSheetIds: string[];
  excludeTargetSheetNames: string[];
};

type AuthorActionResult = AuthorActionResultBase &
  (
    | {
        mode: 'parameter';
        targetParameter: string;
        // The aggregation applied to the source field ('attr' by default) and the value kept on
        // clear-selection, if any — both echoed back from the applied XML.
        sourceFieldAggregation: string;
        clearValue?: string;
        onClear: z.infer<typeof onClearSchema>;
      }
    | {
        mode: 'set';
        targetSet: string;
      }
    | {
        mode: 'url';
        url: string;
      }
    | ({
        mode: 'highlight';
        activation: z.infer<typeof activationSchema>;
        clearSelection: 'show-all';
        highlightFields: string[];
        highlightBy: z.infer<typeof highlightBySchema> | 'selected-fields';
      } & ActionSheetScope)
    | ({
        mode: 'filter';
        // Key settings echoed back: activation (on-select/on-hover/on-menu),
        // clearing behavior (do-nothing/show-all/exclude-all), and the single-select-only toggle.
        activation: z.infer<typeof activationSchema>;
        clearSelection: z.infer<typeof clearSelectionSchema>;
        singleSelect: boolean;
        specificFields: { datasourceName: string | undefined; columnNames: string[] };
      } & ActionSheetScope)
  );

type SetCandidate = {
  datasourceName: string;
  datasourceCaption?: string;
  name: string;
  caption?: string;
};

// paramsSchema is registered as a ZodRawShape; infer the object type without constructing one.
export type AuthorActionRawArgs = z.infer<z.ZodObject<typeof paramsSchema>>;

type AuthorActionInputBase = {
  session?: string;
  operation: 'create' | 'edit';
  actionName?: string;
  caption: string;
  sourceWorksheetId: string;
  activation: z.infer<typeof activationSchema>;
};

type AuthorActionDefinition = AuthorActionInputBase &
  (
    | {
        mode: 'parameter';
        sourceField?: string;
        targetParameter?: string;
        sourceFieldAggregation?: SourceFieldAggregation;
        clearValue?: string;
        onClear?: z.infer<typeof onClearSchema>;
      }
    | {
        mode: 'set';
        targetSet?: string;
        datasourceId?: string;
        setMembership: z.infer<typeof setMembershipSchema>;
        clearSelection: z.infer<typeof clearSelectionSchema>;
        singleSelect?: boolean;
      }
    | {
        mode: 'url';
        sourceDashboardId: string;
        url: string;
        urlTarget?: z.infer<typeof urlTargetSchema>;
        zoneId?: string;
        urlEncode?: boolean;
        excludeSourceSheetIds: string[];
      }
    | {
        mode: 'highlight';
        sourceDashboardId: string;
        targetSheetId: string;
        highlightFields?: string[];
        highlightBy?: z.infer<typeof highlightBySchema>;
        datasourceId?: string;
        clearSelection: 'show-all';
        excludeSourceSheetIds: string[];
        excludeTargetSheetIds: string[];
      }
    | {
        mode: 'filter';
        sourceDashboardId: string;
        targetSheetId: string;
        filterFields?: string[];
        datasourceId?: string;
        clearSelection: z.infer<typeof clearSelectionSchema>;
        singleSelect?: boolean;
        excludeSourceSheetIds: string[];
        excludeTargetSheetIds: string[];
      }
  );

type DeleteActionInput = {
  operation: 'delete';
  mode?: never;
  session?: string;
  actionName: string;
};
type AuthorActionInput = AuthorActionDefinition | DeleteActionInput;
type DeleteActionResult = { operation: 'delete'; actionName: string; caption: string };

// Owns the input-only guards (required fields, forbidden mode/field combos); XML-dependent
// enumerated recovery checks stay in the callback, which needs the live workbook.
export function parseAuthorActionArgs(
  args: AuthorActionRawArgs,
): Result<AuthorActionInput, ArgsValidationError> {
  const operation = args.operation ?? 'create';
  const actionName = args.actionName?.trim() || undefined;
  if (operation !== 'create' && !actionName) {
    return new ArgsValidationError(
      'actionName is required for edit/delete; use the exact internal name returned by author-action',
    ).toErr();
  }
  if (operation === 'create' && actionName !== undefined) {
    return new ArgsValidationError('actionName is only allowed for edit/delete').toErr();
  }
  if (operation === 'delete') {
    return new Ok({ operation, actionName: actionName!, session: args.session });
  }
  if (operation === 'edit' && args.mode === undefined) {
    return new ArgsValidationError(
      'mode is required for edit; pass the complete replacement definition',
    ).toErr();
  }
  const mode = args.mode ?? 'parameter';
  if (args.caption === undefined || args.caption.trim().length === 0) {
    return new ArgsValidationError(
      'caption is required for create/edit; edit replaces the full definition',
    ).toErr();
  }
  // An edit that forgot the field must not silently widen a worksheet+dashboard source to the whole dashboard.
  if (operation === 'edit' && args.sourceWorksheetId === undefined) {
    return new ArgsValidationError(
      "edit replaces the full definition: pass sourceWorksheetId, or '' for a dashboard-only url, filter, or highlight source",
    ).toErr();
  }
  const sourceWorksheetId = args.sourceWorksheetId ?? '';
  const {
    session,
    caption,
    sourceField,
    targetParameter,
    targetSet,
    targetSheetId,
    filterFields,
    highlightFields,
    highlightBy,
    datasourceId,
    setMembership,
    clearSelection: requestedClearSelection,
    sourceFieldAggregation,
    clearValue,
    onClear,
    singleSelect,
    activation,
    url,
    sourceDashboardId,
    excludeSourceSheetIds,
    excludeTargetSheetIds,
    urlTarget,
    zoneId,
    urlEncode,
  } = args;

  const clearSelection =
    requestedClearSelection ?? (mode === 'highlight' ? 'show-all' : 'do-nothing');

  const effectiveSourceSheet = sourceWorksheetId.trim();
  const effectiveSourceDashboard = sourceDashboardId?.trim() ?? '';
  const hasSourceWorksheet = effectiveSourceSheet.length > 0;
  const hasSourceDashboard = effectiveSourceDashboard.length > 0;
  const effectiveExcludedSourceSheets = (excludeSourceSheetIds ?? [])
    .map((sheet) => sheet.trim())
    .filter((sheet) => sheet.length > 0);
  const effectiveExcludedTargetSheets = (excludeTargetSheetIds ?? [])
    .map((sheet) => sheet.trim())
    .filter((sheet) => sheet.length > 0);
  const hasTargetParameter = (targetParameter?.trim().length ?? 0) > 0;
  const hasTargetSet = (targetSet?.trim().length ?? 0) > 0;
  const hasUrl = (url?.trim().length ?? 0) > 0;

  if (caption.trim().length === 0) {
    return new ArgsValidationError('caption empty').toErr();
  }
  if (
    mode !== 'url' &&
    mode !== 'filter' &&
    mode !== 'highlight' &&
    effectiveSourceSheet.length === 0
  ) {
    return new ArgsValidationError(
      'sourceWorksheetId is required in parameter and set mode (mode defaults to parameter)',
    ).toErr();
  }
  if (effectiveExcludedTargetSheets.length > 0 && mode !== 'filter' && mode !== 'highlight') {
    return new ArgsValidationError(
      'excludeTargetSheetIds is only allowed in filter or highlight mode',
    ).toErr();
  }
  if (mode !== 'highlight' && (highlightFields !== undefined || highlightBy !== undefined)) {
    return new ArgsValidationError(
      'highlightFields/highlightBy are only allowed in highlight mode',
    ).toErr();
  }
  if (onClear !== undefined && mode !== 'parameter') {
    return new ArgsValidationError('onClear is only allowed in parameter mode').toErr();
  }
  if (effectiveExcludedSourceSheets.length > 0) {
    if (mode !== 'url' && mode !== 'filter' && mode !== 'highlight') {
      return new ArgsValidationError(
        'excludeSourceSheetIds is only allowed in url, filter, or highlight mode',
      ).toErr();
    }
    if (hasSourceWorksheet || !hasSourceDashboard) {
      return new ArgsValidationError(
        'excludeSourceSheetIds is only allowed with a dashboard-only source (set sourceDashboardId, omit sourceWorksheetId)',
      ).toErr();
    }
  }

  const base: AuthorActionInputBase = {
    session,
    operation,
    actionName,
    caption,
    sourceWorksheetId,
    activation,
  };

  if (mode === 'highlight') {
    if (
      hasTargetParameter ||
      hasTargetSet ||
      hasUrl ||
      filterFields !== undefined ||
      sourceField !== undefined ||
      sourceFieldAggregation !== undefined ||
      clearValue !== undefined ||
      setMembership !== 'assign' ||
      singleSelect !== undefined ||
      urlTarget !== undefined ||
      zoneId !== undefined ||
      urlEncode !== undefined
    ) {
      return new ArgsValidationError(
        'highlight mode only accepts highlight fields and a targetSheetId; parameter, set, filter, and URL options are not allowed',
      ).toErr();
    }
    if (targetSheetId === undefined || targetSheetId.trim().length === 0) {
      return new ArgsValidationError('targetSheetId is required in highlight mode').toErr();
    }
    if (!hasSourceWorksheet && !hasSourceDashboard) {
      return new ArgsValidationError(
        'highlight mode requires a source: set sourceWorksheetId, sourceDashboardId, or both',
      ).toErr();
    }
    if (clearSelection !== 'show-all') {
      return new ArgsValidationError(
        'highlight mode supports only clearSelection show-all; Desktop always clears highlighting when the selection clears',
      ).toErr();
    }
    if (
      highlightFields !== undefined &&
      (highlightFields.length === 0 || highlightFields.some((field) => field.trim().length === 0))
    ) {
      return new ArgsValidationError(
        'highlightFields must contain nonempty field names; omit it for All Fields',
      ).toErr();
    }
    if (highlightFields !== undefined && highlightBy !== undefined) {
      return new ArgsValidationError(
        'highlightFields and highlightBy are mutually exclusive',
      ).toErr();
    }
    return new Ok({
      ...base,
      mode,
      sourceDashboardId: effectiveSourceDashboard,
      targetSheetId,
      highlightFields,
      highlightBy,
      datasourceId,
      clearSelection,
      excludeSourceSheetIds: effectiveExcludedSourceSheets,
      excludeTargetSheetIds: effectiveExcludedTargetSheets,
    });
  }

  if (mode === 'url') {
    if (url === undefined || url.trim().length === 0) {
      return new ArgsValidationError('url is required in url mode').toErr();
    }
    if (/^tsl:/i.test(url.trim())) {
      return new ArgsValidationError(
        "url must not start with 'tsl:' — that prefix classifies the action as a sheet-link filter, not a URL action",
      ).toErr();
    }
    // The url is XML-escaped once on the way out. A pre-escaped input (&lt;, &amp;,
    // …) would be escaped again into &amp;lt; and render as a literal string, so the
    // field reference silently dies. Reject it and tell the caller to pass raw chars.
    if (/&(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/.test(url)) {
      return new ArgsValidationError(
        'url must be passed unescaped: it contains an XML entity such as &lt; or &amp;. Use literal characters — for field substitution write <[Field Name]>, e.g. https://www.google.com/search?q=<[City]>.',
      ).toErr();
    }
    if (hasTargetParameter || hasTargetSet) {
      return new ArgsValidationError(
        'targetParameter/targetSet are not allowed in url mode',
      ).toErr();
    }
    if (!hasSourceWorksheet && !hasSourceDashboard) {
      return new ArgsValidationError(
        'url mode requires a source: set sourceWorksheetId, sourceDashboardId, or both',
      ).toErr();
    }
    if (urlTarget === 'specific-zone') {
      const trimmedZoneId = zoneId?.trim() ?? '';
      if (trimmedZoneId.length === 0) {
        return new ArgsValidationError(
          'zoneId is required when urlTarget is specific-zone',
        ).toErr();
      }
      // Tableau parses <url-action-target> as an integer and treats zone 0 as
      // "no specific zone", so a non-numeric or zero zoneId would silently
      // degrade to the default target while readback still reports success.
      // Reject anything but a positive integer up front.
      if (!/^[1-9][0-9]*$/.test(trimmedZoneId)) {
        return new ArgsValidationError('zoneId must be a positive integer zone id').toErr();
      }
    }
    if (urlTarget !== 'specific-zone' && (zoneId?.trim().length ?? 0) > 0) {
      return new ArgsValidationError(
        'zoneId is only allowed when urlTarget is specific-zone',
      ).toErr();
    }
    return new Ok({
      ...base,
      mode,
      sourceDashboardId: sourceDashboardId ?? '',
      url,
      urlTarget,
      zoneId,
      urlEncode,
      excludeSourceSheetIds: effectiveExcludedSourceSheets,
    });
  }

  if (mode === 'set') {
    if (hasTargetParameter) {
      return new ArgsValidationError(
        'targetParameter is not allowed in set mode; use targetSet',
      ).toErr();
    }
    return new Ok({
      ...base,
      mode,
      targetSet,
      datasourceId,
      setMembership,
      clearSelection,
      singleSelect,
    });
  }

  if (mode === 'filter') {
    if (hasTargetParameter || hasTargetSet) {
      return new ArgsValidationError(
        'targetParameter/targetSet are not allowed in filter mode; use targetSheetId',
      ).toErr();
    }
    if (hasUrl) {
      return new ArgsValidationError('url is not allowed in filter mode').toErr();
    }
    if (targetSheetId === undefined || targetSheetId.trim().length === 0) {
      return new ArgsValidationError('targetSheetId is required in filter mode').toErr();
    }
    if (!hasSourceWorksheet && !hasSourceDashboard) {
      return new ArgsValidationError(
        'filter mode requires a source: set sourceWorksheetId, sourceDashboardId, or both',
      ).toErr();
    }
    return new Ok({
      ...base,
      mode,
      sourceDashboardId: sourceDashboardId ?? '',
      targetSheetId,
      filterFields,
      datasourceId,
      clearSelection,
      singleSelect,
      excludeSourceSheetIds: effectiveExcludedSourceSheets,
      excludeTargetSheetIds: effectiveExcludedTargetSheets,
    });
  }

  // parameter mode
  if (hasTargetSet) {
    return new ArgsValidationError(
      'targetSet is not allowed in parameter mode; use targetParameter',
    ).toErr();
  }
  return new Ok({
    ...base,
    mode,
    sourceField,
    targetParameter,
    sourceFieldAggregation,
    clearValue,
    onClear,
  });
}

const title = 'Author Action';
export const getAuthorActionTool = (server: DesktopMcpServer): DesktopTool<typeof paramsSchema> => {
  const tool = new DesktopTool({
    server,
    name: 'author-action',
    title,
    description: 'Create/edit: full mode; omitted options reset; delete: actionName.',
    paramsSchema,
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    callback: async (args, extra): Promise<CallToolResult> => {
      return await tool.logAndExecute<AuthorActionResult | DeleteActionResult>({
        extra,
        args,
        callback: async () => {
          const parsed = parseAuthorActionArgs(args);
          if (parsed.isErr()) {
            return parsed.error.toErr();
          }
          const input = parsed.value;

          const sessionResult = resolveSession(input.session);
          if (sessionResult.isErr()) return sessionResult.error.toErr();
          const executor = await extra.getExecutor(sessionResult.value);
          const readResult = await getWorkbookXml({ executor, signal: extra.signal });
          if (readResult.isErr()) {
            return new DesktopCommandExecutionError(readResult.error).toErr();
          }
          const liveXml = readResult.value;
          const baselineActions = readWorkbookActions(liveXml);
          if (baselineActions.isErr()) return baselineActions.error.toErr();
          // Size guards compare the retained document: the removed definition can be large.
          // The apply still uses the original live document for its stale-state check.
          let xmlWithoutSelectedAction = liveXml;
          let originalAction: WorkbookAction | undefined;
          if (input.operation !== 'create') {
            const removed = removeWorkbookAction(liveXml, input.actionName!);
            if (removed.isErr()) return removed.error.toErr();
            xmlWithoutSelectedAction = removed.value.xml;
            originalAction = removed.value.action;
            if (input.operation === 'delete') {
              const validation = validateWorkbookDocumentApply(
                xmlWithoutSelectedAction,
                xmlWithoutSelectedAction,
              );
              if (!validation.ok) return new ArgsValidationError(validation.message).toErr();
              const remainingNames = baselineActions.value
                .filter((action) => action.name !== input.actionName)
                .map((action) => action.name);
              const outcome = await applyAndVerify({
                xml: xmlWithoutSelectedAction,
                baselineXml: liveXml,
                settled: (xml) => {
                  const actions = readWorkbookActions(xml);
                  return actions.isOk() && actionNamesMatch(actions.value, remainingNames);
                },
                executor,
                signal: extra.signal,
              });
              if (outcome.status === 'failed') return outcome.error.toErr();
              if (outcome.status === 'not-applied') {
                const appendError = appendedActionsError(
                  outcome.workbookXml,
                  baselineActions.value,
                );
                if (appendError) return appendError.toErr();
                return new XmlModificationError(
                  'action deletion did not survive readback, or other action identities changed; this requires Desktop support for replacing workbook actions',
                ).toErr();
              }
              return new Ok({
                operation: 'delete' as const,
                actionName: input.actionName,
                caption: removed.value.action.caption,
              });
            }
          }

          const { caption, activation } = input;
          const sheetRefs = [...listWorksheetRefs(liveXml), ...listDashboardRefs(liveXml)];
          const sheetName = (sheetId: string): string => {
            const trimmed = sheetId.trim();
            return sheetRefs.find((sheet) => sheet.id === trimmed)?.name ?? trimmed;
          };
          const effectiveSourceSheet = sheetName(input.sourceWorksheetId);
          const effectiveSourceDashboard =
            input.mode === 'url' || input.mode === 'filter' || input.mode === 'highlight'
              ? sheetName(input.sourceDashboardId)
              : '';
          const hasSourceWorksheet = effectiveSourceSheet.length > 0;
          const hasSourceDashboard = effectiveSourceDashboard.length > 0;
          const effectiveTargetSheet =
            input.mode === 'filter' || input.mode === 'highlight'
              ? sheetName(input.targetSheetId)
              : '';
          const effectiveExcludedSourceSheets =
            input.mode === 'url' || input.mode === 'filter' || input.mode === 'highlight'
              ? input.excludeSourceSheetIds.map(sheetName)
              : [];
          const effectiveExcludedTargetSheets =
            input.mode === 'filter' || input.mode === 'highlight'
              ? input.excludeTargetSheetIds.map(sheetName)
              : [];
          const sheetIdOf = (name: string): string | undefined =>
            sheetRefs.find((sheet) => sheet.name === name)?.id;
          const sheetIdsOf = (names: string[]): string[] =>
            names.flatMap((name) => sheetIdOf(name) ?? []);
          const sheetScope = (targetSheetName: string): ActionSheetScope => ({
            targetSheetId: sheetIdOf(targetSheetName),
            targetSheetName,
            sourceWorksheetId: sheetIdOf(effectiveSourceSheet),
            sourceWorksheetName: effectiveSourceSheet,
            sourceDashboardId: sheetIdOf(effectiveSourceDashboard),
            sourceDashboardName: effectiveSourceDashboard,
            excludeSourceSheetIds: sheetIdsOf(effectiveExcludedSourceSheets),
            excludeSourceSheetNames: effectiveExcludedSourceSheets,
            excludeTargetSheetIds: sheetIdsOf(effectiveExcludedTargetSheets),
            excludeTargetSheetNames: effectiveExcludedTargetSheets,
          });

          const actionsBlock = workbookActionsBlock(xmlWithoutSelectedAction);
          if (actionsBlock.isErr()) return actionsBlock.error.toErr();
          if (actionsBlock.value === null && baselineActions.value.length > 0) {
            return new XmlModificationError(
              "cannot add the action: the workbook's <actions> block is not where the schema puts it, right before <worksheets>",
            ).toErr();
          }
          const workbookActionsXml = actionsBlock.value?.body ?? '';
          if (hasActionCaption(workbookActionsXml, caption)) {
            return new ArgsValidationError(
              'caption collision — pick a new caption or edit the existing action',
            ).toErr();
          }

          // parameter mode needs a source field and an existing target parameter. Both errors
          // enumerate what the workbook offers, mirroring set mode's "Available sets".
          let resolvedTargetParameter = '';
          let effectiveAggregation = 'attr';
          // raw value echoed in the receipt; encoded value is emitted into the XML
          let effectiveClearValue: string | undefined;
          let encodedClearValue: string | undefined;
          if (input.mode === 'parameter') {
            const { sourceField, targetParameter } = input;
            effectiveAggregation = input.sourceFieldAggregation ?? 'attr';
            effectiveClearValue = input.clearValue;
            // Reject empty/whitespace as well as undefined: renderParameterAction omits the
            // source-field param when it is blank and readback only checks the target survived,
            // so a blank sourceField would apply a no-op action and report success.
            if (sourceField === undefined || sourceField.trim().length === 0) {
              return new ArgsValidationError(
                `sourceField is required in parameter mode. Available fields: ${formatAvailableFields(liveXml)}`,
              ).toErr();
            }
            if (targetParameter === undefined || targetParameter.trim().length === 0) {
              return new ArgsValidationError(
                `targetParameter is required in parameter mode. Available parameters: ${formatAvailableParameters(liveXml)}`,
              ).toErr();
            }
            const qualifiedTarget = /^\[(.+)\]\.\[(.+)\]$/.exec(targetParameter.trim());
            if (qualifiedTarget === null) {
              return new ArgsValidationError(
                `targetParameter must be fully qualified like [Parameters].[X]; unqualified targets can cause a blocking Tableau modal. Available parameters: ${formatAvailableParameters(liveXml)}`,
              ).toErr();
            }
            // The target parameter must already exist: Tableau persists an action pointing at a
            // phantom parameter, and readback only checks the target survived, so it can never
            // fire. Match on internal name OR caption, as resolveTargetSet does — a parameter's
            // internal <column name> ([Parameter N]) is independent of its display caption, so a
            // caller naming it by the caption in the Parameters pane must still resolve. Emit the
            // resolved INTERNAL token; Tableau resolves actions against the internal name only, so
            // the raw caption would serialize an unresolvable [Parameters].[Caption].
            const requestedParameter = normalizeReferenceToken(qualifiedTarget[2]);
            const matchedParameter =
              normalizeReferenceToken(qualifiedTarget[1]) === 'Parameters'
                ? findWorkbookParameters(liveXml).find(
                    (parameter) =>
                      normalizeReferenceToken(parameter.name) === requestedParameter ||
                      (parameter.caption !== undefined &&
                        normalizeReferenceToken(parameter.caption) === requestedParameter),
                  )
                : undefined;
            if (matchedParameter === undefined) {
              return new ArgsValidationError(
                `targetParameter "${targetParameter.trim()}" was not found. Available parameters: ${formatAvailableParameters(liveXml)}`,
              ).toErr();
            }
            const resolvedClear = resolveClearOption(
              input.onClear,
              matchedParameter.datatype,
              effectiveClearValue,
            );
            if (resolvedClear.isErr()) {
              return resolvedClear.error.toErr();
            }
            encodedClearValue = resolvedClear.value;
            resolvedTargetParameter = `[Parameters].${bracketToken(matchedParameter.name)}`;
          }

          const worksheetNames = findElementNames(liveXml, 'worksheets', 'worksheet');
          const dashboardNames = findElementNames(liveXml, 'dashboards', 'dashboard');
          // parameter and set modes drive off a single required source worksheet. A name that
          // isn't a real worksheet persists as a source the action can never fire from, so reject
          // it and enumerate the worksheets.
          if (input.mode === 'parameter' || input.mode === 'set') {
            if (!worksheetNames.has(effectiveSourceSheet)) {
              return new ArgsValidationError(
                `sourceWorksheetId "${effectiveSourceSheet}" was not found. Available worksheets: ${formatSheetChoices(worksheetNames, sheetRefs)}`,
              ).toErr();
            }
          }
          if (input.mode === 'url' || input.mode === 'filter' || input.mode === 'highlight') {
            // Worksheet, dashboard, and story names share one namespace, so a source name
            // is unambiguously one kind. Emitting <source worksheet='<dashboard>'> (a
            // dashboard name in the worksheet slot) persists cleanly but makes Tableau raise
            // an internal error when the action is later opened for editing, because it then
            // resolves that name as a worksheet and finds a dashboard instead. Reject the
            // miscategorized source up front and steer the caller to the correct slot.
            if (effectiveSourceSheet.length > 0 && dashboardNames.has(effectiveSourceSheet)) {
              return new ArgsValidationError(
                `'${effectiveSourceSheet}' is a dashboard, not a worksheet. Pass its id as sourceDashboardId and omit sourceWorksheetId (or set sourceWorksheetId to a worksheet inside the dashboard) so the action is scoped to the dashboard.`,
              ).toErr();
            }
            if (
              effectiveSourceDashboard.length > 0 &&
              worksheetNames.has(effectiveSourceDashboard)
            ) {
              return new ArgsValidationError(
                `'${effectiveSourceDashboard}' is a worksheet, not a dashboard. Pass its id as sourceWorksheetId instead.`,
              ).toErr();
            }
          }
          if (input.mode === 'filter' || input.mode === 'highlight') {
            if (effectiveSourceSheet.length > 0 && !worksheetNames.has(effectiveSourceSheet)) {
              return new ArgsValidationError(
                `sourceWorksheetId "${effectiveSourceSheet}" was not found. Available worksheets: ${formatSheetChoices(worksheetNames, sheetRefs)}`,
              ).toErr();
            }
            if (
              effectiveSourceDashboard.length > 0 &&
              !dashboardNames.has(effectiveSourceDashboard)
            ) {
              return new ArgsValidationError(
                `sourceDashboardId "${effectiveSourceDashboard}" was not found. Available dashboards: ${formatSheetChoices(dashboardNames, sheetRefs)}`,
              ).toErr();
            }

            // Verify that the source worksheet is on the source dashboard. A dashboard that
            // declares no worksheet zones leaves membership uninspectable, so reject rather than
            // emit a combined source whose worksheet may not be on the dashboard.
            if (hasSourceWorksheet && hasSourceDashboard) {
              const sourceZoneNames = findDashboardZoneNames(liveXml, effectiveSourceDashboard);
              if (sourceZoneNames === undefined) {
                return new ArgsValidationError(
                  `dashboard "${effectiveSourceDashboard}" has no zones but worksheet "${effectiveSourceSheet}" was passed as sourceWorksheetId.`,
                ).toErr();
              }
              const members = [...sourceZoneNames].filter((name) => worksheetNames.has(name));
              if (!members.includes(effectiveSourceSheet)) {
                return new ArgsValidationError(
                  `worksheet "${effectiveSourceSheet}" is not on dashboard "${effectiveSourceDashboard}". Worksheets on "${effectiveSourceDashboard}": ${formatSheetChoices(members, sheetRefs)}. Pass a worksheet that is on the dashboard, or omit sourceDashboardId to scope the action to the worksheet.`,
                ).toErr();
              }
            }

            const trimmedTarget = effectiveTargetSheet;
            if (!worksheetNames.has(trimmedTarget) && !dashboardNames.has(trimmedTarget)) {
              return new ArgsValidationError(
                `targetSheetId "${trimmedTarget}" was not found. Available sheets: ${formatSheetChoices([...worksheetNames, ...dashboardNames], sheetRefs)}`,
              ).toErr();
            }

            const excludedSourceSheetsResult = validateExcludedSheets(
              liveXml,
              worksheetNames,
              sheetRefs,
              effectiveSourceDashboard,
              effectiveExcludedSourceSheets,
              'Source must be a dashboard when there are excluded source sheets',
            );
            if (excludedSourceSheetsResult !== undefined) {
              return excludedSourceSheetsResult.toErr();
            }

            const excludedTargetSheetsResult = validateExcludedSheets(
              liveXml,
              worksheetNames,
              sheetRefs,
              effectiveTargetSheet,
              effectiveExcludedTargetSheets,
              'Target must be a dashboard when there are excluded target sheets',
            );
            if (excludedTargetSheetsResult !== undefined) {
              return excludedTargetSheetsResult.toErr();
            }
          }

          let highlightAction: HighlightAction | undefined;
          if (input.mode === 'highlight') {
            const fieldsResult = resolveHighlightFields(
              liveXml,
              input.highlightFields,
              input.datasourceId,
            );
            if (fieldsResult.isErr()) return fieldsResult.error.toErr();
            highlightAction = {
              target: effectiveTargetSheet,
              sourceWorksheet: effectiveSourceSheet,
              sourceDashboard: effectiveSourceDashboard,
              sourceExcludeSheets: effectiveExcludedSourceSheets,
              targetExcludeSheets: effectiveExcludedTargetSheets,
              activation,
              autoClear: input.clearSelection === 'show-all',
              fieldCaptions: fieldsResult.value,
              specialFields:
                input.highlightFields === undefined
                  ? input.highlightBy === 'dates-and-times'
                    ? 'date-time'
                    : 'all'
                  : undefined,
            };
            if (hasHighlightAction(workbookActionsXml, highlightAction)) {
              return new ArgsValidationError(
                'an identical highlight action (same source, target, fields, and behavior) already exists',
              ).toErr();
            }
          }

          let filterDependencies:
            { datasourceName: string; datasourceXml: string; columnsXml: string[] } | undefined;
          let targetDatasource: DatasourceElement | undefined;
          let resolvedFields: ResolvedFilterField[] | undefined;
          let filterLinkExpression: string | undefined;
          let filterAction: FilterAction | undefined;
          if (
            input.mode === 'filter' &&
            (input.filterFields ?? []).some((field) => field.trim().length > 0)
          ) {
            const datasourceResult = selectTargetDatasource(liveXml, input.datasourceId);
            if (datasourceResult.isErr()) {
              return datasourceResult.error.toErr();
            }
            targetDatasource = datasourceResult.value;
            const fieldsResult = resolveFilterFields(
              liveXml,
              targetDatasource.name,
              input.filterFields ?? [],
            );
            if (fieldsResult.isErr()) {
              return fieldsResult.error.toErr();
            }
            resolvedFields = fieldsResult.value;
            filterLinkExpression = buildTslExpression(
              effectiveTargetSheet,
              targetDatasource.name,
              resolvedFields.map((field) => field.columnName),
            );
            filterDependencies = {
              datasourceName: targetDatasource.name,
              datasourceXml: renderActionDatasource(targetDatasource),
              columnsXml: resolvedFields.map((field) => renderDependencyColumn(field)),
            };
          }
          if (input.mode === 'filter') {
            filterAction = {
              target: effectiveTargetSheet,
              sourceWorksheet: effectiveSourceSheet,
              sourceDashboard: effectiveSourceDashboard,
              sourceExcludeSheets: effectiveExcludedSourceSheets,
              activation,
              autoClear: input.clearSelection !== 'do-nothing',
              targetExcludeSheets:
                effectiveExcludedTargetSheets.length > 0
                  ? effectiveExcludedTargetSheets.join(',')
                  : undefined,
              onEmpty: input.clearSelection === 'exclude-all',
              singleSelect: input.singleSelect === true,
              linkExpression: filterLinkExpression,
            };
          }

          if (
            input.mode === 'filter' &&
            hasFilterActionDuplicate(workbookActionsXml, filterAction!)
          ) {
            return new ArgsValidationError(
              'an identical filter action (same source, target, fields, and behavior) already exists',
            ).toErr();
          }

          const actionName =
            input.operation === 'edit' ? input.actionName! : nextActionName(liveXml);
          let target: string;
          let actionXml: string;
          if (input.mode === 'set') {
            const targetResult = resolveTargetSet(liveXml, input.targetSet, input.datasourceId);
            if (targetResult.isErr()) {
              return targetResult.error.toErr();
            }
            target = targetResult.value;
            actionXml = renderSetAction({
              caption,
              actionName,
              sourceWorksheet: effectiveSourceSheet,
              targetSet: target,
              setMembership: input.setMembership,
              clearSelection: input.clearSelection,
              singleSelect: input.singleSelect,
              activation,
            });
          } else if (input.mode === 'url') {
            target = input.url.trim();
            actionXml = renderUrlAction({
              caption,
              actionName,
              sourceWorksheet: effectiveSourceSheet,
              sourceDashboard: effectiveSourceDashboard,
              excludeSourceSheets: effectiveExcludedSourceSheets,
              url: target,
              urlTarget: input.urlTarget ?? 'default-zone-or-browser',
              zoneId: input.zoneId?.trim() ?? '',
              urlEncode: input.urlEncode ?? false,
              activation,
            });
          } else if (input.mode === 'filter') {
            target = filterAction!.target;
            actionXml = renderFilterAction(caption, actionName, filterAction!);
          } else if (input.mode === 'highlight') {
            target = highlightAction!.target;
            actionXml = renderHighlightAction(caption, actionName, highlightAction!);
          } else {
            // Emit the internal token resolved during the existence check, so a caption argument
            // serializes as the [Parameters].[Parameter N] Tableau can resolve. Readback compares
            // against this same `target`.
            target = resolvedTargetParameter;
            actionXml = renderParameterAction({
              caption,
              actionName,
              sourceWorksheet: effectiveSourceSheet,
              sourceField: input.sourceField ?? '',
              targetParameter: target,
              activation,
              aggregation: effectiveAggregation,
              encodedClearValue,
            });
          }
          // Enabled state isn't an authoring option; editing must retain it.
          if (originalAction?.enabled === false) {
            actionXml = actionXml.replace(/^<([\w-]+)/, "<$1 enabled='false'");
          }
          if (
            input.mode === 'url' &&
            hasUrlActionDuplicate(baselineActions.value, actionName, actionXml, target)
          ) {
            return new ArgsValidationError(
              'an identical URL action (same source, URL, and behavior) already exists',
            ).toErr();
          }
          const editResult = spliceActionIntoWorkbook(
            xmlWithoutSelectedAction,
            actionXml,
            filterDependencies,
          );
          if (editResult.isErr()) {
            return editResult.error.toErr();
          }
          const editedXml = editResult.value;

          const validation = validateWorkbookDocumentApply(editedXml, xmlWithoutSelectedAction);
          if (!validation.ok) {
            return new ArgsValidationError(validation.message).toErr();
          }

          const targetParamLanded = (xml: string): boolean => {
            const actions = readWorkbookActions(xml);
            const expectedNames = baselineActions.value.map((action) => action.name);
            if (input.operation === 'create') expectedNames.push(actionName);
            if (actions.isErr() || !actionNamesMatch(actions.value, expectedNames)) return false;
            const selected = actions.value.find((action) => action.name === actionName);
            if (selected === undefined) return false;
            const actionReadback = selected.xml;
            if (input.operation === 'edit' && !editedActionSettingsMatch(actionReadback, actionXml))
              return false;
            if (input.mode === 'highlight') {
              return hasHighlightAction(actionReadback, highlightAction!, caption);
            }
            if (input.mode === 'set') {
              return hasActionWithTargetParam(
                actionReadback,
                'edit-group-action',
                caption,
                'target-group',
                target,
              );
            }
            if (input.mode === 'url') {
              return hasUrlActionWithLink(actionReadback, caption, target);
            }
            if (input.mode === 'filter') {
              // Verify every semantic renderFilterAction serialized, not just the target, so the
              // receipt does not report a dropped setting as applied. Same object we authored from.
              // For a specific-field filter also confirm the sibling <datasources>/
              // <datasource-dependencies> survived — without them the <link> resolves no fields.
              return (
                hasFilterAction(actionReadback, caption, filterAction!) &&
                hasFilterDependencies(xml, filterDependencies)
              );
            }
            // Verify the target survived AND that the aggregation and clear behavior we authored
            // round-tripped intact — a dropped <agg-type>/<clear-option> must fail readback.
            return (
              hasActionWithTargetParam(
                actionReadback,
                'edit-parameter-action',
                caption,
                'target-parameter',
                target,
              ) &&
              hasParameterActionSettings(
                actionReadback,
                caption,
                effectiveAggregation,
                encodedClearValue,
              )
            );
          };
          const outcome = await applyAndVerify({
            xml: editedXml,
            baselineXml: liveXml,
            settled: targetParamLanded,
            executor,
            signal: extra.signal,
          });
          if (outcome.status === 'failed') {
            return outcome.error.toErr();
          }
          if (outcome.status === 'not-applied') {
            if (input.operation === 'edit' && originalAction !== undefined) {
              const appendError = appendedActionsError(outcome.workbookXml, baselineActions.value);
              if (appendError) return appendError.toErr();
              const recoveryError = editRecoveryError(outcome.workbookXml, originalAction);
              if (recoveryError) return recoveryError.toErr();
            }
            return new XmlModificationError(
              input.mode === 'set'
                ? 'action applied but the target-group param did not survive readback'
                : input.mode === 'url'
                  ? 'action applied but the <link> URL did not survive readback (it may have been dropped or rewritten as a command action)'
                  : input.mode === 'highlight'
                    ? 'action applied but did not survive readback with the requested highlight semantics (brush target, fields, source scope, activation, clearing behavior, or exclusions changed)'
                    : input.mode === 'filter'
                      ? 'action applied but did not survive readback with the requested filter semantics (the tsl-filter target/link, source scope, activation, clearing behavior, exclusions, single-select, or the field datasource/dependency declarations may have been dropped or rewritten)'
                      : 'action applied but the target-parameter param did not survive readback',
            ).toErr();
          }

          if (input.mode === 'set') {
            return new Ok({
              actionName,
              caption,
              mode: input.mode,
              target,
              targetSet: target,
              hint: 'readback verified the qualified target set; the source sheet must expose marks that can drive the action',
            });
          }
          if (input.mode === 'url') {
            return new Ok({
              actionName,
              caption,
              mode: input.mode,
              target,
              url: target,
              hint: 'readback verified the <link> URL action; the source sheet/dashboard must expose marks that drive the action, and any <[Field]> references must resolve on the source view',
            });
          }
          if (input.mode === 'highlight') {
            return new Ok({
              actionName,
              caption,
              mode: input.mode,
              target,
              ...sheetScope(target),
              activation,
              clearSelection: input.clearSelection,
              highlightFields: highlightAction!.fieldCaptions,
              highlightBy:
                input.highlightFields === undefined
                  ? (input.highlightBy ?? 'all-fields')
                  : 'selected-fields',
              hint:
                `readback verified the brush action targeting '${target}'; matching fields must be present in the source and target views. Test the requested click, hover, or tooltip menu interaction to confirm highlighting.` +
                (worksheetNames.has(target)
                  ? ' This targets the standalone worksheet. To highlight its dashboard instance, target the dashboard and exclude the other sheets.'
                  : ''),
            });
          }
          if (input.mode === 'filter') {
            const sourceWarning =
              hasSourceWorksheet &&
              !hasSourceDashboard &&
              worksheetNames.has(target) &&
              target !== effectiveSourceSheet
                ? standaloneSourceWarning(liveXml, sheetRefs, effectiveSourceSheet, target)
                : '';
            const hint = `readback verified the tsl-filter action targeting '${target}'; source scoped to ${[
              hasSourceWorksheet ? `worksheet '${effectiveSourceSheet}'` : '',
              hasSourceDashboard ? `dashboard '${effectiveSourceDashboard}'` : '',
            ]
              .filter(Boolean)
              .join(
                ' on ',
              )}; Tableau generates the sheet_link group column on the target datasource(s) when the action runs, and the source view must expose marks that drive the filter${sourceWarning}`;
            return new Ok({
              actionName,
              caption,
              mode: input.mode,
              target,
              ...sheetScope(target),
              specificFields: {
                datasourceName: targetDatasource?.name,
                columnNames: resolvedFields?.map((field) => field.columnName) ?? [],
              },
              clearSelection: input.clearSelection,
              singleSelect: input.singleSelect === true,
              activation,
              hint,
            });
          }
          return new Ok({
            actionName,
            caption,
            mode: input.mode,
            target,
            targetParameter: target,
            sourceFieldAggregation: effectiveAggregation,
            onClear: encodedClearValue === undefined ? 'keep-current' : 'set-value',
            clearValue: encodedClearValue === undefined ? undefined : effectiveClearValue,
            hint: 'the source sheet must expose the source field; the target parameter must already exist (author it at open time)',
          });
        },
      });
    },
  });

  return tool;
};

// Live-verified: a worksheet-only source does not fire when the user clicks that sheet on a dashboard.
function standaloneSourceWarning(
  xml: string,
  sheetRefs: SheetRef[],
  sourceSheet: string,
  targetSheet: string,
): string {
  const dashboardsStart = xml.indexOf('<dashboards>');
  if (dashboardsStart === -1) return '';
  const dashboardsEnd = xml.indexOf('</dashboards>', dashboardsStart);
  const dashboardsBlock = xml.slice(
    dashboardsStart,
    dashboardsEnd === -1 ? xml.length : dashboardsEnd,
  );
  const shared: string[] = [];
  for (const match of dashboardsBlock.matchAll(/<dashboard(?=\s)[^>]*>/g)) {
    if (getAttr(match[0], 'type') === 'storyboard') continue;
    const name = unescapeXml(getAttr(match[0], 'name') ?? '');
    const zoneNames = findDashboardZoneNames(xml, name);
    if (zoneNames?.has(sourceSheet) && zoneNames.has(targetSheet)) shared.push(name);
  }
  if (shared.length === 0) return '';
  const listed =
    shared
      .slice(0, 3)
      .map((name) => {
        const id = sheetRefs.find((sheet) => sheet.name === name)?.id;
        return id === undefined ? `'${name}'` : `'${name}' (${id})`;
      })
      .join(', ') + (shared.length > 3 ? ` and ${shared.length - 3} more` : '');
  const reason = `won't run this action because its source is the standalone sheet '${sourceSheet}'`;
  return shared.length === 1
    ? `. Clicks on dashboard ${listed} ${reason}. To run it from ${listed}, resend the full action with its id as sourceDashboardId.`
    : `. Clicks on dashboards ${listed} ${reason}. To run it from one, resend the full action with that dashboard's id as sourceDashboardId.`;
}

type SheetRef = { id: string; name: string };

function formatSheetChoices(names: Iterable<string>, sheetRefs: SheetRef[]): string {
  const choices = [...names].map((name) => {
    const id = sheetRefs.find((sheet) => sheet.name === name)?.id;
    return id === undefined ? name : `${name} (${id})`;
  });
  return choices.length > 0 ? choices.join(', ') : 'none';
}

function validateExcludedSheets(
  liveXml: string,
  worksheetNames: Set<string>,
  sheetRefs: SheetRef[],
  dashboardName: string,
  excludedSheets: string[],
  message: string,
): ArgsValidationError | undefined {
  if (excludedSheets.length === 0) {
    return undefined;
  }
  // Verify that the dashboard name is actually a dashboard.
  if (worksheetNames.has(dashboardName)) {
    return new ArgsValidationError(
      `'${dashboardName}' is a worksheet, not a dashboard. ${message}`,
    );
  }
  // An exclusion can only drop a worksheet zone from the dashboard, so verify the dashboard has worksheet zones
  const zoneNames = findDashboardZoneNames(liveXml, dashboardName);
  const members =
    zoneNames === undefined ? [] : [...zoneNames].filter((name) => worksheetNames.has(name));
  if (members.length === 0) {
    return new ArgsValidationError(
      `dashboard "${dashboardName}" has no worksheet zones, so there are no sheets to exclude. ${message}`,
    );
  }
  // Verify every excluded sheet is a worksheet on the dashboard.
  const invalidExcludedSheets = excludedSheets.filter((name) => !members.includes(name));
  if (invalidExcludedSheets.length > 0) {
    const invalidSheetList =
      invalidExcludedSheets.length > 1
        ? `excluded sheets ${invalidExcludedSheets.join(', ')} are`
        : `excluded sheet ${invalidExcludedSheets[0]} is`;
    return new ArgsValidationError(
      `${invalidSheetList} not on dashboard "${dashboardName}". Worksheets on "${dashboardName}": ${formatSheetChoices(members, sheetRefs)}. ${message}`,
    );
  }
  return undefined;
}

function hasActionCaption(xml: string, caption: string): boolean {
  return [...xml.matchAll(/<(?:action|edit-parameter-action|edit-group-action)\b[^>]*>/g)].some(
    (match) => unescapeXml(getAttr(match[0], 'caption') ?? '') === caption,
  );
}

function hasActionWithTargetParam(
  xml: string,
  elementName: 'edit-group-action' | 'edit-parameter-action',
  caption: string,
  paramName: 'target-group' | 'target-parameter',
  target: string,
): boolean {
  const actionPattern = new RegExp(`<${elementName}\\b[^>]*>[\\s\\S]*?</${elementName}>`, 'g');
  return [...xml.matchAll(actionPattern)].some((actionMatch) => {
    const actionXml = actionMatch[0];
    const openingTag = actionXml.match(new RegExp(`^<${elementName}\\b[^>]*>`))?.[0];
    if (openingTag === undefined || unescapeXml(getAttr(openingTag, 'caption') ?? '') !== caption) {
      return false;
    }
    return [...actionXml.matchAll(/<param\b[^>]*>/g)].some(
      (paramMatch) =>
        getAttr(paramMatch[0], 'name') === paramName &&
        unescapeXml(getAttr(paramMatch[0], 'value') ?? '') === target,
    );
  });
}

// Confirm the parameter action carrying `caption` kept the source-field aggregation and
// clear-selection behavior the tool authored. Tableau can silently drop or rewrite either child
// on the document round-trip, so the receipt must not report a dropped setting as applied.
function hasParameterActionSettings(
  xml: string,
  caption: string,
  aggregation: string,
  encodedClearValue: string | undefined,
): boolean {
  const actionPattern = /<edit-parameter-action\b[^>]*>[\s\S]*?<\/edit-parameter-action>/g;
  return [...xml.matchAll(actionPattern)].some((actionMatch) => {
    const actionXml = actionMatch[0];
    const openingTag = actionXml.match(/^<edit-parameter-action\b[^>]*>/)?.[0];
    if (openingTag === undefined || unescapeXml(getAttr(openingTag, 'caption') ?? '') !== caption) {
      return false;
    }
    const aggTag = actionXml.match(/<agg-type\b[^>]*>/)?.[0];
    const aggMatches = aggTag !== undefined && getAttr(aggTag, 'type') === aggregation;
    const clearTag = actionXml.match(/<clear-option\b[^>]*>/)?.[0];
    if (clearTag === undefined) {
      return false;
    }
    // Assert only the clear-option TYPE, never its value. The type is author-controlled
    // (do-nothing vs assign-fixed-value); the value is Desktop-owned. Field-observed: for
    // type='do-nothing' Desktop discards the emitted value='s:LROOT:' and stamps the target
    // parameter's own default in the param's datatype encoding (e.g. 'i:1' for an integer param),
    // so demanding the emitted value round-trip made every default apply falsely fail readback.
    const expectedClearType = encodedClearValue === undefined ? 'do-nothing' : 'assign-fixed-value';
    const clearMatches = getAttr(clearTag, 'type') === expectedClearType;
    return aggMatches && clearMatches;
  });
}

function nextActionName(xml: string): string {
  const used = new Set(
    [...xml.matchAll(/\bname=(['"])\[Action(\d+)[^\]]*\]\1/g)].map((match) => Number(match[2])),
  );
  let n = 1;
  while (used.has(n)) {
    n += 1;
  }
  return `[Action${n}]`;
}

// Emit <source> attributes type-first (type, worksheet, dashboard)
function renderSourceAttrs(sourceWorksheet: string, sourceDashboard: string): string {
  return (
    " type='sheet'" +
    (sourceWorksheet.length > 0 ? ` worksheet='${escapeXml(sourceWorksheet)}'` : '') +
    (sourceDashboard.length > 0 ? ` dashboard='${escapeXml(sourceDashboard)}'` : '')
  );
}

// Serialize the whole <source> element. Source-sheet opt-outs (<exclude-sheet> children) narrow
// which sheets on a dashboard source fire the action; they open/close the element, otherwise it
// self-closes. Shared by url, filter, and highlight modes.
function renderSourceElement(
  sourceWorksheet: string,
  sourceDashboard: string,
  excludeSourceSheets: string[],
): string {
  const attrs = renderSourceAttrs(sourceWorksheet, sourceDashboard);
  const excludeChildren = excludeSourceSheets
    .filter((sheet) => sheet.length > 0)
    .map((sheet) => `<exclude-sheet name='${escapeXml(sheet)}' />`)
    .join('');
  return excludeChildren.length > 0
    ? `<source${attrs}>${excludeChildren}</source>`
    : `<source${attrs} />`;
}

// Serializes the <activation> element uniformly for every action type:
// click ('on-select') and hover ('on-hover') write a type attribute; the tooltip-menu trigger
// ('on-menu') writes none. auto-clear resets filter/highlight state when set.
function renderActivation(activation: z.infer<typeof activationSchema>, autoClear = false): string {
  const autoClearAttr = autoClear ? " auto-clear='true'" : '';
  const typeAttr = activation === 'on-menu' ? '' : ` type='${activation}'`;
  return `<activation${autoClearAttr}${typeAttr} />`;
}

// Encode a fixed clear value into the datatype-prefixed form Tableau writes in
// <clear-option value='...'> (only string carries LROOT). readback checks the clear-option type,
// not its value, so a wrong encoding is silently rewritten and never caught — this strict per-datatype
// validation is the only correctness guarantee. datetime is rejected rather than guessed.
export function encodeClearValue(
  datatype: string | undefined,
  rawValue: string,
): Result<string, ArgsValidationError> {
  if (datatype === undefined || datatype === 'string') {
    return new Ok(`s:LROOT:${rawValue}`);
  }
  const value = rawValue.trim();
  if (datatype === 'integer') {
    if (!/^-?\d+$/.test(value)) {
      return new ArgsValidationError(
        `clearValue "${rawValue}" is not a valid integer for an integer parameter.`,
      ).toErr();
    }
    return new Ok(`i:${value}`);
  }
  if (datatype === 'real') {
    if (!/^-?\d+(\.\d+)?$/.test(value)) {
      return new ArgsValidationError(
        `clearValue "${rawValue}" is not a valid real number for a real parameter.`,
      ).toErr();
    }
    // r:<precision>:<scale>:<value> — scale = digits after '.', precision = total digit count.
    const digits = value.replace(/[^\d]/g, '');
    const dotIndex = value.indexOf('.');
    const scale = dotIndex === -1 ? 0 : value.length - dotIndex - 1;
    const precision = digits.length;
    return new Ok(`r:${precision}:${scale}:${value}`);
  }
  if (datatype === 'boolean') {
    const lowered = value.toLowerCase();
    if (lowered !== 'true' && lowered !== 'false') {
      return new ArgsValidationError(
        `clearValue "${rawValue}" is not a valid boolean (use true or false) for a boolean parameter.`,
      ).toErr();
    }
    return new Ok(`b:${lowered}`);
  }
  if (datatype === 'date') {
    if (!isIsoDate(value)) {
      return new ArgsValidationError(
        `clearValue "${rawValue}" is not a valid ISO date (YYYY-MM-DD) for a date parameter.`,
      ).toErr();
    }
    return new Ok(`d:${value}`);
  }

  return new ArgsValidationError(
    `clearValue is not supported for ${datatype} parameters. Use onClear=keep-current to leave the parameter unchanged on clear.`,
  ).toErr();
}

// Decide the clear-option, mirroring Desktop's two "Clearing the selection will" radios: undefined
// for keep-current, the datatype-encoded value for set-value. When onClear is absent, a blank
// clearValue infers keep-current and a non-blank one set-value (back-compat).
export function resolveClearOption(
  onClear: z.infer<typeof onClearSchema> | undefined,
  datatype: string | undefined,
  clearValue: string | undefined,
): Result<string | undefined, ArgsValidationError> {
  if (onClear === 'set-value' && clearValue === undefined) {
    return new ArgsValidationError(
      'onClear=set-value requires clearValue. Pass an explicit empty string to reset a string parameter to empty.',
    ).toErr();
  }
  const raw = clearValue ?? '';
  const isString = datatype === undefined || datatype === 'string';
  // strings keep whitespace verbatim (only '' is blank); other datatypes trim before the check
  const isBlank = isString ? raw.length === 0 : raw.trim().length === 0;
  const effectiveOnClear = onClear ?? (isBlank ? 'keep-current' : 'set-value');
  if (effectiveOnClear === 'keep-current') {
    return new Ok(undefined);
  }
  if (isBlank && !isString) {
    return new ArgsValidationError(
      'onClear=set-value needs a clearValue; a non-string parameter has no empty value to set. Provide a value or use onClear=keep-current.',
    ).toErr();
  }
  return encodeClearValue(datatype, raw);
}

function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const [, year, month, day] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d
  );
}

function renderParameterAction({
  caption,
  actionName,
  sourceWorksheet,
  sourceField,
  targetParameter,
  activation,
  aggregation,
  encodedClearValue,
}: {
  caption: string;
  actionName: string;
  sourceWorksheet: string;
  sourceField: string;
  targetParameter: string;
  activation: z.infer<typeof activationSchema>;
  aggregation: string;
  encodedClearValue: string | undefined;
}): string {
  const params: string[] = [];
  if (sourceField.trim().length > 0) {
    params.push(`<param name='source-field' value='${escapeXml(sourceField.trim())}' />`);
  }
  params.push(`<param name='target-parameter' value='${escapeXml(targetParameter.trim())}' />`);
  const aggTypeXml = `<agg-type type='${escapeXml(aggregation)}' />`;
  // undefined keeps the parameter unchanged (do-nothing, Desktop-owned s:LROOT: sentinel);
  // otherwise reset to the already-datatype-encoded value.
  const clearOptionXml =
    encodedClearValue === undefined
      ? "<clear-option type='do-nothing' value='s:LROOT:' />"
      : `<clear-option type='assign-fixed-value' value='${escapeXml(encodedClearValue)}' />`;
  return (
    `<edit-parameter-action caption='${escapeXml(caption)}' name='${escapeXml(actionName)}'>` +
    renderActivation(activation) +
    `<source type='sheet' worksheet='${escapeXml(sourceWorksheet.trim())}' />` +
    aggTypeXml +
    clearOptionXml +
    `<params>${params.join('')}</params>` +
    '</edit-parameter-action>'
  );
}

function resolveTargetSet(
  liveXml: string,
  targetSet: string | undefined,
  datasource?: string,
): Result<string, ArgsValidationError> {
  const datasourceElements = findDatasourceElements(liveXml);
  const allCandidates = datasourceElements.flatMap((element) =>
    findGroupTags(element.xml).flatMap((tag): SetCandidate[] => {
      const name = getAttr(tag, 'name');
      if (name === undefined) {
        return [];
      }
      const caption = getAttr(tag, 'caption');
      return [
        {
          datasourceName: element.name,
          datasourceCaption: element.caption,
          name: unescapeXml(name),
          caption: caption === undefined ? undefined : unescapeXml(caption),
        },
      ];
    }),
  );
  let matchedDatasourceElements = datasourceElements;
  if (datasource !== undefined) {
    const selectedDatasource = selectTargetDatasource(liveXml, datasource);
    if (selectedDatasource.isErr()) return selectedDatasource;
    matchedDatasourceElements = [selectedDatasource.value];
  }
  const matchedDatasourceNames = new Set(matchedDatasourceElements.map((element) => element.name));
  const candidates = allCandidates.filter((candidate) =>
    matchedDatasourceNames.has(candidate.datasourceName),
  );
  const available = formatSetCandidates(candidates);

  if (targetSet === undefined || targetSet.trim().length === 0) {
    return new ArgsValidationError(
      `targetSet is required in set mode. Available sets: ${available}`,
    ).toErr();
  }

  const requested = normalizeReferenceToken(targetSet);
  const matches = candidates.filter(
    (candidate) =>
      normalizeReferenceToken(candidate.name) === requested ||
      (candidate.caption !== undefined && normalizeReferenceToken(candidate.caption) === requested),
  );
  if (matches.length === 0) {
    return new ArgsValidationError(
      `Set "${targetSet}" was not found. Available sets: ${available}`,
    ).toErr();
  }
  if (matches.length > 1) {
    return new ArgsValidationError(
      `Set "${targetSet}" is ambiguous; specify datasourceId. Matches: ${formatSetCandidates(matches)}`,
    ).toErr();
  }

  const match = matches[0];
  return new Ok(`${bracketToken(match.datasourceName)}.${bracketToken(match.name)}`);
}

// Collect the name attributes of every <elementTag> inside the first <blockTag> container,
// e.g. worksheet names in <worksheets>, dashboard names in <dashboards>, or zone names in a
// dashboard's <zones>. Empty set when the container is absent.
function findElementNames(xml: string, blockTag: string, elementTag: string): Set<string> {
  const names = new Set<string>();
  const blockStart = xml.indexOf(`<${blockTag}>`);
  if (blockStart === -1) {
    return names;
  }
  const blockEnd = xml.indexOf(`</${blockTag}>`, blockStart);
  const block = xml.slice(blockStart, blockEnd === -1 ? xml.length : blockEnd);
  const pattern = new RegExp(`<${elementTag}(?=\\s)[^>]*\\bname=(?:'[^']*'|"[^"]*")[^>]*>`, 'g');
  for (const match of block.matchAll(pattern)) {
    const name = getAttr(match[0], 'name');
    if (name !== undefined) {
      names.add(unescapeXml(name));
    }
  }
  return names;
}

// Resolve the zones declared on a dashboard, returning the set of every <zone> name attribute
// inside the dashboard's <zones> block.
function findDashboardZoneNames(xml: string, dashboardName: string): Set<string> | undefined {
  const blockStart = xml.indexOf('<dashboards>');
  if (blockStart === -1) {
    return undefined;
  }
  const blockEnd = xml.indexOf('</dashboards>', blockStart);
  const dashboardsBlock = xml.slice(blockStart, blockEnd === -1 ? xml.length : blockEnd);

  // The (?=\s) lookahead keeps the plural <dashboards> container from matching.
  for (const match of dashboardsBlock.matchAll(/<dashboard(?=\s)[^>]*>/g)) {
    const openTag = match[0];
    if (unescapeXml(getAttr(openTag, 'name') ?? '') !== dashboardName) {
      continue;
    }
    if (openTag.endsWith('/>')) {
      return undefined;
    }
    const contentStart = (match.index ?? 0) + openTag.length;
    const contentEnd = dashboardsBlock.indexOf('</dashboard>', contentStart);
    const content = dashboardsBlock.slice(
      contentStart,
      contentEnd === -1 ? dashboardsBlock.length : contentEnd,
    );
    if (content.indexOf('<zones>') === -1) {
      return undefined;
    }
    return findElementNames(content, 'zones', 'zone');
  }
  return undefined;
}

function findGroupTags(xml: string): string[] {
  return [...xml.matchAll(/<group\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => getAttr(tag, 'user:ui-builder') === 'filter-group');
}

function normalizeReferenceToken(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

function bracketToken(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed : `[${trimmed}]`;
}

function formatSetCandidates(candidates: SetCandidate[]): string {
  if (candidates.length === 0) {
    // The set must be authored before an action can point at it; name that recovery.
    return 'none — author one first with author-set, then retry';
  }
  return candidates
    .map(
      (candidate) =>
        `${candidate.caption ?? candidate.name} (${candidate.name}, datasource ${candidate.datasourceCaption ?? candidate.datasourceName})`,
    )
    .join(', ');
}

// Enumerate the fields a parameter action could read its source value from, for the sourceField
// recovery message. summarizeSchema already excludes the Parameters datasource, so this lists only
// real data fields. Each entry pairs the friendly name with the bracketed column name the caller
// passes as sourceField, e.g. "Profit ([Profit])". "none" when the workbook exposes no fields.
function formatAvailableFields(liveXml: string): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const field of summarizeSchema(liveXml).fields) {
    if (seen.has(field.columnName)) {
      continue;
    }
    seen.add(field.columnName);
    const friendly = field.caption ?? bareName(field.columnName);
    entries.push(`${friendly} (${field.columnName})`);
  }
  return entries.length > 0 ? entries.join(', ') : 'none';
}

// Enumerate the parameters already in the workbook, for the targetParameter recovery message.
// findWorkbookParameters reads the Parameters datasource (the field summary excludes it). Each
// entry pairs the caption with the fully qualified token the caller passes as targetParameter,
// e.g. "p.Period ([Parameters].[Parameter 1])". When the workbook has no parameters yet, the
// target has to be authored before an action can point at it, so name that recovery.
function formatAvailableParameters(liveXml: string): string {
  const entries = findWorkbookParameters(liveXml).map(
    (parameter) =>
      `${parameter.caption ?? parameter.name} ([Parameters].${bracketToken(parameter.name)})`,
  );
  return entries.length > 0
    ? entries.join(', ')
    : 'none — author one first with author-parameter, then retry';
}

function renderSetAction({
  caption,
  actionName,
  sourceWorksheet,
  targetSet,
  setMembership,
  clearSelection,
  singleSelect,
  activation,
}: {
  caption: string;
  actionName: string;
  sourceWorksheet: string;
  targetSet: string;
  setMembership: z.infer<typeof setMembershipSchema>;
  clearSelection: z.infer<typeof clearSelectionSchema>;
  singleSelect: boolean | undefined;
  activation: z.infer<typeof activationSchema>;
}): string {
  const singleSelectXml =
    singleSelect === undefined ? '' : `<single-select value='${singleSelect}' />`;
  return (
    `<edit-group-action caption='${escapeXml(caption)}' name='${escapeXml(actionName)}'>` +
    renderActivation(activation) +
    `<source type='sheet' worksheet='${escapeXml(sourceWorksheet.trim())}' />` +
    singleSelectXml +
    `<add-or-remove-marks value='${setMembership}' />` +
    `<params><param name='selection-clear-set-option' value='${clearSelection}' />` +
    `<param name='target-group' value='${escapeXml(targetSet)}' /></params>` +
    '</edit-group-action>'
  );
}

// A URL action is the legacy <action> tag whose payload is a <link> child (never a
// <command>). Tableau treats the action as a URL action only when a <link> is present
// and its expression is not tsl:-prefixed; a <command> payload is read as a different,
// non-URL action type and does nothing. The URL lives in the <link> expression attribute
// only — an expression attribute on <action> itself makes Tableau drop the action on
// parse. The single <source> carries independently-optional worksheet/dashboard attrs
// (worksheet-only, dashboard-only + <exclude-sheet> opt-outs, or a worksheet scoped
// within a dashboard).
function renderUrlAction({
  caption,
  actionName,
  sourceWorksheet,
  sourceDashboard,
  excludeSourceSheets,
  url,
  urlTarget,
  zoneId,
  urlEncode,
  activation,
}: {
  caption: string;
  actionName: string;
  sourceWorksheet: string;
  sourceDashboard: string;
  excludeSourceSheets: string[];
  url: string;
  urlTarget: z.infer<typeof urlTargetSchema>;
  zoneId: string;
  urlEncode: boolean;
  activation: z.infer<typeof activationSchema>;
}): string {
  const sourceXml = renderSourceElement(sourceWorksheet, sourceDashboard, excludeSourceSheets);

  const urlEscapeAttr = urlEncode ? " url-escape='true'" : '';
  const linkChildren =
    urlTarget === 'browser'
      ? '<url-action-type>browser</url-action-type>'
      : urlTarget === 'specific-zone'
        ? `<url-action-type>specific-zone</url-action-type><url-action-target>${escapeXml(zoneId)}</url-action-target>`
        : '';
  const linkXml =
    linkChildren.length > 0
      ? `<link caption='' expression='${escapeXml(url)}'${urlEscapeAttr}>${linkChildren}</link>`
      : `<link caption='' expression='${escapeXml(url)}'${urlEscapeAttr} />`;

  return (
    `<action caption='${escapeXml(caption)}' name='${escapeXml(actionName)}'>` +
    renderActivation(activation) +
    sourceXml +
    linkXml +
    '</action>'
  );
}

type ResolvedFilterField = {
  columnName: string; // bracketed internal name, e.g. "[Category]"
  datatype: string;
  role: string;
  type: string;
};

// Resolve caller-named filter fields (captions, friendly names, or bracketed names) to their
// internal column name and datatype/role/type via the shared schema source (summarizeSchema).
// A missing field is a blocker that lists the available fields, never a silent all-fields fallback.
function resolveFilterFields(
  liveXml: string,
  datasourceName: string,
  requested: string[],
): Result<ResolvedFilterField[], ArgsValidationError> {
  const fields = summarizeSchema(liveXml).fields.filter(
    (field) => field.datasource === datasourceName,
  );
  const available =
    fields.length > 0
      ? [...new Set(fields.map((field) => field.caption ?? bareName(field.columnName)))].join(', ')
      : 'none';
  const resolved: ResolvedFilterField[] = [];
  for (const raw of requested) {
    const token = normalizeReferenceToken(raw).normalize('NFC');
    // Ignore empty/whitespace-only entries so a raw, untrimmed field list resolves cleanly.
    if (token.length === 0) {
      continue;
    }
    const match = fields.find(
      (field) =>
        field.name.normalize('NFC') === token ||
        (field.caption !== undefined && field.caption.normalize('NFC') === token) ||
        bareName(field.columnName).normalize('NFC') === token,
    );
    if (match === undefined) {
      return new ArgsValidationError(
        `Filter field "${raw}" was not found in datasource ${datasourceName}. Available fields: ${available}`,
      ).toErr();
    }
    resolved.push({
      columnName: match.columnName,
      datatype: match.datatype,
      role: match.role,
      type: match.type,
    });
  }
  return new Ok(resolved);
}

// Percent-encode strings so only RFC 3986 unreserved chars (alnum and - . _ ~)
// stay literal. encodeURIComponent also leaves ! * ' ( ) alone, so encode those too.
function tslUrlEscape(value: string): string {
  return encodeURIComponent(value).replace(
    /[!*'()]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

// Build the raw tsl: sheet-link expression for a specific-field filter.
// Each field adds a clause
// `urlEscape([ds].[field]~s0)=<[ds].[field]~na>`, joined with '&'. The two sides escape differently:
//   left  (~s0): TUrl::URLEscape — every reserved char (including [ ] < > & %) becomes %XX.
//   right (~na): angle-bracket doubling only ('<'->'<<', '>'->'>>') wrapped in one <…>; '&', '%', '~',
//                '[' and ']' stay raw
// The caller XML-escapes the whole result into the <link expression> attribute.
function buildTslExpression(target: string, datasourceName: string, columnNames: string[]): string {
  const clauses = columnNames.map((columnName) => {
    const locator = `[${datasourceName}].${columnName}`;
    const source = `${locator}~na`.replaceAll('<', '<<').replaceAll('>', '>>');
    return `${tslUrlEscape(`${locator}~s0`)}=<${source}>`;
  });
  return `tsl:${tslUrlEscape(target)}?${clauses.join('&')}`;
}

function renderActionDatasource(datasourceElement: DatasourceElement): string {
  const captionAttr =
    datasourceElement.caption !== undefined
      ? `caption='${escapeXml(datasourceElement.caption)}' `
      : '';
  return `<datasource ${captionAttr}name='${escapeXml(datasourceElement.name)}' />`;
}

function renderDependencyColumn(field: ResolvedFilterField): string {
  return (
    `<column datatype='${escapeXml(field.datatype)}' name='${escapeXml(field.columnName)}' ` +
    `role='${escapeXml(field.role)}' type='${escapeXml(field.type)}' />`
  );
}

// A filter action is the legacy <action> tag with a <command command='tsc:tsl-filter'> payload;
// the source's selected marks filter the target. We only author the <action> — Tableau backfills
// the "sheet_link" <group> column on the target datasource at run time.
// Fields come in two shapes (both confirmed against field-observed XML):
//   All Fields (no linkExpression) -> a lone <command> with special-fields='all'.
//   Specific fields (linkExpression set) -> a tsl: <link> of field locators plus a <command> keeping
//     only the target param, with the fields declared in sibling <datasources>/<datasource-dependencies>
//     blocks (see spliceActionIntoWorkbook's deps handling).
function renderFilterAction(caption: string, actionName: string, action: FilterAction): string {
  const activationXml = renderActivation(action.activation, action.autoClear);

  const sourceXml = renderSourceElement(
    action.sourceWorksheet,
    action.sourceDashboard,
    action.sourceExcludeSheets,
  );

  // A specific-field filter carries its resolved field locators in a tsl: <link> that precedes the
  // <command>; an all-fields filter has no link and sets special-fields='all' on the command.
  const linkXml =
    action.linkExpression !== undefined
      ? `<link caption='${escapeXml(caption)}' delimiter=',' escape='\\' expression='${escapeXml(
          action.linkExpression,
        )}' include-null='true' multi-select='true' url-escape='true' />`
      : '';

  const params: string[] = [];
  if (action.targetExcludeSheets !== undefined) {
    params.push(`<param name='exclude' value='${escapeXml(action.targetExcludeSheets)}' />`);
  }
  if (action.onEmpty) {
    params.push("<param name='on-empty' value='none' />");
  }
  if (action.singleSelect) {
    params.push("<param name='single-select' value='' />");
  }
  if (action.linkExpression === undefined) {
    params.push("<param name='special-fields' value='all' />");
  }
  params.push(`<param name='target' value='${escapeXml(action.target)}' />`);

  return (
    `<action caption='${escapeXml(caption)}' name='${escapeXml(actionName)}'>` +
    activationXml +
    sourceXml +
    linkXml +
    `<command command='tsc:tsl-filter'>${params.join('')}</command>` +
    '</action>'
  );
}

// Readback predicate for url mode: the caption-matched legacy <action> must carry a
// <link> whose expression survived AND must have NO <command> child. A <command> payload
// is not recognized as a URL action, so an action that persisted with one is not a
// working URL action.
function hasUrlActionWithLink(xml: string, caption: string, expression: string): boolean {
  return [...xml.matchAll(/<action\b[^>]*>[\s\S]*?<\/action>/g)].some((match) => {
    const block = match[0];
    const openingTag = block.match(/^<action\b[^>]*>/)?.[0];
    if (openingTag === undefined || unescapeXml(getAttr(openingTag, 'caption') ?? '') !== caption) {
      return false;
    }
    if (/<command\b/.test(block)) {
      return false;
    }
    const linkTag = block.match(/<link\b[^>]*>/)?.[0];
    if (linkTag === undefined) {
      return false;
    }
    const linkExpression = getAttr(linkTag, 'expression');
    if (linkExpression === undefined) {
      return false;
    }
    // unescapeXml reverses exactly one escaping pass, so it maps the stored expression
    // back to the caller's raw url only when the action was written cleanly. A
    // double-escaped or otherwise mangled expression unescapes to something that is not
    // the caller's url, so this comparison reports it as not-applied.
    return unescapeXml(linkExpression) === expression;
  });
}

// Reuse readback's semantic checks so distinct URL interactions can share a destination.
function hasUrlActionDuplicate(
  actions: WorkbookAction[],
  actionName: string,
  actionXml: string,
  expression: string,
): boolean {
  return actions.some(
    (action) =>
      action.name !== actionName &&
      hasUrlActionWithLink(action.xml, action.caption, expression) &&
      editedActionSettingsMatch(action.xml, actionXml),
  );
}

type HighlightAction = {
  target: string;
  sourceWorksheet: string;
  sourceDashboard: string;
  sourceExcludeSheets: string[];
  targetExcludeSheets: string[];
  activation: z.infer<typeof activationSchema>;
  autoClear: boolean;
  fieldCaptions: string[];
  specialFields?: 'all' | 'date-time';
};

// BrushScriptDescription matches captions, unlike the internal locators used by filter actions.
// Resolve against workbook metadata before apply; a typo must not degrade to All Fields.
function resolveHighlightFields(
  xml: string,
  requested: string[] | undefined,
  datasource: string | undefined,
): Result<string[], ArgsValidationError> {
  if (requested === undefined) return new Ok([]);
  let datasourceName: string | undefined;
  if (datasource !== undefined) {
    const selected = selectTargetDatasource(xml, datasource);
    if (selected.isErr()) return selected.error.toErr();
    datasourceName = selected.value.name;
  }
  const fields = summarizeSchema(xml).fields.filter(
    (field) =>
      field.datasource !== 'Parameters' &&
      (datasourceName === undefined || field.datasource === datasourceName),
  );
  const captions: string[] = [];
  for (const raw of requested) {
    const token = normalizeReferenceToken(raw).normalize('NFC');
    const exactCaptions = fields.filter(
      (field) => field.name.normalize('NFC') === raw.trim().normalize('NFC'),
    );
    // Captions take precedence over internal names, including before stripping brackets.
    const captionMatches =
      exactCaptions.length > 0
        ? exactCaptions
        : fields.filter((field) => field.name.normalize('NFC') === token);
    const matches =
      captionMatches.length > 0
        ? captionMatches
        : fields.filter((field) => bareName(field.columnName).normalize('NFC') === token);
    const names = [...new Set(matches.map((field) => field.name))];
    if (names.length !== 1) {
      return new ArgsValidationError(
        `Highlight field "${raw}" ${names.length === 0 ? 'was not found' : 'is ambiguous; pass datasourceId'}. Available fields: ${[...new Set(fields.map((field) => field.name))].join(', ') || 'none'}`,
      ).toErr();
    }
    if (!captions.includes(names[0])) captions.push(names[0]);
  }
  return new Ok(captions);
}

// ScriptDescription::ListToString escapes backslashes first, then commas within each item.
function renderActionList(items: string[]): string {
  return items.map((item) => item.replace(/\\/g, '\\\\').replace(/,/g, '\\,')).join(',');
}

function parseActionList(value: string | undefined): string[] {
  if (value === undefined || value === '') return [];
  const items: string[] = [];
  let item = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && (value[i + 1] === '\\' || value[i + 1] === ',')) {
      item += value[++i];
    } else if (char === ',') {
      items.push(item);
      item = '';
    } else {
      item += char;
    }
  }
  items.push(item);
  return items;
}

function renderHighlightAction(
  caption: string,
  actionName: string,
  action: HighlightAction,
): string {
  const params: string[] = [];
  if (action.targetExcludeSheets.length > 0) {
    params.push(
      `<param name='exclude' value='${escapeXml(renderActionList(action.targetExcludeSheets))}' />`,
    );
  }
  if (action.specialFields === undefined) {
    params.push(
      `<param name='field-captions' value='${escapeXml(renderActionList(action.fieldCaptions))}' />`,
    );
  } else {
    params.push(`<param name='special-fields' value='${action.specialFields}' />`);
  }
  // ScriptDescription::SetList/GetList special-case target as a single raw name.
  params.push(`<param name='target' value='${escapeXml(action.target)}' />`);
  return (
    `<action caption='${escapeXml(caption)}' name='${escapeXml(actionName)}'>` +
    renderActivation(action.activation, action.autoClear) +
    renderSourceElement(
      action.sourceWorksheet,
      action.sourceDashboard,
      action.sourceExcludeSheets,
    ) +
    `<command command='tsc:brush'>${params.join('')}</command></action>`
  );
}

// The same complete identity powers retry deduplication and readback verification.
function hasHighlightAction(xml: string, expected: HighlightAction, caption?: string): boolean {
  return [...xml.matchAll(/<action\b[^>]*>[\s\S]*?<\/action>/g)].some((match) => {
    const block = match[0];
    const opening = block.match(/^<action\b[^>]*>/)?.[0] ?? '';
    if (caption !== undefined && unescapeXml(getAttr(opening, 'caption') ?? '') !== caption)
      return false;
    const command = block.match(/<command\b[^>]*>([\s\S]*?)<\/command>/);
    if (command === null || getAttr(command[0], 'command') !== 'tsc:brush' || /<link\b/.test(block))
      return false;
    const params = new Map<string, string>();
    for (const param of command[1].matchAll(/<param\b[^>]*>/g)) {
      const name = getAttr(param[0], 'name');
      if (name !== undefined) params.set(name, unescapeXml(getAttr(param[0], 'value') ?? ''));
    }
    const source = block.match(/<source\b[^>]*>/)?.[0] ?? '';
    const activation = block.match(/<activation\b[^>]*>/)?.[0] ?? '';
    return (
      getAttr(source, 'type') === 'sheet' &&
      unescapeXml(getAttr(source, 'worksheet') ?? '') === expected.sourceWorksheet &&
      unescapeXml(getAttr(source, 'dashboard') ?? '') === expected.sourceDashboard &&
      isSameSheetSet(buildSourceExcludeSheetNames(block), expected.sourceExcludeSheets) &&
      getAttr(activation, 'type') ===
        (expected.activation === 'on-menu' ? undefined : expected.activation) &&
      parseXmlBoolean(getAttr(activation, 'auto-clear'), false) === expected.autoClear &&
      params.get('target') === expected.target &&
      isSameSheetSet(parseActionList(params.get('exclude')), expected.targetExcludeSheets) &&
      params.get('special-fields') === expected.specialFields &&
      (expected.specialFields === undefined
        ? params.has('field-captions')
        : !params.has('field-captions')) &&
      isSameSheetSet(parseActionList(params.get('field-captions')), expected.fieldCaptions) &&
      !params.has('single-select') &&
      !params.has('on-empty') &&
      (!params.has('should-brush') || params.get('should-brush') !== 'off')
    );
  });
}

// The shape of a filter action
type FilterAction = {
  target: string;
  sourceWorksheet: string;
  sourceDashboard: string;
  // Source-sheet opt-outs: <exclude-sheet> children of <source>, narrowing which sheets on a
  // dashboard source fire the action.
  sourceExcludeSheets: string[];
  activation: z.infer<typeof activationSchema>;
  autoClear: boolean;
  // Target-sheet opt-outs: the comma-joined command `exclude` param on <target>, narrowing which sheets a
  // dashboard target filters.
  targetExcludeSheets?: string;
  onEmpty: boolean;
  singleSelect: boolean;
  linkExpression?: string;
};

// The <exclude-sheet> opt-out names inside a block's <source> element (source-sheet exclusions).
// A self-closed <source ... /> has no children, so the open/close regex fails to match and this
// returns []. Names are compared order-independently, so callers use sameSheetSet.
function buildSourceExcludeSheetNames(block: string): string[] {
  const sourceMatch = block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/);
  if (sourceMatch === null) {
    return [];
  }
  return [...sourceMatch[1].matchAll(/<exclude-sheet\b[^>]*>/g)]
    .map((tag) => unescapeXml(getAttr(tag[0], 'name') ?? ''))
    .filter((name) => name.length > 0);
}

// Order-independent equality for sheet-name lists (Tableau may re-order children on save).
function isSameSheetSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

// Split a comma-joined sheet list (the command `exclude` param value = target-sheet exclusions)
// into trimmed names, dropping empties. undefined/absent -> []. Lets target exclusions compare as
// a set, so Tableau re-ordering the comma list on save does not fail readback.
function splitSheetList(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value
    .split(',')
    .map((sheet) => sheet.trim())
    .filter((sheet) => sheet.length > 0);
}

// True when an <action> block is the filter action described by `expected`
function filterActionMatches(block: string, expected: FilterAction): boolean {
  const commandTag = block.match(/<command\b[^>]*>/)?.[0];
  if (commandTag === undefined || getAttr(commandTag, 'command') !== 'tsc:tsl-filter') {
    return false;
  }

  const sourceTag = block.match(/<source\b[^>]*>/)?.[0];
  const sourceWorksheet =
    sourceTag === undefined ? '' : unescapeXml(getAttr(sourceTag, 'worksheet') ?? '');
  const sourceDashboard =
    sourceTag === undefined ? '' : unescapeXml(getAttr(sourceTag, 'dashboard') ?? '');
  const sourceExcludeSheets = buildSourceExcludeSheetNames(block);
  const expectedType = expected.activation === 'on-menu' ? undefined : expected.activation;
  const activationTag = block.match(/<activation\b[^>]*>/)?.[0];
  const activationType = activationTag === undefined ? undefined : getAttr(activationTag, 'type');
  const autoClear =
    activationTag !== undefined && parseXmlBoolean(getAttr(activationTag, 'auto-clear'), false);

  // Command params, keyed by name so presence/value checks ignore serialized order.
  const params = new Map<string, string>();
  for (const paramMatch of block.matchAll(/<param\b[^>]*>/g)) {
    const name = getAttr(paramMatch[0], 'name');
    if (name !== undefined) {
      params.set(name, unescapeXml(getAttr(paramMatch[0], 'value') ?? ''));
    }
  }
  const filterByAllFields = params.get('special-fields') === 'all';
  if (
    sourceWorksheet !== expected.sourceWorksheet ||
    sourceDashboard !== expected.sourceDashboard ||
    !isSameSheetSet(sourceExcludeSheets, expected.sourceExcludeSheets) ||
    activationType !== expectedType ||
    autoClear !== expected.autoClear ||
    params.get('target') !== expected.target ||
    !isSameSheetSet(
      splitSheetList(params.get('exclude')),
      splitSheetList(expected.targetExcludeSheets),
    ) ||
    (params.get('on-empty') === 'none') !== expected.onEmpty ||
    params.has('single-select') !== expected.singleSelect ||
    filterByAllFields !== (expected.linkExpression === undefined)
  ) {
    return false;
  }

  // columns are verified by comparing the link expressions
  if (expected.linkExpression !== undefined) {
    const linkTag = block.match(/<link\b[^>]*>/)?.[0];
    const expression = linkTag === undefined ? undefined : getAttr(linkTag, 'expression');
    if (expression === undefined || unescapeXml(expression) !== expected.linkExpression) {
      return false;
    }
  }
  return true;
}

// Readback predicate for filter mode: the caption-matched <action> must be the one we authored,
// so every setting the receipt echoes is verified rather than assumed. Any dropped or rewritten
// setting means it is not our action.
function hasFilterAction(xml: string, caption: string, expected: FilterAction): boolean {
  return [...xml.matchAll(/<action\b[^>]*>[\s\S]*?<\/action>/g)].some((match) => {
    const block = match[0];
    const openingTag = block.match(/^<action\b[^>]*>/)?.[0];
    if (openingTag === undefined || unescapeXml(getAttr(openingTag, 'caption') ?? '') !== caption) {
      return false;
    }
    return filterActionMatches(block, expected);
  });
}

// Dedup guard: the document-apply path appends, so an identical filter action authored under a
// different caption would silently double.
function hasFilterActionDuplicate(xml: string, expected: FilterAction): boolean {
  return [...xml.matchAll(/<action\b[^>]*>[\s\S]*?<\/action>/g)].some((match) =>
    filterActionMatches(match[0], expected),
  );
}

// A specific-field filter resolves its fields through the sibling <datasources> entry and
// <datasource-dependencies> columns. The <link> expression alone does nothing without them.
// Return true if the given xml contains the given list of datasource columns
function hasFilterDependencies(
  xml: string,
  deps: { datasourceName: string; columnsXml: string[] } | undefined,
): boolean {
  if (deps === undefined || deps.columnsXml.length === 0) {
    return true;
  }
  const block = workbookActionsBlock(xml);
  if (block.isErr() || block.value === null) {
    return false;
  }
  const actionsBlock = block.value.body;
  // The datasource must still be listed in the action-scoped <datasources> block.
  const datasourcesBlock = actionsBlock.match(/<datasources>[\s\S]*?<\/datasources>/)?.[0];
  const datasourceListed =
    datasourcesBlock !== undefined &&
    [...datasourcesBlock.matchAll(/<datasource\b[^>]*>/g)].some(
      (match) => unescapeXml(getAttr(match[0], 'name') ?? '') === deps.datasourceName,
    );
  if (!datasourceListed) {
    return false;
  }
  // Its <datasource-dependencies> block must still declare every resolved column.
  const dependencyBlock = [
    ...actionsBlock.matchAll(
      /<datasource-dependencies\b[^>]*>[\s\S]*?<\/datasource-dependencies>/g,
    ),
  ]
    .map((match) => match[0])
    .find((block) => {
      const openTag = block.match(/<datasource-dependencies\b[^>]*>/)?.[0];
      return (
        openTag !== undefined &&
        unescapeXml(getAttr(openTag, 'datasource') ?? '') === deps.datasourceName
      );
    });
  if (dependencyBlock === undefined) {
    return false;
  }
  const declaredColumns = new Set(
    [...dependencyBlock.matchAll(/<column\b[^>]*>/g)].map((match) =>
      unescapeXml(getAttr(match[0], 'name') ?? ''),
    ),
  );
  return deps.columnsXml.every((column) => {
    const name = unescapeXml(getAttr(column.match(/<column\b[^>]*>/)?.[0] ?? '', 'name') ?? '');
    return declaredColumns.has(name);
  });
}

// Where an action should be spliced: inside an existing <actions> block (innerStart just past
// <actions>, close at </actions>), or in a fresh block right before
// <worksheets>, its slot in the twb XSD, when none exists yet.
type ActionsSite =
  | { kind: 'existing'; innerStart: number; close: number }
  | { kind: 'empty'; start: number; end: number; opening: string }
  | { kind: 'fresh'; insertAt: number };

type WorkbookActionsBlock = {
  start: number;
  opening: string;
  selfClosing: boolean;
  innerStart: number;
  close: number;
  end: number;
  body: string;
};

// Workbook actions sit right before <worksheets> (XSD WorkbookFile-CT); a <datasource> can hold its own <actions>.
export function workbookActionsBlock(
  xml: string,
): Result<WorkbookActionsBlock | null, XmlModificationError> {
  const worksheets = /<worksheets[\s>/]/.exec(xml);
  if (worksheets === null) {
    return /<actions[\s/>]/.test(xml)
      ? new XmlModificationError(
          'cannot locate the workbook <actions> block: no <worksheets> anchor in document',
        ).toErr()
      : new Ok(null);
  }
  const before = xml.slice(0, worksheets.index).trimEnd();
  const opener = [...before.matchAll(/<actions(?=[\s/>])[^>]*>/g)].at(-1);
  const closeTag = /<\/actions\s*>$/.exec(before);
  if (opener !== undefined) {
    const opening = opener[0];
    const start = opener.index;
    const innerStart = start + opening.length;
    const selfClosing = /\/\s*>$/.test(opening);
    if (selfClosing && innerStart === before.length) {
      return new Ok({
        start,
        opening,
        selfClosing,
        innerStart,
        close: innerStart,
        end: innerStart,
        body: '',
      });
    }
    if (
      !selfClosing &&
      closeTag !== null &&
      !before.slice(innerStart, closeTag.index).includes('</actions')
    ) {
      return new Ok({
        start,
        opening,
        selfClosing,
        innerStart,
        close: closeTag.index,
        end: before.length,
        body: before.slice(innerStart, closeTag.index),
      });
    }
  }
  if (closeTag !== null || !/<\/?[\w:-]+[^<>]*>$/.test(before)) {
    return new XmlModificationError(
      'cannot locate the workbook <actions> block: unexpected markup right before <worksheets>',
    ).toErr();
  }
  return new Ok(null);
}

function locateActionsSite(xml: string): Result<ActionsSite, XmlModificationError> {
  const block = workbookActionsBlock(xml);
  if (block.isErr()) {
    return block.error.toErr();
  }
  if (block.value !== null) {
    const { start, end, opening, innerStart, close, selfClosing } = block.value;
    if (selfClosing) {
      return new Ok({ kind: 'empty', start, end, opening: opening.replace(/\s*\/\s*>$/, '>') });
    }
    return new Ok({ kind: 'existing', innerStart, close });
  }

  const worksheets = /<worksheets[\s>/]/.exec(xml);
  if (worksheets === null) {
    return new XmlModificationError(
      'cannot place actions: no <worksheets> anchor in document',
    ).toErr();
  }
  return new Ok({ kind: 'fresh', insertAt: worksheets.index });
}

// twb_2026.2.0.xsd fixes the child order of <actions> as a sequence of families:
//   legacy <action> -> <datasources>/<datasource-dependencies> -> <nav-action>
//   -> <edit-group-action> (set) -> <edit-parameter-action> (parameter).
// Each family's elements must stay grouped and in this order.
const ACTION_FAMILY_MARKERS: readonly RegExp[] = [
  /<action\b/,
  /<datasources>|<datasource-dependencies\b/,
  /<nav-action\b/,
  /<edit-group-action\b/,
  /<edit-parameter-action\b/,
];

// The family index of the element about to be inserted, read from its opening tag.
// This tool authors only legacy <action>, <edit-group-action>, and <edit-parameter-action>.
function actionFamilyIndex(actionXml: string): number {
  if (actionXml.startsWith('<edit-parameter-action')) return 4;
  if (actionXml.startsWith('<edit-group-action')) return 3;
  if (actionXml.startsWith('<nav-action')) return 2;
  return 0; // legacy <action> (url + filter + highlight)
}

// Offset within the <actions> body at which a new element of `familyIndex` belongs:
// just before the first element of any later family, else the end of the body.
function familySlotOffset(inner: string, familyIndex: number): number {
  let offset = inner.length;
  for (let later = familyIndex + 1; later < ACTION_FAMILY_MARKERS.length; later += 1) {
    const match = ACTION_FAMILY_MARKERS[later].exec(inner);
    if (match !== null && match.index < offset) {
      offset = match.index;
    }
  }
  return offset;
}

// Splice a new action into the workbook-level <actions> block, creating the block just
// before <worksheets> if it does not yet exist. The action lands in its XSD
// family slot (see ACTION_FAMILY_MARKERS) rather than at the end of the block.
export function spliceActionIntoWorkbook(
  xml: string,
  actionXml: string,
  deps?: { datasourceName: string; datasourceXml: string; columnsXml: string[] },
): Result<string, XmlModificationError> {
  const siteResult = locateActionsSite(xml);
  if (siteResult.isErr()) {
    return siteResult.error.toErr();
  }
  const site = siteResult.value;

  if (site.kind === 'existing') {
    let inner = xml.slice(site.innerStart, site.close);

    // Extract any existing <datasources>/<datasource-dependencies> from the body
    // so the new deps can be re-merged into that slot
    let mergedMetadata = '';
    if (deps !== undefined) {
      let nestedDatasources = '';
      inner = inner.replace(/<datasources>[\s\S]*?<\/datasources>/, (block) => {
        nestedDatasources = block;
        return '';
      });
      const dependencyBlocks: string[] = [];
      inner = inner.replace(
        /<datasource-dependencies\b[\s\S]*?<\/datasource-dependencies>/g,
        (block) => {
          dependencyBlocks.push(block);
          return '';
        },
      );
      mergedMetadata =
        mergeActionDatasources(nestedDatasources, deps.datasourceName, deps.datasourceXml) +
        mergeDependencyBlocks(dependencyBlocks, deps.datasourceName, deps.columnsXml);
    }

    const offset = familySlotOffset(inner, actionFamilyIndex(actionXml));
    const merged = `${inner.slice(0, offset)}${actionXml}${mergedMetadata}${inner.slice(offset)}`;
    return new Ok(`${xml.slice(0, site.innerStart)}${merged}${xml.slice(site.close)}`);
  }

  // No <actions> block yet: there are no existing siblings to merge, so build a fresh block.
  const actionsBody =
    deps === undefined
      ? actionXml
      : `${actionXml}` +
        mergeActionDatasources('', deps.datasourceName, deps.datasourceXml) +
        mergeDependencyBlocks([], deps.datasourceName, deps.columnsXml);
  if (site.kind === 'empty') {
    return new Ok(
      `${xml.slice(0, site.start)}${site.opening}${actionsBody}</actions>${xml.slice(site.end)}`,
    );
  }
  return new Ok(
    `${xml.slice(0, site.insertAt)}<actions>${actionsBody}</actions>${xml.slice(site.insertAt)}`,
  );
}

// Add the datasource entry to the nested <datasources> block, creating the block if absent and
// skipping a datasource that is already listed (matched by internal name).
function mergeActionDatasources(
  existing: string,
  datasourceName: string,
  datasourceXml: string,
): string {
  if (existing === '') {
    return `<datasources>${datasourceXml}</datasources>`;
  }
  const present = [...existing.matchAll(/<datasource\b[^>]*\/>/g)].some(
    (match) => unescapeXml(getAttr(match[0], 'name') ?? '') === datasourceName,
  );
  if (present) {
    return existing;
  }
  return existing.replace('</datasources>', () => `${datasourceXml}</datasources>`);
}

// Add the columns to the <datasource-dependencies> block for this datasource, creating the block if
// none matches and appending only columns not already declared (matched by name).
function mergeDependencyBlocks(
  blocks: string[],
  datasourceName: string,
  columnsXml: string[],
): string {
  const index = blocks.findIndex((block) => {
    const openTag = block.match(/<datasource-dependencies\b[^>]*>/)?.[0];
    return (
      openTag !== undefined && unescapeXml(getAttr(openTag, 'datasource') ?? '') === datasourceName
    );
  });
  if (index === -1) {
    return (
      blocks.join('') +
      `<datasource-dependencies datasource='${escapeXml(datasourceName)}'>${columnsXml.join('')}</datasource-dependencies>`
    );
  }
  const block = blocks[index];
  const existingNames = new Set(
    [...block.matchAll(/<column\b[^>]*\/>/g)].map((match) =>
      unescapeXml(getAttr(match[0], 'name') ?? ''),
    ),
  );
  const additions = columnsXml.filter(
    (column) => !existingNames.has(unescapeXml(getAttr(column, 'name') ?? '')),
  );
  const merged = [...blocks];
  if (additions.length > 0) {
    merged[index] = block.replace(
      '</datasource-dependencies>',
      () => `${additions.join('')}</datasource-dependencies>`,
    );
  }
  return merged.join('');
}

// Anchor the attribute name on a preceding delimiter (start-of-string, whitespace, or quote) rather
// than a \b word boundary: \b also matches between a hyphen/colon and a letter, so a decoy like
// param-name='A' would satisfy \bname= and win over the real name='B'. Exported for unit testing.
export function getAttr(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`(?:^|[\\s"'])${name}=(['"])(.*?)\\1`));
  return match?.[2];
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&apos;')
    .replaceAll('"', '&quot;');
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}
