import { Element as XmlElement } from '@xmldom/xmldom';

import { log } from '../../logging/logger.js';
import { parseXml } from '../validation/rules/parseXml.js';
import { type ValidationIssue } from '../validation/types.js';
import { normalizeParsedXmlName } from '../xmlElement.js';

export type DroppedAddInSettings = {
  addInId: string;
  instanceId: string;
  sheetName: string;
  keys: string[];
  /** The incoming file could not be parsed, so its extensions could not be checked. */
  unreadable?: true;
};

type AddInInfo = { addInId: string; instanceId: string; sheetName: string; keys: Set<string> };

const MAX_LISTED_KEYS = 5;
const MAX_KEY_CHARS = 80;
const MAX_LISTED_NAMES = 10;

const sameSheet = (a: AddInInfo, b: AddInInfo): boolean =>
  normalizeParsedXmlName(a.sheetName) === normalizeParsedXmlName(b.sheetName);

/**
 * Saved extension settings in `liveXml` that `fragmentXml` would erase. Live add-ins sharing an
 * instance-id and enclosing sheet are one group (keys unioned). Candidates are the fragment
 * add-ins with that instance-id in the same sheet. If there are none, they are the fragment
 * add-ins with that instance-id in a sheet that holds no live copy of it (a renamed or moved
 * sheet). A sheet keeping its own live copy of a shared instance-id, with or without keys, is not
 * a stand-in. If there are still none, they are the fragment add-ins with no instance-id and the
 * same add-in-id, only when that add-in-id has one live instance-id. No candidates passes; the
 * candidates' union of keys must hold every live key. An incoming file that does not parse, over
 * live saved settings, is refused (`unreadable`). Returns keys only, never values.
 */
export function droppedAddInSettings(liveXml: string, fragmentXml: string): DroppedAddInSettings[] {
  if (!liveXml.includes('<add-in')) return [];
  const liveAddIns = readAddIns(liveXml);
  if (liveAddIns === undefined) {
    log({
      level: 'debug',
      message: 'Add-in settings check skipped: live document not parseable',
      logger: 'workbookCommands',
    });
    return [];
  }
  const groups = groupByInstance(liveAddIns);
  if (groups.every((group) => group.keys.size === 0)) return [];
  const fragment = readAddIns(fragmentXml);
  if (fragment === undefined) {
    return [{ addInId: '', instanceId: '', sheetName: '', keys: [], unreadable: true }];
  }

  const instanceCount = (addInId: string): number =>
    new Set(
      groups
        .map((group, index) => ({ group, index }))
        .filter(({ group }) => group.addInId === addInId)
        .map(({ group, index }) => (group.instanceId === '' ? `anon:${index}` : group.instanceId)),
    ).size;

  const dropped: DroppedAddInSettings[] = [];
  for (const group of groups) {
    if (group.keys.size === 0) continue;
    let candidates: AddInInfo[] = [];
    if (group.instanceId !== '') {
      const sameInstance = fragment.filter(
        (candidate) => candidate.instanceId === group.instanceId,
      );
      const inSheet = sameInstance.filter((candidate) => sameSheet(candidate, group));
      // A copy in a sheet that holds this instance-id live belongs to that sheet's own group.
      const unclaimed = sameInstance.filter(
        (candidate) =>
          !groups.some(
            (other) => other.instanceId === group.instanceId && sameSheet(other, candidate),
          ),
      );
      candidates = inSheet.length > 0 ? inSheet : unclaimed;
    }
    if (candidates.length === 0 && instanceCount(group.addInId) === 1) {
      candidates = fragment.filter(
        (candidate) => candidate.instanceId === '' && candidate.addInId === group.addInId,
      );
    }
    if (candidates.length === 0) continue;
    const kept = new Set(candidates.flatMap((candidate) => [...candidate.keys]));
    const keys = [...group.keys].filter((key) => !kept.has(key));
    if (keys.length > 0) {
      dropped.push({
        addInId: group.addInId,
        instanceId: group.instanceId,
        sheetName: group.sheetName,
        keys,
      });
    }
  }
  return dropped;
}

function groupByInstance(addIns: AddInInfo[]): AddInInfo[] {
  const groups: AddInInfo[] = [];
  const byInstance = new Map<string, AddInInfo>();
  for (const addIn of addIns) {
    const groupKey = `${normalizeParsedXmlName(addIn.sheetName)}\u0000${addIn.instanceId}`;
    const existing = addIn.instanceId === '' ? undefined : byInstance.get(groupKey);
    if (!existing) {
      const group = { ...addIn, keys: new Set(addIn.keys) };
      groups.push(group);
      if (addIn.instanceId !== '') byInstance.set(groupKey, group);
      continue;
    }
    for (const key of addIn.keys) existing.keys.add(key);
  }
  return groups;
}

