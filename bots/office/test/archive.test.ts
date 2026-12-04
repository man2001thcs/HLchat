import assert from 'node:assert/strict';
import { test } from 'node:test';
import { macroContentTypes } from '../src/files.ts';

const xml = (body: string) => `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${body}</Types>`;

test('ExcelJS Default macroEnabled for xlsb is not treated as macro', () => {
  const types = xml('<Default Extension="xlsb" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>');
  assert.equal(macroContentTypes(types, new Set(['xl/workbook.xml'])), false);
});

test('macro-enabled workbook part is rejected', () => {
  const types = xml('<Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>');
  assert.equal(macroContentTypes(types, new Set(['xl/workbook.xml'])), true);
});

test('macro override for a missing part is ignored', () => {
  const types = xml('<Override PartName="/xl/vbaData.xml" ContentType="application/vnd.ms-office.vbaProject"/>');
  assert.equal(macroContentTypes(types, new Set(['xl/workbook.xml'])), false);
});
