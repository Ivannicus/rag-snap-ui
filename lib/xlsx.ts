import type { Alignment, Borders, Fill, Font, RichText, Worksheet } from 'exceljs';
import { explicitLabel } from './sectioning';
import type { ParsedQAFile, QAItem } from './types';
import { isUnanswered } from './utils';

/**
 * The client-facing Excel export: the document as it should go to the customer, formatted to be sent
 * as it is.
 *
 * CSV cannot carry any of this — widths, wrapping, alignment and fonts are not part of the format, so a
 * spreadsheet app opens a CSV with its own defaults whatever we write. `.xlsx` is the format that can.
 *
 * What goes in, deliberately: the question id, the question and the final answer (the edited answer when
 * there is one, otherwise the AI's). Nothing internal — no judge verdicts, ratings, approvals or comments.
 * Unanswered questions are included, with the answer cell left blank rather than carrying the model's
 * "The provided context does not contain…" refusal, which is not something to send a customer.
 *
 * Everything that sizes the sheet is derived from the content (`ExportColumn` widths from the text in
 * each column, row heights from how much each cell wraps), so the same builder suits a five-word FAQ and
 * a page-long RFP answer, and keeps working as columns are added. ExcelJS is about 1 MB, so it is loaded
 * only when an export runs — see `buildClientXlsx`.
 */

export interface ClientXlsxInput {
  data: ParsedQAFile;
  editedAnswers: Record<string, string>;
  /** Shown as the sheet's title row. The project's name. */
  title: string;
}

type ColumnKind = 'id' | 'short' | 'long';

interface ExportColumn {
  header: string;
  /** `id` and `short` are sized to their content; `long` columns share what is left of the page. */
  kind: ColumnKind;
  value: (item: QAItem) => string;
  /** Render the answer's markdown (bold, italic, underline, lists) as Excel rich text. */
  markdown?: boolean;
}

/** The final answer a client receives: the human's edit when there is one, else the AI's, blank if none. */
function finalAnswer(item: QAItem, editedAnswers: Record<string, string>): string {
  const edited = editedAnswers[item.id];
  if (edited !== undefined) return edited;
  return isUnanswered(item.answer) ? '' : item.answer;
}

// ── Layout constants ──────────────────────────────────────────────────────────────────────────────
// Widths are Excel's units, roughly one "0" character of the body font. A landscape page fitted to
// width reads comfortably at about this many units in total; long columns share what the fixed ones
// leave of it.
const PAGE_WIDTH = 150;
const LONG_MIN = 28;
const LONG_MAX = 95;
/** Average prose characters per width unit in 11pt Calibri, kept a little low so heights overshoot rather than clip. */
const CHARS_PER_UNIT = 1.05;
const LINE_HEIGHT_PT = 15;
const CELL_PADDING_PT = 8;
/** Excel's own maximum row height. A cell taller than this still holds all its text; it scrolls in Excel. */
const MAX_ROW_PT = 409;
/** Excel refuses cells longer than this. */
const MAX_CELL_CHARS = 32767;

const FONT = 'Calibri';
const BODY_FONT: Partial<Font> = { name: FONT, size: 11, color: { argb: 'FF262626' } };
const HEADER_FONT: Partial<Font> = { name: FONT, size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
const HEADER_FILL: Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF333333' } };
const SECTION_FONT: Partial<Font> = { name: FONT, size: 12, bold: true, color: { argb: 'FF262626' } };
const SECTION_FILL: Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEDED' } };
const BORDER_COLOUR = { argb: 'FFD9D9D9' };
const BORDERS: Partial<Borders> = {
  top: { style: 'thin', color: BORDER_COLOUR },
  left: { style: 'thin', color: BORDER_COLOUR },
  bottom: { style: 'thin', color: BORDER_COLOUR },
  right: { style: 'thin', color: BORDER_COLOUR },
};
// One character of indent keeps the text off the cell's left border, which it otherwise touches.
const CELL_ALIGN: Partial<Alignment> = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 1 };
const ID_ALIGN: Partial<Alignment> = { vertical: 'middle', horizontal: 'center', wrapText: true };

// ── Markdown → rich text ─────────────────────────────────────────────────────────────────────────
// The same syntax the answer editor writes: **bold**, *italic*, <u>underline</u>, and `- ` / `1. ` list
// lines. No regex lookbehind — see CLAUDE.md: Safari before 16.4 cannot parse one, and that would take
// down the module, not just the export.
const BULLET = /^\s*[-*]\s+/;
const INLINE = /\*\*(.+?)\*\*|<u>(.+?)<\/u>|\*([^\s*](?:[^*]*?[^\s*])?)\*/g;

