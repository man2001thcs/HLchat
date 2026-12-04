import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { PDFFont, PDFPage } from 'pdf-lib';
import { AnnotationMode, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFPageProxy } from 'pdfjs-dist';

export const MAX_PDF_OPS = 50;
type Color = [number, number, number];
type Box = { x: number; y: number; w: number; h: number };
type TextRun = Box & {
  page: number; text: string; fontSize: number; fontName: string; family: string; ascent: number; descent: number;
  fontId: string; fontData?: Uint8Array;
};
type Glyph = { text: string; start: number; end: number; run: TextRun };
type Line = TextRun & { glyphs: Glyph[] };
type PdfStatus = 'password' | 'no_text' | 'unsupported' | 'no_match';
export type PdfInspection = { issue?: PdfStatus; lines: Array<Omit<Line, 'glyphs' | 'family' | 'ascent' | 'descent' | 'fontId' | 'fontData'> & { color: Color }> };
export type PdfEdit = { issue?: PdfStatus; changes: Array<{ page: number; find: string; replace: string; count: number }> };
type SourceFont = {
  name?: string; data?: Uint8Array; missingFile?: boolean;
  widths?: Record<string, number>; toUnicode?: { _map?: Record<string, string> };
};
type CanvasFactory = { create(width: number, height: number): { canvas: HTMLCanvasElement } };
type Replacement = { page?: number | null; find: string; replace: string; occurrence: 'all' | 'first' };
const MAX_TEXT = 240_000;
const BLACK: Color = [0, 0, 0];
const WHITE: Color = [255, 255, 255];
const pdfjs = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const segmenter = new Intl.Segmenter();
const normalize = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
const color = (c: Color) => rgb(c[0] / 255, c[1] / 255, c[2] / 255);

function fontStyle(run: TextRun) {
  const font = run.fontName.toLowerCase();
  const serif = /serif|times|garamond|georgia|cambria|palatino|baskerville/.test(font.replaceAll('sansserif', 'sans'))
    && !/sans/.test(font);
  return { serif: serif || run.family === 'serif', bold: /bold|black|heavy|demi|semibold/.test(font), italic: /italic|oblique/.test(font) };
}