/**
 * Where the apply is aimed: one per-sheet document, or the whole workbook. A whole-workbook
 * apply comes from a cached file the caller edited, or from a document a tool built.
 */
export type AddInSettingsScope =
  | { kind: 'worksheet' | 'dashboard' | 'storyboard'; sheetName: string }
  | { kind: 'workbook'; source: 'cached-file' | 'tool' };

export function addInSettingsDroppedIssue(
  dropped: DroppedAddInSettings[],
  scope: AddInSettingsScope,
): ValidationIssue {
  if (dropped.some((entry) => entry.unreadable)) {
    return {
      ruleId: 'add-in-settings-dropped',
      severity: 'error',
      occurrenceCount: 1,
      message:
        "Could not read this file's extensions to check their saved settings: the XML did not parse. " +
        'Fix the XML and retry. No changes were sent to Tableau.',
    };
  }
  const total = dropped.reduce((sum, entry) => sum + entry.keys.length, 0);
  const keys = [...new Set(dropped.flatMap((entry) => entry.keys))];
  const listed = keys
    .slice(0, MAX_LISTED_KEYS)
    .map((key) => `'${cutKey(key)}'`)
    .join(', ');
  const more = keys.length > MAX_LISTED_KEYS ? ` and ${keys.length - MAX_LISTED_KEYS} more` : '';
  const ids = capList([...new Set(dropped.map((entry) => entry.addInId))]);
  const sheets = [
    ...new Set(
      scope.kind === 'workbook'
        ? dropped.map((entry) => entry.sheetName).filter((name) => name !== '')
        : [scope.sheetName],
    ),
  ];
  const where =
    sheets.length > 0 ? ` on ${capList(sheets.map((name) => `'${name}'`))}` : ' in the workbook';
  const reread =
    scope.kind !== 'workbook'
      ? `Re-read the sheet with get-xml (kind=${scope.kind}) and edit that file instead. `
      : scope.source === 'cached-file'
        ? 'Re-read the workbook with get-xml (no kind) and edit that file instead. '
        : 'This tool would rebuild that sheet without them. Build on a new sheet instead, or ask the user. ';
  return {
    ruleId: 'add-in-settings-dropped',
    severity: 'error',
    occurrenceCount: total,
    message:
      `This apply would erase ${keys.length} saved setting(s) of extension ${ids}${where}: ${listed}${more}. ` +
      reread +
      "An apply may change a saved setting's value but may not remove its key. " +
      'To load new extension code, rewrite the extension package and reload extensions instead. ' +
      'No changes were sent to Tableau.',
  };
}

function cutKey(key: string): string {
  const chars = Array.from(key);
  return chars.length > MAX_KEY_CHARS ? `${chars.slice(0, MAX_KEY_CHARS).join('')}…` : key;
}

function capList(items: string[]): string {
  const listed = items.slice(0, MAX_LISTED_NAMES).join(', ');
  return items.length > MAX_LISTED_NAMES
    ? `${listed} and ${items.length - MAX_LISTED_NAMES} more`
    : listed;
}

// Malformed XML is the well-formed-xml rule's to report; undefined tells the caller it was unreadable.
function readAddIns(xml: string): AddInInfo[] | undefined {
  const doc = parseXml(xml);
  if (!doc) return undefined;
  const elements = doc.getElementsByTagName('add-in') as unknown as ArrayLike<XmlElement> & {
    item(i: number): XmlElement | null;
  };
  const addIns: AddInInfo[] = [];
  for (let i = 0; i < elements.length; i++) {
    const element = elements.item(i);
    if (!element) continue;
    const keys = new Set<string>();
    for (const settings of childElements(element, 'instance-settings')) {
      for (const setting of childElements(settings, 'setting')) {
        keys.add(setting.getAttribute('key') ?? '');
      }
    }
    addIns.push({
      addInId: element.getAttribute('add-in-id') ?? '',
      instanceId: element.getAttribute('instance-id') ?? '',
      sheetName: enclosingSheetName(element),
      keys,
    });
  }
  return addIns;
}

function enclosingSheetName(element: XmlElement): string {
  for (let node = element.parentNode; node; node = node.parentNode) {
    if (node.nodeType !== 1) continue;
    const tag = (node as XmlElement).tagName;
    if (tag === 'worksheet' || tag === 'dashboard') {
      return (node as XmlElement).getAttribute('name') ?? '';
    }
  }
  return '';
}

function childElements(parent: XmlElement, tagName: string): XmlElement[] {
  const found: XmlElement[] = [];
  for (let i = 0; i < parent.childNodes.length; i++) {
    const child = parent.childNodes.item(i);
    if (child?.nodeType === 1 && (child as XmlElement).tagName === tagName) {
      found.push(child as XmlElement);
    }
  }
  return found;
}