/** One answer as display lines: bullets drawn as "•", runs of blank lines collapsed to one. */
function displayLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(BULLET.test(line) ? `• ${line.replace(BULLET, '')}` : line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

function stripInline(line: string): string {
  return line.replace(INLINE, (_m, b?: string, u?: string, i?: string) => b ?? u ?? i ?? '');
}

/** The answer as Excel rich text, or as a plain string when it carries no inline formatting at all. */
function richAnswer(text: string): string | { richText: RichText[] } {
  const lines = displayLines(text);
  if (!lines.some((line) => { INLINE.lastIndex = 0; return INLINE.test(line); })) return lines.join('\n');

  const runs: RichText[] = [];
  const push = (t: string, extra: Partial<Font> = {}) => {
    if (t) runs.push({ text: t, font: { ...BODY_FONT, ...extra } });
  };
  lines.forEach((line, n) => {
    if (n > 0) push('\n');
    let last = 0;
    INLINE.lastIndex = 0;
    for (let m = INLINE.exec(line); m; m = INLINE.exec(line)) {
      push(line.slice(last, m.index));
      if (m[1] !== undefined) push(m[1], { bold: true });
      else if (m[2] !== undefined) push(m[2], { underline: true });
      else push(m[3], { italic: true });
      last = m.index + m[0].length;
    }
    push(line.slice(last));
  });
  return { richText: runs };
}

/** What a cell displays, as plain text — for measuring, whatever is actually written. */
function displayText(column: ExportColumn, item: QAItem): string {
  const value = column.value(item);
  return column.markdown ? displayLines(value).map(stripInline).join('\n') : value;
}

// ── Sizing ───────────────────────────────────────────────────────────────────────────────────────

function longestLine(text: string): number {
  return text.split('\n').reduce((max, line) => Math.max(max, line.length), 0);
}

/**
 * Column widths from the content. Fixed columns fit their longest value (within bounds); long columns
 * split what is left of the page in proportion to how much text they hold (square-rooted, so a column of
 * essays does not starve one of sentences), and never grow wider than their longest line needs.
 */
function columnWidths(columns: ExportColumn[], texts: string[][]): number[] {
  const widths = columns.map((column, c) => {
    const longest = Math.max(column.header.length, ...texts.map((row) => longestLine(row[c])));
    if (column.kind === 'id') return clamp(longest + 3, 7, 16);
    if (column.kind === 'short') return clamp(longest + 3, 10, 30);
    return 0;
  });

  const longCols = columns.map((column, c) => (column.kind === 'long' ? c : -1)).filter((c) => c >= 0);
  const fixed = widths.reduce((sum, w) => sum + w, 0);
  const budget = Math.max(PAGE_WIDTH - fixed, LONG_MIN * longCols.length);
  const weights = longCols.map((c) => {
    const total = texts.reduce((sum, row) => sum + row[c].length, 0);
    return Math.sqrt(Math.max(total / Math.max(texts.length, 1), 1));
  });
  const weightSum = weights.reduce((sum, w) => sum + w, 0) || 1;

  longCols.forEach((c, n) => {
    const share = (budget * weights[n]) / weightSum;
    const needed = Math.max(columns[c].header.length, ...texts.map((row) => longestLine(row[c]))) + 3;
    widths[c] = clamp(Math.min(share, needed), Math.min(LONG_MIN, needed), LONG_MAX);
  });
  return widths.map((w) => Math.round(w));
}

/** How many lines a cell of this width wraps its text onto. */
function wrappedLines(text: string, width: number): number {
  // Less the indent on the left and a character's slack on the right.
  const perLine = Math.max(Math.floor((width - 3) * CHARS_PER_UNIT), 1);
  return text
    .split('\n')
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / perLine)), 0);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

