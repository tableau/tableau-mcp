/**
 * Mirror of Desktop's dashboard size rules (monolith `DashboardSizeOptions.cpp` `GetSizeMode` and
 * `CheckSizeValidity`). Desktop accepts any `<size>` on apply but raises LogicAssert 6A063CF5
 * whenever the size panel of a dashboard with an invalid size refreshes, so apply paths repair
 * the dashboard's own `<size>` before it reaches Desktop.
 *
 * Known limits: device-layout sizes are left alone (Desktop checks one only while that layout is
 * active), and workbooks Desktop opens from disk or per-sheet fragments without a `<size>` never
 * pass through here, so an invalid size already in Desktop stays until something rewrites it.
 */
import { Document, DOMParser, Element, XMLSerializer } from '@xmldom/xmldom';

import { log } from '../../logging/logger.js';
import { createValidSize } from '../metadata/dashboards.js';
import type { ValidationIssue } from './types.js';

export const DASHBOARD_SIZE_NORMALIZED_RULE_ID = 'dashboard-size-normalized';

/** Whether a preflight warning only reports a size repair this server already made. */
export function isDashboardSizeNormalization(issue: Pick<ValidationIssue, 'ruleId'>): boolean {
  return issue.ruleId === DASHBOARD_SIZE_NORMALIZED_RULE_ID;
}

/**
 * The `sizing-mode` attribute. `unspecified` covers an absent, empty or unknown value too, because
 * Desktop's `EnumXMLEncoding` decodes all of those to Unspecified and infers the mode from bounds.
 */
export type DashboardSizingMode = 'automatic' | 'fixed' | 'range' | 'vscroll' | 'unspecified';

/** The mode Desktop's size panel reads from the attribute and bounds. */
export type DashboardSizePanelMode =
  | 'automatic'
  | 'fixed'
  | 'minimum'
  | 'maximum'
  | 'range'
  | 'fit-width'
  | 'fit-height'
  | 'scroll-height';

/** A missing bound counts as 0, as in Desktop. */
export interface DashboardSizeBounds {
  minWidth: number;
  maxWidth: number;
  minHeight: number;
  maxHeight: number;
}

export interface DashboardSize extends DashboardSizeBounds {
  sizingMode: DashboardSizingMode;
}

const BOUND_ATTRIBUTES = {
  minWidth: 'minwidth',
  maxWidth: 'maxwidth',
  minHeight: 'minheight',
  maxHeight: 'maxheight',
} as const satisfies Record<keyof DashboardSizeBounds, string>;

const BOUND_KEYS = Object.keys(BOUND_ATTRIBUTES) as Array<keyof DashboardSizeBounds>;

const SIZING_MODES = new Set<DashboardSizingMode>([
  'automatic',
  'fixed',
  'range',
  'vscroll',
  'unspecified',
]);

const DEFAULT_WIDTH = 1000;
const DEFAULT_HEIGHT = 800;

function isMinimum({ minWidth, maxWidth, minHeight, maxHeight }: DashboardSizeBounds): boolean {
  return minWidth > 0 && minHeight > 0 && maxWidth === 0 && maxHeight === 0;
}

function isMaximum({ minWidth, maxWidth, minHeight, maxHeight }: DashboardSizeBounds): boolean {
  return minWidth === 0 && minHeight === 0 && maxWidth > 0 && maxHeight > 0;
}

function isFitWidth({ minWidth, maxWidth, minHeight, maxHeight }: DashboardSizeBounds): boolean {
  return minHeight > 0 && minHeight === maxHeight && minWidth > 0 && minWidth < maxWidth;
}

function isFitHeight({ minWidth, maxWidth, minHeight, maxHeight }: DashboardSizeBounds): boolean {
  return minWidth > 0 && minWidth === maxWidth && minHeight > 0 && minHeight < maxHeight;
}

// `GetSizeMode` infers fit width/height from unequal bounds; only `CheckSizeValidity` needs min < max.
function readsAsFitWidth({
  minWidth,
  maxWidth,
  minHeight,
  maxHeight,
}: DashboardSizeBounds): boolean {
  return (
    minHeight > 0 &&
    minWidth > 0 &&
    maxWidth > 0 &&
    maxHeight === minHeight &&
    minWidth !== maxWidth
  );
}

