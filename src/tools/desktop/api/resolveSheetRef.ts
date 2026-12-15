import { Ok } from 'ts-results-es';

import { resolveItemByNameOrId } from '../../../desktop/externalApi/toolUtils.js';
import { SheetKind, SheetRef } from '../../../desktop/externalApi/types.js';
import { runExternalApiReadTool } from '../../../desktop/wrappers/readHarness.js';

export type ResolvedSheetRef = {
  ref: SheetRef;
  previousName: string;
  worksheetCount: number | undefined;
};

/**
 * Resolve a sheet id, or a name as a fallback, against the live worksheet, dashboard, and storyboard inventories,
 * tagging the match with its {@link SheetKind}.
 */
export async function resolveSheetRef({
  session,
  sheet,
  kind,
  extra,
}: {
  session: string | undefined;
  sheet: string;
  kind?: SheetKind;
  extra: Parameters<typeof runExternalApiReadTool>[0]['extra'];
}): ReturnType<typeof runExternalApiReadTool<ResolvedSheetRef>> {
  return await runExternalApiReadTool<ResolvedSheetRef>({
    session,
    extra,
    callback: async (_executor, _signal, read) => {
      const tagged: Array<{ id: string; name: string; kind: SheetKind }> = [];
      let worksheetCount: number | undefined;

      if (kind === undefined || kind === 'worksheet') {
        const worksheets = await read(
          'worksheet list',
          async (executor, signal) => await executor.listWorksheets(signal),
        );
        if (worksheets.isErr()) {
          return worksheets;
        }
        const worksheetItems = worksheets.value.worksheets ?? [];
        worksheetCount = worksheetItems.length;
        tagged.push(
          ...worksheetItems.map((w) => ({ id: w.id, name: w.name, kind: 'worksheet' as const })),
        );
      }

      if (kind === undefined || kind === 'dashboard') {
        const dashboards = await read(
          'dashboard list',
          async (executor, signal) => await executor.listDashboards(signal),
        );
        if (dashboards.isErr()) {
          return dashboards;
        }
        tagged.push(
          ...(dashboards.value.dashboards ?? []).map((d) => ({
            id: d.id,
            name: d.name,
            kind: 'dashboard' as const,
          })),
        );
      }

      if (kind === undefined || kind === 'storyboard') {
        const storyboards = await read(
          'storyboard list',
          async (executor, signal) => await executor.listStoryboards(signal),
        );
        if (storyboards.isErr()) {
          return storyboards;
        }
        tagged.push(
          ...(storyboards.value.storyboards ?? []).map((s) => ({
            id: s.id,
            name: s.name,
            kind: 'storyboard' as const,
          })),
        );
      }

      const resolved = resolveItemByNameOrId(kind ? SHEET_LABEL[kind] : 'Sheet', sheet, tagged);
      if (resolved.isErr()) {
        return resolved.error.toErr();
      }
      return new Ok({
        ref: { kind: resolved.value.kind, id: resolved.value.id },
        previousName: resolved.value.name,
        worksheetCount,
      });
    },
  });
}

const SHEET_LABEL: Record<SheetKind, string> = {
  worksheet: 'Worksheet',
  dashboard: 'Dashboard',
  storyboard: 'Storyboard',
};
