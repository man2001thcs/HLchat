import { createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { Document, Packer, Paragraph } from 'docx';
import Excel from 'exceljs';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import type { Element } from '@xmldom/xmldom';
import yauzl from 'yauzl';

export const MAX_CELLS = 5_000;
export const MAX_OPS = 500;
const MAX_TEXT = 240_000;
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DOCUMENT_PATH = 'word/document.xml';
const ADDRESS = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;

export type Format = 'docx' | 'xlsx';
export type Operation = { type?: string; paragraph?: number; sheet?: string; address?: string; text?: string; formula?: string };
export type Generated = { reply: string; operations?: unknown[]; paragraphs?: unknown[]; rows?: unknown[][] };
export type EditResult = { applied: string[]; skipped: number[] };

export type FileTask =
  | { kind: 'inspect'; input: string; format: string }
  | { kind: 'pdfInspect'; input: string }
  | { kind: 'pdfEdit'; input: string; output: string; operations: unknown[] }
  | { kind: 'edit'; input: string; output: string; format: Format; operations: unknown[] }
  | { kind: 'create'; output: string; format: Format; result: Generated };

// Content type macro chỉ tính khi gắn với 1 phần THẬT có trong gói (Override PartName tồn tại). Bỏ qua <Default> và Override
// thừa: ExcelJS ghi sẵn Default "sheet.binary.macroEnabled.main" cho đuôi .xlsb dù tệp không có macro (sự cố 04/12 – tệp ERP xuất).
const MACRO_TYPE = /macroenabled|vbaproject|macrosheet/i;
export function macroContentTypes(xml: string, parts: Set<string>) {
  return [...xml.matchAll(/<Override\b[^>]*>/gi)].some(([tag]) => {
    const part = /PartName\s*=\s*"([^"]*)"/i.exec(tag)?.[1]?.replace(/^\//, '');
    const type = /ContentType\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? '';
    return part !== undefined && parts.has(part) && MACRO_TYPE.test(type);
  });
}