function cap(text: string): string {
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS - 1)}…` : text;
}

// ── The workbook ─────────────────────────────────────────────────────────────────────────────────

/**
 * Producer section labels, when every question carries one — the client's own headings, in their order.
 * Not `resolveSections`: that also splits sections into 10-question parts and infers topics for files
 * with no labels, which are the app's working units, not the customer's document structure.
 */
function sectionLabels(items: QAItem[]): (string | undefined)[] | null {
  const labels = items.map(explicitLabel);
  return labels.every((label) => label !== undefined) && new Set(labels).size > 1 ? labels : null;
}

function styleTable(sheet: Worksheet, rowNumber: number, columns: ExportColumn[]) {
  const row = sheet.getRow(rowNumber);
  columns.forEach((column, c) => {
    const cell = row.getCell(c + 1);
    cell.border = BORDERS;
    cell.alignment = column.kind === 'id' ? ID_ALIGN : CELL_ALIGN;
    if (!cell.font) cell.font = BODY_FONT;
  });
}

export async function buildClientXlsx({ data, editedAnswers, title }: ClientXlsxInput): Promise<Blob> {
  // Loaded on demand: the library is the size of the rest of the app, and only an export needs it.
  const mod = await import('exceljs');
  const { Workbook } = (mod as unknown as { default?: typeof mod }).default ?? mod;

  const columns: ExportColumn[] = [
    { header: 'ID', kind: 'id', value: (item) => item.id },
    { header: 'Question', kind: 'long', value: (item) => item.question },
    { header: 'Response', kind: 'long', value: (item) => finalAnswer(item, editedAnswers), markdown: true },
  ];

  const items = data.items;
  const texts = items.map((item) => columns.map((column) => displayText(column, item)));
  const widths = columnWidths(columns, texts);
  const sections = sectionLabels(items);
  const lastCol = columns.length;

  const workbook = new Workbook();
  workbook.creator = 'RAG Snap';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Responses', {
    pageSetup: {
      paperSize: 9, // A4
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
    },
    headerFooter: { oddFooter: '&L&8&K666666' + title.replace(/&/g, '&&') + '&R&8&K666666Page &P of &N' },
    properties: { defaultRowHeight: LINE_HEIGHT_PT + CELL_PADDING_PT },
  });
  sheet.columns = widths.map((width) => ({ width }));

  // Title block: the project's name and what the sheet holds, above the table.
  sheet.mergeCells(1, 1, 1, lastCol);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { name: FONT, size: 16, bold: true, color: { argb: 'FF262626' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(1).height = 28;

  sheet.mergeCells(2, 1, 2, lastCol);
  const subtitle = sheet.getCell(2, 1);
  const dateText = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  subtitle.value = `${items.length} question${items.length === 1 ? '' : 's'} · ${dateText}`;
  subtitle.font = { name: FONT, size: 10, color: { argb: 'FF666666' } };
  subtitle.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(2).height = 18;

  const headerRowNumber = 4;
  const header = sheet.getRow(headerRowNumber);
  columns.forEach((column, c) => {
    const cell = header.getCell(c + 1);
    cell.value = column.header;
    cell.font = HEADER_FONT;
    cell.fill = HEADER_FILL;
  });
  header.height = 22;
  styleTable(sheet, headerRowNumber, columns);

  let rowNumber = headerRowNumber;
  let currentSection: string | undefined;
  items.forEach((item, i) => {
    // A heading row wherever the producer's section changes, spanning the table.
    if (sections && sections[i] !== currentSection) {
      currentSection = sections[i];
      rowNumber += 1;
      sheet.mergeCells(rowNumber, 1, rowNumber, lastCol);
      const cell = sheet.getCell(rowNumber, 1);
      cell.value = currentSection;
      cell.font = SECTION_FONT;
      cell.fill = SECTION_FILL;
      cell.border = BORDERS;
      cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      sheet.getRow(rowNumber).height = 24;
    }

    rowNumber += 1;
    const row = sheet.getRow(rowNumber);
    columns.forEach((column, c) => {
      const raw = cap(column.value(item));
      row.getCell(c + 1).value = column.markdown ? richAnswer(raw) : raw;
    });
    const lines = Math.max(...texts[i].map((text, c) => wrappedLines(text, widths[c])));
    row.height = clamp(lines * LINE_HEIGHT_PT + CELL_PADDING_PT, LINE_HEIGHT_PT + CELL_PADDING_PT, MAX_ROW_PT);
    styleTable(sheet, rowNumber, columns);
  });

  // Keep the column headings on screen while scrolling, and on every printed page.
  sheet.views = [{ state: 'frozen', ySplit: headerRowNumber, showGridLines: false }];
  sheet.pageSetup.printTitlesRow = `${headerRowNumber}:${headerRowNumber}`;

  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

/** `results-export.xlsx` for a source filename of `results.json`. */
export function xlsxFilenameFor(sourceFilename: string | null): string {
  const stem = sourceFilename ? sourceFilename.replace(/\.json$/i, '') : 'results';
  return `${stem}-export.xlsx`;
}