function readsAsFitHeight({
  minWidth,
  maxWidth,
  minHeight,
  maxHeight,
}: DashboardSizeBounds): boolean {
  return (
    minWidth > 0 &&
    minHeight > 0 &&
    maxHeight > 0 &&
    maxWidth === minWidth &&
    minHeight !== maxHeight
  );
}

function isScrollHeight({
  minWidth,
  maxWidth,
  minHeight,
  maxHeight,
}: DashboardSizeBounds): boolean {
  return minHeight > 0 && minHeight === maxHeight && minWidth === 0 && maxWidth === 0;
}

function isAllZero({ minWidth, maxWidth, minHeight, maxHeight }: DashboardSizeBounds): boolean {
  return minWidth === 0 && maxWidth === 0 && minHeight === 0 && maxHeight === 0;
}

function isFixed({ minWidth, maxWidth, minHeight, maxHeight }: DashboardSizeBounds): boolean {
  return minWidth > 0 && minWidth === maxWidth && minHeight > 0 && minHeight === maxHeight;
}

function inferredBoundsMode(bounds: DashboardSizeBounds): DashboardSizePanelMode {
  if (isMinimum(bounds)) return 'minimum';
  if (isMaximum(bounds)) return 'maximum';
  if (readsAsFitWidth(bounds)) return 'fit-width';
  if (readsAsFitHeight(bounds)) return 'fit-height';
  if (isScrollHeight(bounds)) return 'scroll-height';
  return 'range';
}

/** `GetSizeMode`: explicit automatic, fixed and vscroll win regardless of bounds. */
export function dashboardSizePanelMode(size: DashboardSize): DashboardSizePanelMode {
  switch (size.sizingMode) {
    case 'automatic':
      return 'automatic';
    case 'fixed':
      return 'fixed';
    case 'vscroll':
      return 'scroll-height';
    case 'range':
      return inferredBoundsMode(size);
    case 'unspecified':
      if (isAllZero(size)) return 'automatic';
      if (isFixed(size)) return 'fixed';
      return inferredBoundsMode(size);
  }
}

/** `CheckSizeValidity` applied to the mode `GetSizeMode` reads. */
export function isDashboardSizeValid(size: DashboardSize): boolean {
  const { minWidth, maxWidth, minHeight, maxHeight } = size;
  switch (dashboardSizePanelMode(size)) {
    case 'automatic':
      return isAllZero(size);
    case 'fixed':
      return isFixed(size);
    case 'minimum':
      return isMinimum(size);
    case 'maximum':
      return isMaximum(size);
    case 'range':
      return (
        minWidth > 0 &&
        maxWidth > 0 &&
        minHeight > 0 &&
        maxHeight > 0 &&
        minWidth <= maxWidth &&
        minHeight <= maxHeight
      );
    case 'fit-width':
      return isFitWidth(size);
    case 'fit-height':
      return isFitHeight(size);
    case 'scroll-height':
      return isScrollHeight(size);
  }
}

/** What Desktop requires for the mode, for agent-facing messages. */
export function dashboardSizeRequirement(size: DashboardSize): string {
  switch (dashboardSizePanelMode(size)) {
    case 'automatic':
      return 'sizing-mode="automatic" takes no width or height bounds';
    case 'fixed':
      return 'a fixed size needs minwidth == maxwidth > 0 and minheight == maxheight > 0';
    case 'scroll-height':
      return 'sizing-mode="vscroll" needs minheight == maxheight > 0 and no width bounds (the width follows the window)';
    case 'fit-width':
      return 'a fit-width size needs minheight == maxheight > 0 and 0 < minwidth < maxwidth';
    case 'fit-height':
      return 'a fit-height size needs minwidth == maxwidth > 0 and 0 < minheight < maxheight';
    default:
      return 'a range size needs every bound > 0 with minwidth <= maxwidth and minheight <= maxheight';
  }
}

/**
 * Reads a `<size>` element. Returns undefined when a bound is not a non-negative integer, because
 * the repair cannot know what the author meant.
 */