function glyphsFor(run: TextRun, measure: CanvasRenderingContext2D, advances: Map<string, number>): Glyph[] {
  const { serif, bold, italic } = fontStyle(run);
  measure.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${run.fontSize}px ${serif ? 'serif' : 'sans-serif'}`;
  const parts = [...segmenter.segment(run.text)];
  const widths = parts.map(({ segment }) =>
    (advances.get(segment.normalize('NFC')) ?? measure.measureText(segment).width * 1000 / run.fontSize));
  const width = widths.reduce((sum, value) => sum + value, 0);
  let start = run.x;
  return parts.map(({ segment }, index) => {
    const end = index === parts.length - 1 ? run.x + run.w
      : start + run.w * (width ? widths[index] / width : 1 / parts.length);
    const glyph = { text: /\s/u.test(segment) ? ' ' : segment.normalize('NFC'), start, end, run };
    start = end;
    return glyph;
  });
}

async function extract(page: PDFPageProxy, measure: CanvasRenderingContext2D): Promise<{ lines: Line[]; hasText: boolean }> {
  const { items, styles } = await page.getTextContent({ disableNormalization: true });
  const lines: Line[] = [];
  if (items.some(item => 'str' in item && item.str.trim())) {
    await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  }
  const fontAdvances = new Map<string, Map<string, number>>();
  let hasText = false;
  let line: Line | undefined;
  for (const item of items) {
    if (!('str' in item)) continue;
    const [a, b, c, d, x, y] = item.transform;
    const style = styles[item.fontName];
    hasText ||= Boolean(item.str.trim());
    if (a <= 0 || d <= 0 || Math.abs(b) > 0.001 || Math.abs(c) > 0.001 || style?.vertical || item.dir !== 'ltr') {
      line = undefined;
      continue;
    }
    if (item.str && item.width > 0) {
      const font: SourceFont | undefined = page.commonObjs.has(item.fontName) ? page.commonObjs.get(item.fontName) : undefined;
      let advances = fontAdvances.get(item.fontName);
      if (!advances) {
        advances = new Map();
        // PDF.js exposes original PDF widths keyed by encoded character, including for subsetted fonts.
        for (const [code, width] of Object.entries(font?.widths ?? {})) {
          const unicode = font?.toUnicode?._map?.[code];
          if (typeof unicode === 'string' && Number.isFinite(width)) advances.set(unicode.normalize('NFC'), width);
        }
        fontAdvances.set(item.fontName, advances);
      }
      const run: TextRun = {
        page: page.pageNumber, x, y, w: item.width, h: item.height || d, fontSize: d, text: item.str,
        fontName: font?.name ?? item.fontName, family: style?.fontFamily ?? 'sans-serif',
        fontId: item.fontName, fontData: font?.missingFile ? undefined : font?.data,
        ascent: Math.max(style?.ascent || 0.85, 0.85), descent: Math.min(style?.descent || -0.23, -0.23),
      };
      const glyphs = glyphsFor(run, measure, advances);
      const gap = line ? x - (line.x + line.w) : 0;
      if (line && Math.abs(y - line.y) < d * 0.12 && gap >= -d * 0.12 && gap <= d * 0.7) {
        if (gap > d * 0.1) line.glyphs.push({ text: ' ', start: line.x + line.w, end: x, run });
        line.w = x + item.width - line.x;
        line.h = Math.max(line.h, run.h);
        line.glyphs.push(...glyphs);
      } else {
        line = { ...run, glyphs };
        lines.push(line);
      }
    }
    if (item.hasEOL) line = undefined;
  }
  for (const line of lines) {
    line.glyphs = line.glyphs.filter((glyph, index, all) => glyph.text !== ' ' || all[index - 1]?.text !== ' ');
    while (line.glyphs[0]?.text === ' ') line.glyphs.shift();
    if (line.glyphs.at(-1)?.text === ' ') line.glyphs.pop();
    line.text = line.glyphs.map(glyph => glyph.text).join('');
  }
  return { lines: lines.filter(value => value.text), hasText };
}

async function sampler(page: PDFPageProxy, factory: CanvasFactory) {
  const unit = page.getViewport({ scale: 1, rotation: 0 });
  const scale = Math.min(3, 2300 / Math.max(unit.width, unit.height));
  const viewport = page.getViewport({ scale, rotation: 0 });
  const { canvas } = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE }).promise;
  const context = canvas.getContext('2d')!;
  return ({ x, y, w, h }: Box): { background: Color; foreground: Color } => {
    const [left, top, right, bottom] = viewport.convertToViewportRectangle([x, y + h, x + w, y]);
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const width = Math.min(canvas.width, Math.ceil(right)) - x0;
    const height = Math.min(canvas.height, Math.ceil(bottom)) - y0;
    if (width < 1 || height < 1) return { background: WHITE, foreground: BLACK };
    const { data } = context.getImageData(x0, y0, width, height);
    const all = new Map<number, number>();
    const edges = new Map<number, number>();
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const index = (row * width + col) * 4;
        const key = (data[index] << 16) | (data[index + 1] << 8) | data[index + 2];
        all.set(key, (all.get(key) ?? 0) + 1);
        if (row === 0 || row === height - 1) edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }
    const channels = (key: number): Color => [key >> 16, (key >> 8) & 255, key & 255];
    const dominant = (counts: Map<number, number>) => [...counts].reduce((best, entry) => entry[1] > best[1] ? entry : best, [0xffffff, 0])[0];
    const background = channels(dominant(height > 2 ? edges : all));
    let best = 0;
    let foreground = BLACK;
    for (const [key, count] of all) {
      const candidate = channels(key);
      const distance = candidate.reduce((sum, value, i) => sum + (value - background[i]) ** 2, 0);
      const score = distance * Math.min(count, 4);
      if (score > best) { best = score; foreground = candidate; }
    }
    return { background, foreground };
  };
}

function boxFor(first: Glyph, last: Glyph): Box {
  const { run } = first;
  return { x: first.start, y: run.y + run.descent * run.fontSize,
    w: last.end - first.start, h: (run.ascent - run.descent) * run.fontSize };
}

async function withPdf<T>(bytes: Uint8Array, run: (doc: Awaited<ReturnType<typeof getDocument>['promise']>) => Promise<T>) {
  const task = getDocument({
    data: bytes.slice(), isEvalSupported: false, verbosity: 0, fontExtraProperties: true,
    standardFontDataUrl: join(pdfjs, 'standard_fonts') + '/',
    cMapUrl: join(pdfjs, 'cmaps') + '/', cMapPacked: true,
    useSystemFonts: false, maxImageSize: 16_000_000,
  });
  try { return await run(await task.promise); }
  catch (error) {
    if (error instanceof Error && error.name === 'PasswordException') return { issue: 'password' as const };
    throw error;
  } finally { await task.destroy(); }
}

export async function inspectPdf(input: string): Promise<PdfInspection> {
  const result = await withPdf(new Uint8Array(await readFile(input)), async doc => {
    const factory = doc.canvasFactory as CanvasFactory;
    const measure = factory.create(1, 1).canvas.getContext('2d')!;
    const lines: PdfInspection['lines'] = [];
    let hasText = false;
    let size = 0;
    for (let number = 1; number <= doc.numPages && size < MAX_TEXT; number++) {
      const page = await doc.getPage(number);
      const extracted = await extract(page, measure);
      hasText ||= extracted.hasText;
      if (!extracted.lines.length) continue;
      const sample = await sampler(page, factory);
      for (const { glyphs, page, text, x, y, w, h, fontSize, fontName } of extracted.lines) {
        size += text.length;
        if (size > MAX_TEXT) break;
        const { foreground } = sample(boxFor(glyphs[0], glyphs.at(-1)!));
        lines.push({ page, text, x, y, w, h, fontSize, fontName, color: foreground });
      }
      page.cleanup();
    }
    return { lines, issue: hasText ? (lines.length ? undefined : 'unsupported' as const) : 'no_text' as const };
  });
  return 'lines' in result ? result : { ...result, lines: [] };
}

function validOperation(value: unknown): value is Replacement & { type: 'pdf_replace' } {
  if (!value || typeof value !== 'object') return false;
  const op = value as Partial<Replacement> & { type?: unknown };
  return op.type === 'pdf_replace' && typeof op.find === 'string' && op.find.length <= 2000 && !!normalize(op.find)
    && typeof op.replace === 'string' && op.replace.length <= 2000 && !/[\p{Cc}\p{Cf}]/u.test(op.replace)
    && (op.page == null || (Number.isSafeInteger(op.page) && op.page > 0))
    && (op.occurrence === 'all' || op.occurrence === 'first');
}

function standardFont(run: TextRun): StandardFonts | undefined {
  const name = run.fontName.replace(/^[A-Z]{6}\+/, '');
  return Object.values(StandardFonts).find(font => font.toLowerCase() === name.toLowerCase());
}

function replacementFont(book: PDFDocument) {
  const fonts = new Map<string, PDFFont>();
  const sourceFonts = new Map<string, ReturnType<typeof fontkit.create> | undefined>();
  const codePoints = (text: string) => Array.from(text, character => character.codePointAt(0)!);

  return async (run: TextRun, text: string) => {
    const standard = standardFont(run);
    if (standard) {
      const font = fonts.get(standard) ?? book.embedStandardFont(standard);
      fonts.set(standard, font);
      const characters = new Set(font.getCharacterSet());
      if (codePoints(text).every(code => characters.has(code))) return font;
    } else if (run.fontData) {
      if (!sourceFonts.has(run.fontId)) {
        let source: ReturnType<typeof fontkit.create> | undefined;
        try { source = fontkit.create(run.fontData); }
        catch { /* Some font programs cannot be reused for Unicode text. */ }
        sourceFonts.set(run.fontId, source);
      }
      const source = sourceFonts.get(run.fontId);
      if (source && codePoints(text).every(code => source.hasGlyphForCodePoint(code))) {
        const font = fonts.get(run.fontId) ?? await book.embedFont(run.fontData, { subset: true });
        fonts.set(run.fontId, font);
        return font;
      }
    }
    const { serif, bold } = fontStyle(run);
    const name = `Noto${serif ? 'Serif' : 'Sans'}-${bold ? 'Bold' : 'Regular'}.ttf`;
    let noto = fonts.get(name);
    if (!noto) {
      noto = await book.embedFont(await readFile(new URL(`../fonts/${name}`, import.meta.url)), { subset: true });
      fonts.set(name, noto);
    }
    const characters = new Set(noto.getCharacterSet());
    return codePoints(text).every(code => characters.has(code)) ? noto : undefined;
  };
}

export async function editPdf(input: string, output: string, operations: unknown[]): Promise<PdfEdit> {
  const empty = (issue: PdfStatus): PdfEdit => ({ issue, changes: [] });
  if (!operations.length || operations.length > MAX_PDF_OPS || !operations.every(validOperation)) return empty('no_match');
  const bytes = new Uint8Array(await readFile(input));
  const result = await withPdf(bytes, async doc => {
    const book = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    if (book.isEncrypted) return empty('password');
    book.registerFontkit(fontkit);
    const fontFor = replacementFont(book);
    const factory = doc.canvasFactory as CanvasFactory;
    const measure = factory.create(1, 1).canvas.getContext('2d')!;
    const matches = operations.map(() => new Map<number, number>());
    const planned: Array<{ page: PDFPage; box: Box; y: number; font?: PDFFont; size: number; text: string; background: Color; foreground: Color }> = [];
    let hasText = false;
    let hasLines = false;

    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      const { lines, hasText: pageHasText } = await extract(page, measure);
      hasText ||= pageHasText;
      hasLines ||= lines.length > 0;
      let sample: Awaited<ReturnType<typeof sampler>> | undefined;
      for (const line of lines) {
        const occupied: Array<[number, number]> = [];
        const positions = new Map<number, number>();
        let offset = 0;
        line.glyphs.forEach((glyph, index) => {
          positions.set(offset, index);
          offset += glyph.text.length;
        });
        positions.set(offset, line.glyphs.length);
        for (const [index, op] of operations.entries()) {
          if ((op.page != null && op.page !== number) || (op.occurrence === 'first' && matches[index].size)) continue;
          const find = normalize(op.find);
          const text = op.replace.normalize('NFC');
          for (let start = line.text.indexOf(find); start >= 0; start = line.text.indexOf(find, start + find.length)) {
            const end = start + find.length;
            const firstIndex = positions.get(start);
            const endIndex = positions.get(end);
            if (firstIndex === undefined || endIndex === undefined) continue;
            if (occupied.some(([a, b]) => start < b && end > a)) return empty('unsupported');
            const first = line.glyphs[firstIndex];
            const box = boxFor(first, line.glyphs[endIndex - 1]);
            const run = first.run;
            const font = text ? await fontFor(run, text) : undefined;
            if (text && !font) return empty('unsupported');
            const width = font?.widthOfTextAtSize(text, run.fontSize) ?? 0;
            const size = width > box.w ? run.fontSize * box.w / width : run.fontSize;
            if (size < run.fontSize * 0.7) return empty('unsupported');
            sample ??= await sampler(page, factory);
            planned.push({ page: book.getPage(number - 1), box, y: run.y, font, size, text, ...sample(box) });
            occupied.push([start, end]);
            matches[index].set(number, (matches[index].get(number) ?? 0) + 1);
            if (op.occurrence === 'first') break;
          }
        }
      }
      page.cleanup();
    }
    if (!hasText) return empty('no_text');
    if (!hasLines) return empty('unsupported');
    if (matches.some(pages => !pages.size)) return empty('no_match');
    for (const edit of planned) {
      edit.page.drawRectangle({ x: edit.box.x, y: edit.box.y, width: edit.box.w, height: edit.box.h, color: color(edit.background) });
      if (edit.font) edit.page.drawText(edit.text, { x: edit.box.x, y: edit.y, size: edit.size, font: edit.font, color: color(edit.foreground) });
    }
    await writeFile(output, await book.save());
    return { changes: operations.flatMap((op, index) => [...matches[index]].map(([page, count]) =>
      ({ page, count, find: op.find, replace: op.replace }))) };
  });
  return 'changes' in result ? result : empty(result.issue);
}
