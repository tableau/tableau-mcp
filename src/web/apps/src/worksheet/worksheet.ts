import './worksheet.css';

import { App } from '@modelcontextprotocol/ext-apps';

import pkg from '../../../../../package.json';
import { aggregateFunction } from '../../../../utils/summaryColumnName.js';
import { WORKSHEET_PREVIEW_MAX_ROWS } from '../../../../utils/worksheetPreviewRows.js';
import type { WORKSHEET_VIEW_TOOLS } from '../../../../utils/worksheetViewTools.js';
import { askModel, validLaunch } from './askModel.js';
import { contextText, type PreviewShown } from './modelContext.js';

type Target = { session: string; worksheetName: string; maxRows: number };
type Summary = {
  worksheet: { id: string; name: string };
  truncated: boolean | null;
  repeatedRows?: unknown;
  summaryData: { columns: { name?: string; dataType?: string }[]; rows: unknown[][] };
};

const app = new App({ name: 'Tableau worksheet', version: pkg.version });
const title = document.querySelector('h1')!;
const status = document.querySelector('p')!;
const data = document.querySelector<HTMLElement>('#data')!;
const button = document.querySelector<HTMLButtonElement>('#refresh')!;
let target: Target | undefined;

const ask = document.querySelector<HTMLElement>('#ask')!;
const unavailable = document.querySelector<HTMLElement>('#unavailable')!;
const sortControls = document.querySelector<HTMLElement>('#sort-controls')!;
const field = document.querySelector<HTMLSelectElement>('#field')!;
const direction = document.querySelector<HTMLSelectElement>('#direction')!;
const sort = document.querySelector<HTMLButtonElement>('#sort')!;
const top = document.querySelector<HTMLButtonElement>('#top')!;
const consent = document.querySelector<HTMLElement>('#consent')!;
const sent = document.querySelector<HTMLElement>('#sent')!;

type Refine = {
  id: string;
  target?: { ref: string };
  sortBy: { label: string }[];
  topN: { ok: boolean };
};

function updateConsent(): void {
  const order = direction.value === 'desc' ? 'largest' : 'smallest';
  consent.textContent =
    field.selectedIndex < 0
      ? ''
      : `Asks chat: sort by ${field.options[field.selectedIndex].textContent}, ${order} first.`;
}

function resetRequests(): void {
  ask.hidden = unavailable.hidden = sortControls.hidden = top.hidden = true;
  field.replaceChildren();
  direction.value = 'desc';
  sort.disabled = top.disabled = false;
  consent.textContent = sent.textContent = '';
  sort.onclick = top.onclick = null;
}

function prepareRequests(current: Target, refine: Refine | undefined): void {
  if (!refine) return;
  const launch = {
    session: current.session,
    worksheetId: current.worksheetName,
    refineId: refine.id,
  };
  if (!validLaunch(launch)) return;
  const options = refine.sortBy;
  const canSort =
    !!refine.target &&
    Array.isArray(options) &&
    options.length > 0 &&
    options.every((option) => typeof option?.label === 'string');
  if (!canSort && refine.topN?.ok !== true) return;
  if (canSort) {
    sortControls.hidden = false;
    options.forEach(({ label }, i) => field.add(new Option(label, String(i + 1))));
    updateConsent();
  }
  top.hidden = refine.topN?.ok !== true;

  async function send(kind: 'sort' | 'top'): Promise<void> {
    if (target !== current || ask.hidden || (kind === 'sort' ? sortControls.hidden : top.hidden))
      return;
    const text = askModel(
      launch,
      kind === 'top'
        ? { kind }
        : { kind, option: Number(field.value), count: options.length, direction: direction.value },
    );
    if (!text) return;
    sent.textContent = '';
    sort.disabled = top.disabled = true;
    try {
      const reply = await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
      if (target !== current || !reply) return;
      sent.textContent = reply.isError ? 'Not sent.' : 'Sent to chat.';
      if (kind === 'top' && !reply.isError) top.hidden = true;
    } catch {
      // Without a reply, delivery is unknown.
    } finally {
      if (target === current) sort.disabled = top.disabled = false;
    }
  }
  sort.onclick = () => void send('sort');
  top.onclick = () => void send('top');
}

function showRequests(): void {
  if (sortControls.hidden && top.hidden) return;
  try {
    ask.hidden = !app.getHostCapabilities()?.message?.text;
    unavailable.hidden = !ask.hidden;
  } catch {
    ask.hidden = true;
  }
}

field.addEventListener('change', updateConsent);
direction.addEventListener('change', updateConsent);

function sendContext(current: Target, shown: PreviewShown): void {
  const text = contextText(current.session, current.worksheetName, shown);
  if (text === undefined) return;
  try {
    if (!app.getHostCapabilities()?.updateModelContext?.text) return;
    void app.updateModelContext({ content: [{ type: 'text', text }] }).catch(() => undefined);
  } catch {
    // The SDK can also throw synchronously, for example in strict mode.
  }
}

const measureFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const labelFormat = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2,
  useGrouping: false,
});

function format(v: unknown, isMeasure: boolean): string {
  return typeof v === 'number' && Number.isFinite(v)
    ? (isMeasure ? measureFormat : labelFormat).format(v)
    : String(v ?? '—');
}