export function readDashboardSize(size: Element): DashboardSize | undefined {
  const rawMode = size.getAttribute('sizing-mode') ?? '';
  const sizingMode: DashboardSizingMode = SIZING_MODES.has(rawMode as DashboardSizingMode)
    ? (rawMode as DashboardSizingMode)
    : 'unspecified';
  const bounds: Partial<DashboardSizeBounds> = {};
  for (const key of BOUND_KEYS) {
    const attribute = BOUND_ATTRIBUTES[key];
    if (!size.hasAttribute(attribute)) {
      bounds[key] = 0;
      continue;
    }
    const raw = size.getAttribute(attribute) ?? '';
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) return undefined;
    bounds[key] = value;
  }
  return { sizingMode, ...(bounds as DashboardSizeBounds) };
}

function validSize(
  sizingMode: 'fixed' | 'vscroll',
  width: number | undefined,
  height: number,
): DashboardSize {
  const attributes = createValidSize(sizingMode, width, height);
  const bound = (key: keyof DashboardSizeBounds): number =>
    Number(attributes[`@_${BOUND_ATTRIBUTES[key]}`] ?? 0);
  return {
    sizingMode,
    minWidth: bound('minWidth'),
    maxWidth: bound('maxWidth'),
    minHeight: bound('minHeight'),
    maxHeight: bound('maxHeight'),
  };
}

function repairRange(size: DashboardSize): DashboardSize {
  const repaired = { ...size };
  const pairs = [
    ['minWidth', 'maxWidth'],
    ['minHeight', 'maxHeight'],
  ] as const;
  for (const [min, max] of pairs) {
    if (repaired[max] > 0 && repaired[min] > repaired[max]) {
      [repaired[min], repaired[max]] = [repaired[max], repaired[min]];
    }
    if (repaired[min] === 0) repaired[min] = repaired[max];
    if (repaired[max] === 0) repaired[max] = repaired[min];
  }
  if (isDashboardSizeValid(repaired)) return repaired;
  return validSize(
    'fixed',
    Math.max(repaired.minWidth, repaired.maxWidth) || DEFAULT_WIDTH,
    Math.max(repaired.minHeight, repaired.maxHeight) || DEFAULT_HEIGHT,
  );
}

/**
 * The nearest valid size that keeps the author's intent, or undefined when the size is already
 * valid. Every repair is checked against the mirror before it is returned.
 */
export function repairDashboardSize(size: DashboardSize): DashboardSize | undefined {
  if (isDashboardSizeValid(size)) return undefined;
  let repaired: DashboardSize;
  switch (size.sizingMode) {
    case 'vscroll':
      repaired = validSize('vscroll', undefined, Math.max(size.minHeight, size.maxHeight));
      break;
    case 'fixed':
      repaired = validSize(
        'fixed',
        size.maxWidth || size.minWidth || DEFAULT_WIDTH,
        size.maxHeight || size.minHeight || DEFAULT_HEIGHT,
      );
      break;
    case 'automatic':
      repaired = { sizingMode: 'automatic', minWidth: 0, maxWidth: 0, minHeight: 0, maxHeight: 0 };
      break;
    case 'range':
    case 'unspecified':
      repaired = repairRange(size);
      break;
  }
  return isDashboardSizeValid(repaired) ? repaired : undefined;
}

/** `<size …/>` with only the attributes Desktop reads, for before/after messages. */
export function describeDashboardSize(size: DashboardSize): string {
  const attributes = BOUND_KEYS.filter((key) => size[key] > 0).map(
    (key) => `${BOUND_ATTRIBUTES[key]}="${size[key]}"`,
  );
  if (size.sizingMode !== 'unspecified') attributes.push(`sizing-mode="${size.sizingMode}"`);
  return `<size${attributes.map((attribute) => ` ${attribute}`).join('')}/>`;
}

/** Names a `sizing-mode` value Desktop silently reads as unspecified; empty when there is none. */
export function unknownSizingModeNote(size: Element): string {
  if (!size.hasAttribute('sizing-mode')) return '';
  const rawMode = size.getAttribute('sizing-mode') ?? '';
  return SIZING_MODES.has(rawMode as DashboardSizingMode)
    ? ''
    : ` Desktop reads the unknown sizing-mode=${JSON.stringify(rawMode)} as unspecified and infers the mode from the bounds.`;
}

