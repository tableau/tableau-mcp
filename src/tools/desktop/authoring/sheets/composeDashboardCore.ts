import { DOMParser, type Element as XmlElement } from '@xmldom/xmldom';

import { classifyWorkbookWorksheets } from '../../../../desktop/metadata/worksheetRenderState.js';
import { injectTemplate } from '../../../../desktop/templates/injectTemplate.js';
import { targetDashboardInvariantIssues } from '../../../../desktop/validation/targetDashboardInvariant.js';
import { injectViewpoints } from '../../../../desktop/wrappers/injectViewpoints.js';
import { parsedXmlNamesEqual, xmlNamesEqual } from '../../../../desktop/xmlElement.js';
import { ArgsValidationError } from '../../../../errors/mcpToolError.js';
import { buildDashboardXml, computeZones, escapeXml } from './dashboardZones.js';

export interface ComposeDashboardLayout {
  layoutType?: 'auto-grid' | 'rows' | 'columns' | 'executive-summary';
  gridColumns?: number;
  kpiWorksheetNames?: string[];
}

export interface BuildDashboardCandidateXmlArgs {
  baselineXml: string;
  dashboardName: string;
  canonicalWorksheetNames: string[];
  title?: string;
  layout?: ComposeDashboardLayout;
}

export function buildDashboardCandidateXml({
  baselineXml,
  dashboardName,
  canonicalWorksheetNames,
  title,
  layout,
}: BuildDashboardCandidateXmlArgs): string {
  const inputError = validateComposeDashboardInput(canonicalWorksheetNames, layout);
  if (inputError) throw inputError;
  const layoutType = layout?.layoutType;
  const isExecutiveSummary = layoutType === 'executive-summary';
  const kpis = isExecutiveSummary
    ? (layout?.kpiWorksheetNames ?? []).flatMap((kpiName) => {
        const canonicalName = canonicalWorksheetNames.find((name) =>
          parsedXmlNamesEqual(kpiName, name),
        );
        return canonicalName ? [canonicalName] : [];
      })
    : [];
  const charts = canonicalWorksheetNames.filter(
    (name) => !kpis.some((kpiName) => parsedXmlNamesEqual(kpiName, name)),
  );
  const zones = computeZones(title, {
    kpis,
    charts,
    layoutType: isExecutiveSummary ? 'executive-summary' : (layoutType ?? 'auto-grid'),
    gridColumns: layout?.gridColumns,
  });
  const dashboardXml = buildDashboardXml(dashboardName, zones, layoutType ?? 'auto-grid');
  const wrapperXml = `<workbook><dashboards>${dashboardXml}</dashboards><windows><window class="dashboard" name="${escapeXml(dashboardName)}"/></windows></workbook>`;
  const candidateXml = injectTemplate(baselineXml, wrapperXml, 'dashboard');
  return injectViewpoints(candidateXml, dashboardName, canonicalWorksheetNames);
}

export function dashboardCandidateReadbackIssues(
  readbackXml: string,
  candidateXml: string,
  dashboardName: string,
  worksheetNames: string[],
): string[] {
  const issues = targetDashboardInvariantIssues(readbackXml, dashboardName, worksheetNames).map(
    (issue) => issue.message,
  );
  if (issues.length > 0) return issues;

  const expectedShape = dashboardShape(candidateXml, dashboardName);
  const actualShape = dashboardShape(readbackXml, dashboardName);
  if (expectedShape && actualShape && !dashboardShapesEqual(expectedShape, actualShape)) {
    issues.push(
      `Dashboard "${dashboardName}" readback did not match the requested title and layout.`,
    );
  }
  return issues;
}

const DASHBOARD_SHAPE_ATTRIBUTES = [
  'id',
  'type-v2',
  'param',
  'name',
  'sizing-mode',
  'minwidth',
  'minheight',
  'maxwidth',
  'maxheight',
  'bold',
  'fontalignment',
  'fontcolor',
  'fontname',
  'fontsize',
] as const;

interface DashboardShapeElement {
  tagName: string;
  attributes: Record<string, string>;
  parentZoneId?: string;
  text?: string;
}

function dashboardShape(
  workbookXml: string,
  dashboardName: string,
): DashboardShapeElement[] | null {
  const doc = new DOMParser({ errorHandler: () => {} }).parseFromString(
    workbookXml.trim() || '<empty/>',
    'text/xml',
  );
  const dashboards = doc.getElementsByTagName('dashboard');
  let dashboard: XmlElement | null = null;
  for (let index = 0; index < dashboards.length; index++) {
    const candidate = dashboards.item(index);
    const name = candidate?.getAttribute('name');
    if (candidate && name && xmlNamesEqual(name, dashboardName)) {
      dashboard = candidate;
      break;
    }
  }
  if (!dashboard) return null;

  // Default layout only: Desktop owns zone geometry and auto-generated device layouts.
  const children = directChildren(dashboard);
  const zonesRoots = children.filter(({ tagName }) => tagName === 'zones');
  const found: Array<[string, XmlElement[]]> = [
    ['size', children.filter(({ tagName }) => tagName === 'size')],
    ['zone', zonesRoots.flatMap((root) => Array.from(root.getElementsByTagName('zone')))],
    ['run', zonesRoots.flatMap((root) => Array.from(root.getElementsByTagName('run')))],
  ];
  return found.flatMap(([tagName, elements]) =>
    elements.map((element): DashboardShapeElement => {
      const attributes: Record<string, string> = {};
      for (const attributeName of DASHBOARD_SHAPE_ATTRIBUTES) {
        if (element.hasAttribute(attributeName)) {
          attributes[attributeName] = element.getAttribute(attributeName) ?? '';
        }
      }
      const parent = element.parentNode as XmlElement;
      return {
        tagName,
        attributes,
        ...(tagName === 'zone' && parent.tagName === 'zone'
          ? { parentZoneId: parent.getAttribute('id') ?? undefined }
          : {}),
        ...(tagName === 'run' ? { text: element.textContent ?? '' } : {}),
      };
    }),
  );
}

