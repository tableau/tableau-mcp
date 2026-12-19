export type PreviewShown =
  | { kind: 'rows'; rows: number; columns: number; limitReached: boolean }
  | { kind: 'empty' }
  | { kind: 'failed' };

const SESSION = /^\d{1,10}$/;
const GUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
// Desktop worksheet ids are GUIDs; anything else could be text from the workbook file.
const WORKSHEET_ID = new RegExp(`^(?:\\{${GUID}\\}|${GUID})$`, 'i');

export function validPreview(session: string, worksheetId: string): boolean {
  return (
    typeof session === 'string' &&
    typeof worksheetId === 'string' &&
    SESSION.test(session) &&
    WORKSHEET_ID.test(worksheetId)
  );
}

export function contextText(
  session: string,
  worksheetId: string,
  shown: PreviewShown,
): string | undefined {
  if (!validPreview(session, worksheetId)) return undefined;

  const preview = `The worksheet preview (session ${session}, worksheet id ${worksheetId})`;
  if (shown.kind === 'failed')
    return `${preview} could not read the worksheet and shows the user no rows.`;
  if (shown.kind === 'empty')
    return `${preview} shows the user no rows: the worksheet returned none.`;

  const { rows, columns, limitReached } = shown;
  const rowCount = `${rows} ${rows === 1 ? 'row' : 'rows'}`;
  const limit = limitReached ? ' (the preview limit; the sheet may have more)' : '';
  const columnCount = `${columns} ${columns === 1 ? 'column' : 'columns'}`;
  return `${preview} shows the user ${rowCount}${limit} and ${columnCount}. This update does not include their values.`;
}