function checkArchive(path: string) {
  return new Promise<void>((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) return reject(error);
      let expanded = 0;
      let entries = 0;
      let contentTypesXml = '';
      const parts = new Set<string>();
      zip.on('entry', entry => {
        const fail = (error: Error) => { zip.close(); reject(error); };
        expanded += entry.uncompressedSize;
        if (++entries > 2048 || expanded > 80 * 1024 * 1024 || /vbaProject|macroSheets/i.test(entry.fileName)) {
          fail(new Error('Unsupported archive'));
          return;
        }
        if (entry.fileName.endsWith('/')) { zip.readEntry(); return; }
        parts.add(entry.fileName);
        const contentTypes = entry.fileName === '[Content_Types].xml';
        if (contentTypes && entry.uncompressedSize > 1024 * 1024) {
          fail(new Error('Unsupported content types'));
          return;
        }
        // Verify actual expanded sizes before libraries open the archive in memory.
        zip.openReadStream(entry, (readError, stream) => {
          if (readError) { fail(readError); return; }
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer) => { if (contentTypes) chunks.push(chunk); });
          stream.on('error', fail);
          stream.on('end', () => {
            if (contentTypes) contentTypesXml = Buffer.concat(chunks).toString('utf8');
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => {
        if (macroContentTypes(contentTypesXml, parts)) reject(new Error('Unsupported content types'));
        else resolve();
      });
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

async function readWord(input: string) {
  const zip = await JSZip.loadAsync(await readFile(input));
  const xml = await zip.file(DOCUMENT_PATH)?.async('string');
  if (!xml || /<!DOCTYPE/i.test(xml)) throw new Error('Unsupported Word XML');
  const document = new DOMParser({ onError: (_level, message) => { throw new Error(message); } })
    .parseFromString(xml, 'application/xml');
  const paragraphs = Array.from(document.getElementsByTagNameNS(WORD_NS, 'p'));
  return { zip, document, paragraphs };
}

function wordRuns(paragraph: Element) {
  const runs = Array.from(paragraph.children).filter(child => child.namespaceURI === WORD_NS && child.localName === 'r');
  if (Array.from(paragraph.children).some(child => child.namespaceURI !== WORD_NS || !['pPr', 'r'].includes(child.localName ?? ''))) return [];
  if (runs.some(run => Array.from(run.children).some(child => child.namespaceURI !== WORD_NS || !['rPr', 't'].includes(child.localName ?? '')))) return [];
  return runs.flatMap(run => Array.from(run.children).filter(child => child.localName === 't'));
}

async function readExcel(input: string) {
  const book = new Excel.Workbook();
  await book.xlsx.readFile(input);
  let count = 0;
  const sheets = book.worksheets.map(sheet => {
    const cells: Array<{ address: string; text: string; formula?: string }> = [];
    sheet.eachRow(row => row.eachCell(cell => {
      if (++count > MAX_CELLS) throw new Error('Too many cells');
      cells.push({ address: cell.address, text: cell.text.slice(0, 2000), formula: cell.formula?.slice(0, 2000) });
    }));
    return { name: sheet.name, rows: sheet.rowCount, columns: sheet.columnCount, cells };
  });
  return { book, sheets, count };
}

function safeFormula(formula: unknown): formula is string {
  if (typeof formula !== 'string' || formula.length > 2048 || !formula.startsWith('=')) return false;
  const code = formula.slice(1).replace(/"(?:[^"]|"")*"/g, '""');
  // Accept cell references and common operations in the current sheet. Named ranges
  // and arbitrary functions can refer to resources outside the workbook.
  const reference = /\$?[A-Z]{1,3}\$?[1-9][0-9]{0,6}/iy;
  const numeric = /(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?/iy;
  const functionName = /(?:SUM|AVERAGE|MIN|MAX|COUNT|COUNTA|IF|IFERROR|AND|OR|ROUND|ABS|SUMIF|COUNTIF|CONCAT|LEFT|RIGHT|LEN|TODAY|DATE|VLOOKUP|XLOOKUP)(?=\s*\()/iy;
  const token = /(?:TRUE\b|FALSE\b|""|[\s(),+*/^%&<>=-])/iy;
  if (!code.trim() || /[\[\]|]/.test(formula)) return false;
  for (let index = 0; index < code.length;) {
    const match = [functionName, reference, numeric, token].find(pattern => {
      pattern.lastIndex = index;
      return pattern.test(code);
    });
    if (!match) return false;
    index = match.lastIndex;
    if (match === reference && code[index] === ':') {
      reference.lastIndex = index + 1;
      if (!reference.test(code)) return false;
      index = reference.lastIndex;
    }
    if (match !== token && /[a-z0-9_.$]/i.test(code[index] ?? '')) return false;
  }
  return true;
}

async function edit(task: Extract<FileTask, { kind: 'edit' }>): Promise<EditResult> {
  if (task.operations.length > MAX_OPS) throw new Error('Too many operations');
  let apply: (op: Operation) => boolean;
  let save: () => Promise<unknown>;
  if (task.format === 'docx') {
    const { zip, document, paragraphs } = await readWord(task.input);
    apply = op => {
      if (op.type !== 'replaceParagraph' || !Number.isInteger(op.paragraph) || typeof op.text !== 'string'
        || op.text.length > 12000 || /[\x00-\x1f]/.test(op.text)) return false;
      const paragraph = paragraphs[op.paragraph!];
      if (!paragraph) return false;
      const [first, ...rest] = wordRuns(paragraph);
      if (!first) return false;
      first.textContent = op.text;
      first.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
      for (const item of rest) item.textContent = '';
      return true;
    };
    save = async () => {
      zip.file(DOCUMENT_PATH, new XMLSerializer().serializeToString(document));
      await pipeline(zip.generateNodeStream({ compression: 'DEFLATE' }), createWriteStream(task.output));
    };
  } else {
    const { book, sheets, count } = await readExcel(task.input);
    let cells = count;
    const bounds = new Map(sheets.map(sheet => [sheet.name, { ...sheet, added: false }]));
    apply = op => {
      if (typeof op.sheet !== 'string' || typeof op.address !== 'string' || !ADDRESS.test(op.address)) return false;
      const sheet = book.getWorksheet(op.sheet);
      const size = bounds.get(op.sheet);
      if (!sheet || !size) return false;
      const [, letters, digits] = /^([A-Z]+)(\d+)$/.exec(op.address)!;
      const col = [...letters].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0);
      const row = Number(digits);
      if (col > 16384 || row > size.rows) return false;
      const append = op.type === 'appendColumn' && !size.added && col === size.columns + 1 && row === 1;
      if (!append && (op.type !== 'setCell' || col > size.columns)) return false;
      if (op.formula !== undefined ? append || !safeFormula(op.formula) || op.text !== undefined
        : typeof op.text !== 'string' || op.text.length > 32767) return false;
      const existing = size.cells.some(cell => cell.address === op.address);
      const addedColumn = size.added && col === size.columns;
      if (!append && !existing && !addedColumn) return false;
      const cell = sheet.getCell(row, col);
      if (cell.isMerged || (cell.value === null && cells >= MAX_CELLS)) return false;
      if (cell.value === null) cells++;
      cell.value = op.formula === undefined ? op.text! : { formula: op.formula.slice(1) };
      if (append) {
        size.added = true;
        size.columns++;
      }
      return true;
    };
    save = () => book.xlsx.writeFile(task.output);
  }
  const skipped: number[] = [];
  const applied: string[] = [];
  task.operations.forEach((value, index) => {
    const op = value as Operation;
    if (!op || typeof op !== 'object' || !apply(op)) {
      skipped.push(index + 1);
    } else {
      applied.push(task.format === 'docx' ? String(op.paragraph! + 1) : `${op.sheet}!${op.address}`);
    }
  });
  if (applied.length) await save();
  return { applied, skipped };
}

async function create(task: Extract<FileTask, { kind: 'create' }>) {
  if (task.format === 'docx') {
    const paragraphs = task.result.paragraphs;
    if (!Array.isArray(paragraphs) || !paragraphs.length || paragraphs.length > MAX_OPS) throw new Error('Invalid paragraphs');
    const children = paragraphs.map(text => {
      if (typeof text !== 'string' || text.length > 12000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error('Invalid paragraph');
      return new Paragraph(text);
    });
    await writeFile(task.output, await Packer.toBuffer(new Document({ sections: [{ children }] })));
  } else {
    const rows = task.result.rows;
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_CELLS) throw new Error('Invalid rows');
    const book = new Excel.Workbook();
    const sheet = book.addWorksheet('Sheet1');
    let count = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || (count += row.length) > MAX_CELLS) throw new Error('Too many cells');
      sheet.addRow(row.map(cell => {
        if (typeof cell !== 'string' || cell.length > 32767) throw new Error('Invalid cell');
        return cell;
      }));
    }
    await book.xlsx.writeFile(task.output);
  }
}

async function run(task: FileTask): Promise<unknown> {
  if (task.kind === 'pdfInspect') return (await import('./pdf.ts')).inspectPdf(task.input);
  if (task.kind === 'pdfEdit') return (await import('./pdf.ts')).editPdf(task.input, task.output, task.operations);
  if ('input' in task && (task.format === 'docx' || task.format === 'xlsx')) await checkArchive(task.input);
  if (task.kind === 'edit') return edit(task);
  if (task.kind === 'create') return create(task);
  if (task.format === 'docx') {
    const { paragraphs } = await readWord(task.input);
    const contents = await mammoth.extractRawText({ path: task.input });
    return {
      plainText: contents.value.slice(0, MAX_TEXT),
      paragraphs: paragraphs.slice(0, 5000).map((node, index) => ({
        index, text: Array.from(node.getElementsByTagNameNS(WORD_NS, 't')).map(item => item.textContent).join('').slice(0, 2000),
        editable: wordRuns(node).length > 0,
      })),
    };
  }
  if (task.format === 'xlsx') return (await readExcel(task.input)).sheets;
  return (await readFile(task.input, 'utf8')).slice(0, MAX_TEXT);
}

if (parentPort) {
  const port = parentPort;
  run(workerData as FileTask).then(result => port.postMessage({ result }), () => port.postMessage({ error: true }));
}
