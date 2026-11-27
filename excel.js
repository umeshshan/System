const ExcelJS = require('exceljs'), crypto = require('crypto');
const HEADERS = ['Student ID', 'Student Name', 'Grade', 'Class', 'Subject', 'Maximum Marks', 'Marks'];
const MAX_ROWS = 2000;
const sign = (e, c, s) => crypto.createHmac('sha256', process.env.TEMPLATE_SECRET || 'change-me').update(`${e}|${c}|${s}`).digest('hex');
const FONT = { name: 'Arial', size: 10 };

async function buildTemplate({ school, exam, cls, subject, cfg, students }) {
  const wb = new ExcelJS.Workbook(); wb.creator = school;
  const ins = wb.addWorksheet('Instructions'), ws = wb.addWorksheet('Marks'), meta = wb.addWorksheet('Meta');
  meta.state = 'veryHidden';
  meta.addRows([[exam.id], [cls.id], [subject.id], [sign(exam.id, cls.id, subject.id)]]);
  const lines = [[school, true], [`${exam.name} (${exam.year}, ${exam.term})`, true], [`${cls.grade} - Class ${cls.name}  |  Subject: ${subject.name}`, true], ['', false],
    ['HOW TO ENTER MARKS', true],
    [`1. Enter marks ONLY in the yellow "Marks" column of the Marks sheet (0 to ${cfg.max_marks}). Pass mark: ${cfg.pass_marks}.`, false],
    ['2. Type AB for an absent student. Leave blank only if marks are not available yet (reported as "missing").', false],
    ['3. Do NOT change Student ID, Name, Grade, Class, Subject or Maximum Marks. Do NOT add/delete/reorder rows or columns.', false],
    ['4. Invalid marks turn RED and Excel refuses values above the maximum.', false],
    ['5. Save as .xlsx (macros are not allowed) and upload it in the School Management System.', false],
    ['6. Example: a student scored 76 out of 100 -> type 76.', false]];
  lines.forEach(([t, b], i) => { const c = ins.getCell(`A${i + 1}`); c.value = t; c.font = { ...FONT, bold: b, size: i === 0 ? 14 : 10 }; });
  ins.getColumn(1).width = 110;

  ws.columns = [14, 34, 12, 10, 22, 16, 12].map(width => ({ width }));
  const hr = ws.addRow(HEADERS);
  hr.eachCell(c => { c.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } }; c.protection = { locked: true }; });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  students.forEach((s, i) => {
    const r = i + 2;
    ws.addRow([s.student_no, s.full_name, cls.grade, cls.name, subject.name, Number(cfg.max_marks), null]);
    for (let col = 1; col <= 7; col++) { const c = ws.getCell(r, col); c.font = FONT; c.protection = { locked: col !== 7 }; }
    ws.getCell(r, 1).numFmt = '@';
    const m = ws.getCell(r, 7);
    m.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
    m.dataValidation = { type: 'custom', allowBlank: true, showErrorMessage: true, errorStyle: 'stop', errorTitle: 'Invalid marks',
      error: `Enter a number from 0 to ${cfg.max_marks}, or AB for absent.`, formulae: [`OR(G${r}="AB",AND(ISNUMBER(G${r}),G${r}>=0,G${r}<=F${r}))`] };
  });
  if (students.length) ws.addConditionalFormatting({ ref: `G2:G${students.length + 1}`, rules: [{ type: 'expression',
    formulae: ['AND(G2<>"",G2<>"AB",OR(NOT(ISNUMBER(G2)),G2<0,G2>F2))'], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFF7C80' } } } }] });
  await ws.protect('', { selectLockedCells: true, selectUnlockedCells: true, formatColumns: true });
  wb.views = [{ activeTab: 1 }];
  return wb.xlsx.writeBuffer();
}

const val = c => { let v = c && c.value; if (v && typeof v === 'object') v = v.result !== undefined ? v.result : v.richText ? v.richText.map(t => t.text).join('') : v.text !== undefined ? v.text : null; return v === undefined ? null : v; };

async function readWorkbook(buf) {
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('Not a valid .xlsx file.');
  if (buf.includes(Buffer.from('vbaProject'))) throw new Error('Files containing macros are not accepted.');
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf); } catch { throw new Error('The Excel file is corrupted or unreadable.'); }
  const ws = wb.getWorksheet('Marks'), meta = wb.getWorksheet('Meta');
  if (!ws || !meta) throw new Error('This is not a system-generated template. Download the template again.');
  const m = [1, 2, 3, 4].map(i => val(meta.getCell(`A${i}`)));
  if (m.some(x => x == null)) throw new Error('Template metadata missing. Download the template again.');
  HEADERS.forEach((h, i) => { if (String(val(ws.getCell(1, i + 1)) ?? '').trim() !== h) throw new Error(`Column ${i + 1} header must be "${h}". Do not modify the template structure.`); });
  if (ws.rowCount > MAX_ROWS + 1) throw new Error(`Too many rows (max ${MAX_ROWS}).`);
  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const v = HEADERS.map((_, i) => val(ws.getCell(r, i + 1)));
    if (v.every(x => x === null || String(x).trim() === '')) continue;
    rows.push({ row: r, v });
  }
  return { meta: { examId: Number(m[0]), classId: Number(m[1]), subjectId: Number(m[2]), sig: String(m[3]) }, rows };
}

async function buildErrorReport(rows) {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Import Issues');
  ws.columns = [{ header: 'Excel Row', width: 10 }, { header: 'Student ID', width: 16 }, { header: 'Student Name', width: 32 }, { header: 'Marks entered', width: 14 }, { header: 'Status', width: 12 }, { header: 'Problem', width: 60 }];
  ws.getRow(1).font = { name: 'Arial', bold: true };
  rows.filter(r => r.status !== 'valid').forEach(r => ws.addRow([r.row || '-', r.student_no, r.name, r.raw, r.status.toUpperCase(), r.message]));
  return wb.xlsx.writeBuffer();
}
module.exports = { buildTemplate, readWorkbook, buildErrorReport, sign };