/** An XPath 1.0 string literal; XPath has no escapes, so a value with both quotes needs concat(). */
export function xpathLiteral(value: string): string {
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  return `concat(${value
    .split('"')
    .map((part) => `"${part}"`)
    .join(", '\"', ")})`;
}

/** The xpath of a dashboard's own `<size>`, for issue locations. */
export function dashboardSizeXpath(dashboard: Element): string {
  return `//dashboard[@name=${xpathLiteral(dashboard.getAttribute('name') ?? '')}]/size`;
}

function writeDashboardSize(element: Element, from: DashboardSize, to: DashboardSize): void {
  if (to.sizingMode !== from.sizingMode) {
    if (to.sizingMode === 'unspecified') element.removeAttribute('sizing-mode');
    else element.setAttribute('sizing-mode', to.sizingMode);
  }
  for (const key of BOUND_KEYS) {
    const attribute = BOUND_ATTRIBUTES[key];
    if (to[key] === 0) element.removeAttribute(attribute);
    else if (to[key] !== from[key] || !element.hasAttribute(attribute)) {
      element.setAttribute(attribute, String(to[key]));
    }
  }
}

function childElements(element: Element, tag: string): Element[] {
  return Array.from(element.childNodes).filter(
    (node): node is Element => node.nodeType === 1 && node.nodeName === tag,
  );
}

/**
 * Each dashboard's and storyboard's own `<size>`. Device layouts carry their own `<size>` inside
 * `<devicelayout>`, which Desktop does not validate this way, so they are never returned.
 */
export function dashboardSizeElements(
  doc: Document,
): Array<{ dashboard: Element; size: Element; label: string }> {
  return Array.from(doc.getElementsByTagName('dashboard')).flatMap((dashboard) => {
    const isStoryboard =
      dashboard.getAttribute('type') === 'storyboard' ||
      dashboard.getAttribute('type-v2') === 'storyboard';
    const label = `${isStoryboard ? 'Storyboard' : 'Dashboard'} "${dashboard.getAttribute('name') ?? ''}"`;
    return childElements(dashboard, 'size').map((size) => ({ dashboard, size, label }));
  });
}

function parse(xml: string): Document {
  return new DOMParser({
    onError: (level, message) => {
      if (level !== 'warning') throw new Error(message);
    },
  }).parseFromString(xml, 'text/xml');
}

export interface NormalizeDashboardSizesResult {
  xml: string;
  /** One warning per repaired `<size>`; empty when nothing changed. */
  issues: ValidationIssue[];
}

/**
 * Repairs every invalid dashboard or storyboard `<size>` in a workbook or a bare fragment. Returns
 * the input unchanged when nothing needs repair or the XML does not parse, and reserializes only
 * when something changed. Idempotent.
 */
export function normalizeDashboardSizes(xml: string): NormalizeDashboardSizesResult {
  // Cheap exit: most documents carry only valid sizes, so skip the parse when none could exist.
  if (!xml.includes('<dashboard')) return { xml, issues: [] };
  let doc: Document;
  try {
    doc = parse(xml);
  } catch {
    return { xml, issues: [] };
  }
  const issues: ValidationIssue[] = [];
  for (const { size: element, label, dashboard } of dashboardSizeElements(doc)) {
    const note = unknownSizingModeNote(element);
    const before = readDashboardSize(element);
    if (before === undefined) continue;
    const after = repairDashboardSize(before);
    if (after === undefined) continue;
    writeDashboardSize(element, before, after);
    issues.push({
      ruleId: DASHBOARD_SIZE_NORMALIZED_RULE_ID,
      severity: 'warning',
      message:
        `${label} had an invalid size that Desktop rejects with error 6A063CF5 (${dashboardSizeRequirement(before)}).${note} ` +
        `Changed ${describeDashboardSize(before)} to ${describeDashboardSize(after)} before the apply.`,
      xpath: dashboardSizeXpath(dashboard),
      suggestion: `Write ${describeDashboardSize(after)} in later edits so the size is applied as sent.`,
    });
  }
  if (issues.length === 0) return { xml, issues };
  log({
    level: 'warning',
    message: 'Normalized invalid dashboard sizes before apply',
    logger: 'dashboardSize',
    data: issues.map(({ message }) => message),
  });
  return { xml: new XMLSerializer().serializeToString(doc), issues };
}