function directChildren(element: XmlElement): XmlElement[] {
  return Array.from(element.childNodes).filter((node): node is XmlElement => node.nodeType === 1);
}

function dashboardShapesEqual(
  expected: DashboardShapeElement[],
  actual: DashboardShapeElement[],
): boolean {
  if (expected.length !== actual.length) return false;
  return expected.every((expectedElement, index) => {
    const actualElement = actual[index];
    if (
      !actualElement ||
      expectedElement.tagName !== actualElement.tagName ||
      expectedElement.parentZoneId !== actualElement.parentZoneId ||
      expectedElement.text !== actualElement.text
    ) {
      return false;
    }
    const expectedAttributes = Object.keys(expectedElement.attributes);
    const actualAttributes = Object.keys(actualElement.attributes);
    return (
      expectedAttributes.length === actualAttributes.length &&
      expectedAttributes.every(
        (attributeName) =>
          attributeName in actualElement.attributes &&
          expectedElement.attributes[attributeName] === actualElement.attributes[attributeName],
      )
    );
  });
}

export function validateComposeDashboardInput(
  worksheetNames: string[],
  layout?: ComposeDashboardLayout,
): ArgsValidationError | undefined {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of worksheetNames) {
    const normalized = name.normalize('NFC');
    if (seen.has(normalized)) duplicates.add(name);
    seen.add(normalized);
  }
  if (duplicates.size > 0) {
    return new ArgsValidationError(
      `Duplicate worksheet name(s): ${[...duplicates].map((name) => `"${name}"`).join(', ')}.`,
    );
  }

  const requestedKpis = layout?.kpiWorksheetNames ?? [];
  if (layout?.layoutType !== 'executive-summary') {
    return requestedKpis.length > 0
      ? new ArgsValidationError('kpiWorksheetIds requires layoutType "executive-summary".')
      : undefined;
  }
  if (layout.gridColumns !== undefined) {
    return new ArgsValidationError(
      'gridColumns cannot be combined with layoutType "executive-summary".',
    );
  }
  if (requestedKpis.length < 1) {
    return new ArgsValidationError(
      'layoutType "executive-summary" requires at least one kpiWorksheetIds entry.',
    );
  }
  const duplicateKpis = requestedKpis.filter(
    (name, index) =>
      requestedKpis.findIndex((candidate) => parsedXmlNamesEqual(candidate, name)) !== index,
  );
  if (duplicateKpis.length > 0) {
    return new ArgsValidationError(
      `Duplicate kpiWorksheetIds entries for worksheet(s): ${[...new Set(duplicateKpis)]
        .map((name) => `"${name}"`)
        .join(', ')}.`,
    );
  }
  const unknownKpis = requestedKpis.filter(
    (name) => !worksheetNames.some((worksheetName) => parsedXmlNamesEqual(worksheetName, name)),
  );
  if (unknownKpis.length > 0) {
    return new ArgsValidationError(
      `Unknown kpiWorksheetIds worksheet(s): ${unknownKpis.map((name) => `"${name}"`).join(', ')}.`,
    );
  }
  if (worksheetNames.length === requestedKpis.length) {
    return new ArgsValidationError(
      'layoutType "executive-summary" requires at least one non-KPI worksheet.',
    );
  }
  return undefined;
}

export function resolveLiveWorksheetNames(
  workbookXml: string,
  requestedNames: string[],
): Array<string | undefined> {
  const { worksheets, worksheetWindowNames } = classifyWorkbookWorksheets(workbookXml);
  return requestedNames.map((requestedName) => {
    const worksheet = worksheets.find(
      (candidate) =>
        parsedXmlNamesEqual(candidate.name, requestedName) &&
        worksheetWindowNames.some((windowName) => parsedXmlNamesEqual(windowName, candidate.name)),
    );
    if (!worksheet) {
      return undefined;
    }
    return worksheet.name;
  });
}

export function findBlankWorksheetNames(workbookXml: string, worksheetNames: string[]): string[] {
  const { worksheets, worksheetWindowNames } = classifyWorkbookWorksheets(workbookXml);
  return worksheetNames.flatMap((worksheetName) => {
    const worksheet = worksheets.find(
      (candidate) =>
        parsedXmlNamesEqual(candidate.name, worksheetName) &&
        worksheetWindowNames.some((windowName) => parsedXmlNamesEqual(windowName, candidate.name)),
    );
    return worksheet?.state === 'blank' ? [worksheet.name] : [];
  });
}

export function emptyWorksheetWarning(worksheetNames: string[]): string {
  if (worksheetNames.length === 1) {
    return `Worksheet "${worksheetNames[0]}" is empty and will display as an empty tile on the dashboard.`;
  }
  return `${worksheetNames.length} worksheets are empty and will display as empty tiles on the dashboard.`;
}