function render({ columns, rows }: Summary['summaryData']): void {
  const table = document.createElement('table');
  table.setAttribute('aria-labelledby', 'sheet');
  const header = table.createTHead().insertRow();
  const numeric = columns.map(({ dataType }, index) =>
    dataType
      ? /^(real|integer|int|double|float|number|decimal)$/i.test(dataType)
      : rows.some((row) => typeof row[index] === 'number'),
  );
  const measures = columns.map(({ name }, index) => {
    const aggregate = aggregateFunction(name ?? '');
    return numeric[index] && aggregate !== undefined && aggregate !== 'ATTR';
  });
  const barColumn = measures.indexOf(true);
  const barValues = barColumn === -1 ? [] : rows.map((row) => row[barColumn]);
  const values = barValues.map((value) => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value)))
      return Number(value);
    return 0;
  });
  // Reserve equal label space so a shorter number cannot lengthen its bar.
  const labelWidth = Math.max(0, ...barValues.map((value) => format(value, true).length));
  const low = Math.min(0, ...values);
  const range = Math.max(0, ...values) - low || 1;
  columns.forEach((column, index) => {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = column.name || `Column ${index + 1}`;
    if (numeric[index]) th.className = 'number';
    header.append(th);
  });

  const body = table.createTBody();
  rows.forEach((row, i) => {
    const tr = body.insertRow();
    columns.forEach((_, j) => {
      const cell = tr.insertCell();
      const value = row[j];
      if (numeric[j]) cell.className = 'number';
      const label = document.createElement('span');
      label.textContent = format(value, measures[j]);
      if (j !== barColumn) {
        cell.append(label);
        return;
      }
      label.style.minWidth = `${labelWidth}ch`;
      const group = document.createElement('div');
      group.className = 'measure';
      const track = document.createElement('span');
      track.className = 'track';
      track.setAttribute('aria-hidden', 'true');
      const bar = document.createElement('span');
      bar.className = values[i] < 0 ? 'bar negative' : 'bar';
      bar.style.left = `${(100 * (Math.min(0, values[i]) - low)) / range}%`;
      bar.style.width = `${(100 * Math.abs(values[i])) / range}%`;
      track.append(bar);
      group.append(track, label);
      cell.append(group);
    });
  });
  data.replaceChildren(table);
}

function repeatNote(repeatedRows: unknown): string {
  if (
    !repeatedRows ||
    typeof repeatedRows !== 'object' ||
    !('copiesKept' in repeatedRows) ||
    Object.keys(repeatedRows).length !== 1
  ) {
    return '';
  }
  const { copiesKept } = repeatedRows;
  if (typeof copiesKept !== 'number' || !Number.isInteger(copiesKept) || copiesKept <= 0) return '';
  return ` · ${copiesKept} ${copiesKept === 1 ? 'row repeats' : 'rows repeat'} an earlier row`;
}

async function refresh(current: Target): Promise<void> {
  button.disabled = true;
  ask.hidden = unavailable.hidden = true;
  status.textContent = 'Reading from Desktop…';
  try {
    const result = await app.callServerTool({
      name: 'get-summary-data' satisfies (typeof WORKSHEET_VIEW_TOOLS)[number],
      arguments: { ...current },
    });
    if (target !== current) return;
    const block = result.content[0];
    if (result.isError || block?.type !== 'text') throw new Error();
    const { worksheet, truncated, summaryData, repeatedRows } = JSON.parse(block.text) as Summary;
    if (worksheet.id !== current.worksheetName) throw new Error();
    title.textContent = worksheet.name;
    const { rows } = summaryData;
    const count = rows.length;
    if (!count) {
      status.textContent = 'No rows returned for this worksheet.';
      data.replaceChildren();
      showRequests();
      sendContext(current, { kind: 'empty' });
      return;
    }
    render({ columns: summaryData.columns, rows });
    const limitReached = truncated === true;
    const limit = limitReached ? ' · Preview limit reached' : '';
    const columns = summaryData.columns.length;
    status.textContent = `${count} ${count === 1 ? 'row' : 'rows'} · ${columns} ${columns === 1 ? 'column' : 'columns'}${repeatNote(repeatedRows)}${limit}`;
    showRequests();
    sendContext(current, { kind: 'rows', rows: count, columns, limitReached });
  } catch {
    if (target !== current) return;
    data.replaceChildren();
    title.textContent = 'Worksheet preview';
    status.textContent =
      'Could not read this worksheet. If the sheet was deleted or Desktop restarted, ask to show the worksheet again.';
    sendContext(current, { kind: 'failed' });
  } finally {
    if (target === current) button.disabled = false;
  }
}

button.addEventListener('click', () => {
  if (target) void refresh(target);
});

app.ontoolresult = ({ isError, structuredContent }) => {
  target = undefined;
  resetRequests();
  button.disabled = true;
  data.replaceChildren();
  title.textContent = 'Worksheet preview';
  const { session, worksheet, maxRows, refine } = (structuredContent ?? {}) as Record<
    string,
    unknown
  >;
  if (
    isError ||
    typeof session !== 'string' ||
    !worksheet ||
    typeof worksheet !== 'object' ||
    !('id' in worksheet) ||
    typeof worksheet.id !== 'string' ||
    typeof maxRows !== 'number' ||
    !Number.isInteger(maxRows) ||
    maxRows < 1 ||
    maxRows > WORKSHEET_PREVIEW_MAX_ROWS
  ) {
    status.textContent = 'Could not open the preview. Run show-worksheet-data again.';
    return;
  }
  target = { session, worksheetName: worksheet.id, maxRows };
  prepareRequests(target, refine as Refine | undefined);
  void refresh(target);
};

app.connect().catch(() => {
  status.textContent = 'This host could not connect to the worksheet view.';
});
