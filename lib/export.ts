import { markExported } from './savedFiles';
import { archiveProject } from './archive';
import { buildCsv, csvFilenameFor, downloadBlob, downloadCsv } from './csv';
import { buildClientXlsx, xlsxFilenameFor } from './xlsx';
import { auth } from './firebase';
import type { ParsedQAFile } from './types';

/**
 * Everything an export needs, gathered by whoever is doing the exporting.
 *
 * The header's `ExportButton` has all of it already — it is the open document's toolbar. The file
 * loader's per-row export has none of it and fetches it first (`getSavedFile` plus
 * `getSessionOverlays`), which is the only difference between the two paths.
 */
/**
 * `xlsx` is the client-facing, formatted spreadsheet (lib/xlsx.ts); `csv` the plain columns it always
 * was, for feeding another tool. Only the download differs — archiving and the export stamp are the same.
 */
export type ExportFormat = 'xlsx' | 'csv';

export interface ProjectExportInput {
  format: ExportFormat;
  data: ParsedQAFile;
  editedAnswers: Record<string, string>;
  ratings: Record<string, number>;
  contextUrls: Record<string, string>;
  /** The *source* JSON name. The download name is derived from it — see `exportFilenameFor`. */
  sourceFilename: string | null;
  /** Saved-file id. Null for a document that never came from the bank: nothing to archive or stamp. */
  docId: string | null;
  /**
   * The Excel file, built beforehand with `buildExportXlsx`. Required for `xlsx`: without it nothing is
   * downloaded. It is built ahead rather than here so that the download itself happens inside the click
   * that asked for it — see `exportProject`.
   */
  xlsx?: Blob | null;
}

export interface ProjectExportResult {
  /** Whether the download was *initiated* — see `downloadCsv` for why that is the strongest signal. */
  downloaded: boolean;
  /** What the browser was told to save it as. */
  downloadName: string;
  /**
   * Settles with the archive write. Null when there was no `docId` to archive under.
   *
   * Handed back rather than swallowed because the two callers word its failure differently, and it is
   * the one part of the bookkeeping worth reporting: it is the difference between being able to
   * re-download this project from the completed list later and not.
   */
  archived: Promise<void> | null;
}

/**
 * Build a project's CSV, hand it to the browser, and record that it happened.
 *
 * One implementation for both export paths — the header button and the file loader's per-row export —
 * for the same reason `lib/csv.ts` is shared: the archive entry a re-download is rebuilt from has to
 * match what was originally downloaded, and two copies of this would drift the first time either was
 * tuned.
 *
 * Two things are recorded, and both matter on the dashboard. The archive entry is what lets a
 * completed project still be listed, and its CSV rebuilt, after the `savedFiles` record is gone; the
 * stamp on the record is what distinguishes a project that was exported and kept from one nobody has
 * finished — and it is what the file loader now shows on each row.
 *
 * Neither is awaited and neither blocks the export: by the time they run the CSV is already on its way
 * to disk, and refusing to complete an export that has visibly happened because a bookkeeping write
 * failed would be worse than a missing archive row.
 */
export function exportFilenameFor(format: ExportFormat, sourceFilename: string | null): string {
  return format === 'xlsx' ? xlsxFilenameFor(sourceFilename) : csvFilenameFor(sourceFilename);
}

/** The Excel export's title row: the project's name, without its `.json`. */
function xlsxTitleFor(sourceFilename: string | null): string {
  return (sourceFilename ?? 'Results').replace(/\.json$/i, '');
}

/**
 * Build the client Excel file for `exportProject`. Async (ExcelJS is loaded on demand and writes its
 * buffer asynchronously), which is exactly why it is a separate step: the caller builds it while the
 * export dialog is open and hands the finished file to `exportProject` at the click.
 */
export function buildExportXlsx(input: {
  data: ParsedQAFile;
  editedAnswers: Record<string, string>;
  sourceFilename: string | null;
}): Promise<Blob> {
  return buildClientXlsx({
    data: input.data,
    editedAnswers: input.editedAnswers,
    title: xlsxTitleFor(input.sourceFilename),
  });
}

/**
 * Hand the file to the browser and record the export. **Synchronous on purpose.**
 *
 * The anchor click that starts a download has to happen while the user's click still counts as a user
 * action. Building the workbook here first (an import and a buffer write) put two awaits in front of
 * it, and a browser strict about that, or a slow build, could drop the download silently while
 * `downloadBlob` still reported it initiated. Export-and-remove would then have removed a project
 * whose file never arrived. So the Excel file comes in already built (`input.xlsx`), and nothing here
 * awaits before the download. `downloaded` still means "handed to the browser", which is what
 * export-and-remove waits on before removing anything.
 */
export function exportProject(input: ProjectExportInput): ProjectExportResult {
  const { format, data, editedAnswers, ratings, contextUrls, sourceFilename, docId } = input;
  const downloadName = exportFilenameFor(format, sourceFilename);

  const downloaded =
    format === 'xlsx'
      ? Boolean(input.xlsx) && downloadBlob(input.xlsx!, downloadName)
      : downloadCsv(buildCsv(data, { editedAnswers, ratings, contextUrls }), downloadName);
  if (!downloaded) return { downloaded: false, downloadName, archived: null };

  if (!docId) return { downloaded: true, downloadName, archived: null };

  const exportedBy = auth.currentUser?.displayName ?? auth.currentUser?.email ?? 'Unknown';
  const exportedByEmail = auth.currentUser?.email ?? '';

  const archived = archiveProject({
    // The *source* name, because that is what the completed list feeds back through `csvFilenameFor`
    // to rebuild this CSV. Storing the download name instead put a name that had already been through
    // it into it a second time, so a re-download came out as `results-export.csv-export.csv`. The
    // fallback mirrors `csvFilenameFor`'s own `results` stem, so a project with no source name still
    // re-downloads under the name it was exported as.
    filename: sourceFilename ?? 'results.json',
    exportedBy,
    exportedByEmail,
    data,
    editedAnswers,
    sourceSessionId: docId,
  }).then(() => undefined);

  void markExported(docId, exportedBy, exportedByEmail, Date.now()).catch(() => {});

  return { downloaded: true, downloadName, archived };
}
