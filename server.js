require('dotenv').config();
const express = require('express'), session = require('express-session'), helmet = require('helmet'), rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs'), multer = require('multer'), mysql = require('mysql2/promise');
const crypto = require('crypto'), path = require('path'), fs = require('fs');
const { buildTemplate, readWorkbook, buildErrorReport, sign } = require('./lib/excel');

const SCHOOL = 'Ke/De Nakkavita Kanishta Vidyalaya';
const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const pool = mysql.createPool({ host: process.env.DB_HOST || 'localhost', user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'nakkavita_school', connectionLimit: 10, decimalNumbers: true });
const q = async (sql, p = []) => (await pool.query(sql, p))[0];
const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const ah = fn => (req, res, next) => fn(req, res, next).catch(next);
const audit = (uid, action, details, req, conn) => (conn || pool).query('INSERT INTO audit_logs(user_id,action,details,ip) VALUES (?,?,?,?)', [uid, action, String(details).slice(0, 2000), req ? req.ip : null]).catch(() => {});

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'] } } }));
app.use(express.json({ limit: '100kb' }));
app.use(session({ name: 'sid', secret: process.env.SESSION_SECRET || 'dev-only-secret', resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: 8 * 3600e3 } })); // use a persistent session store in production
app.use((req, res, next) => (req.method !== 'GET' && req.get('x-requested-with') !== 'fetch') ? res.status(403).json({ error: 'Forbidden' }) : next()); // CSRF guard
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 30 },
  fileFilter: (req, f, cb) => /\.xlsx$/i.test(f.originalname) ? cb(null, true) : cb(bad('Only .xlsx files are accepted.')) });
const needLogin = (req, res, next) => req.session.user ? next() : res.status(401).json({ error: 'Please log in.' });
const needAdmin = (req, res, next) => req.session.user && req.session.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only.' });

// ---------- Auth ----------
app.post('/api/login', rateLimit({ windowMs: 15 * 60e3, max: 20 }), ah(async (req, res) => {
  const { username, password } = req.body || {};
  const [u] = await q('SELECT * FROM users WHERE username=? AND active=1', [String(username || '')]);
  if (!u || !(await bcrypt.compare(String(password || ''), u.password_hash))) { await audit(null, 'LOGIN_FAILED', username, req); throw bad('Invalid username or password.', 401); }
  await new Promise((ok, no) => req.session.regenerate(e => e ? no(e) : ok()));
  req.session.user = { id: u.id, name: u.full_name, role: u.role };
  await audit(u.id, 'LOGIN', '', req);
  res.json({ ...req.session.user, school: SCHOOL });
}));
app.post('/api/logout', (req, res) => { const id = req.session.user && req.session.user.id; audit(id, 'LOGOUT', '', req); req.session.destroy(() => res.json({ ok: true })); });
app.get('/api/me', (req, res) => res.json(req.session.user ? { ...req.session.user, school: SCHOOL } : null));

// ---------- Metadata for dropdowns (teachers only see their own classes/subjects) ----------
app.get('/api/meta', needLogin, ah(async (req, res) => {
  const u = req.session.user;
  const base = 'SELECT c.id class_id,c.name class_name,c.year_id,c.grade_id,g.name grade_name,s.id subject_id,s.name subject_name';
  const assignments = u.role === 'admin' ? await q(`${base} FROM classes c JOIN grades g ON g.id=c.grade_id CROSS JOIN subjects s ORDER BY g.name,c.name,s.name`)
    : await q(`${base} FROM teacher_assignments ta JOIN classes c ON c.id=ta.class_id JOIN grades g ON g.id=c.grade_id JOIN subjects s ON s.id=ta.subject_id WHERE ta.teacher_id=? ORDER BY g.name,c.name,s.name`, [u.id]);
  const out = { assignments, years: await q('SELECT * FROM academic_years ORDER BY name DESC'), terms: await q('SELECT * FROM terms ORDER BY id'), exams: await q('SELECT * FROM exams ORDER BY id DESC') };
  if (u.role === 'admin') { out.grades = await q('SELECT * FROM grades ORDER BY name'); out.subjects = await q('SELECT * FROM subjects ORDER BY name'); }
  res.json(out);
}));

// ---------- Helpers ----------
const canTeach = async (u, classId, subjectId) => u.role === 'admin' || (await q('SELECT 1 FROM teacher_assignments WHERE teacher_id=? AND class_id=? AND subject_id=?', [u.id, classId, subjectId])).length > 0;

async function loadContext(examId, classId, subjectId) {
  const [exam] = await q('SELECT e.id,e.name,e.year_id,y.name year,t.name term FROM exams e JOIN academic_years y ON y.id=e.year_id JOIN terms t ON t.id=e.term_id WHERE e.id=?', [examId]);
  const [cls] = await q('SELECT c.id,c.name,c.year_id,c.grade_id,g.name grade FROM classes c JOIN grades g ON g.id=c.grade_id WHERE c.id=?', [classId]);
  const [subject] = await q('SELECT id,name FROM subjects WHERE id=?', [subjectId]);
  if (!exam || !cls || !subject) throw bad('Invalid examination, class or subject.');
  if (exam.year_id !== cls.year_id) throw bad('The class does not belong to the examination academic year.');
  const [cfg] = await q('SELECT max_marks,pass_marks,is_compulsory FROM exam_subjects WHERE exam_id=? AND grade_id=? AND subject_id=?', [examId, cls.grade_id, subjectId]);
  if (!cfg) throw bad('This subject is not configured for this exam/grade. Ask the Admin to configure it.');
  const students = await q('SELECT id,student_no,full_name FROM students WHERE class_id=? AND active=1 ORDER BY student_no', [classId]);
  return { exam, cls, subject, cfg, students };
}

// ---------- Step 3: Download Excel template ----------
app.get('/api/template', needLogin, ah(async (req, res) => {
  const examId = +req.query.exam_id, classId = +req.query.class_id, subjectId = +req.query.subject_id;
  if (!(await canTeach(req.session.user, classId, subjectId))) { await audit(req.session.user.id, 'TEMPLATE_DENIED', `class ${classId} subject ${subjectId}`, req); throw bad('You are not assigned to this class/subject.', 403); }
  const ctx = await loadContext(examId, classId, subjectId);
  if (!ctx.students.length) throw bad('No active students in this class.');
  const buf = await buildTemplate({ school: SCHOOL, ...ctx });
  await audit(req.session.user.id, 'TEMPLATE_DOWNLOAD', `exam ${examId} class ${classId} subject ${subjectId}`, req);
  const name = `Marks_${ctx.cls.grade}_${ctx.cls.name}_${ctx.subject.name}_${ctx.exam.term}.xlsx`.replace(/[^\w.-]+/g, '_');
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}"` }).send(Buffer.from(buf));
}));

// ---------- Step 5/6: Analyse uploaded workbook (never trusts the file; everything is re-checked against MySQL) ----------
async function analyze(buffer, user, expected) {
  const wbData = await readWorkbook(buffer).catch(e => { throw bad(e.message); });
  const { examId, classId, subjectId, sig } = wbData.meta;
  if (sig !== sign(examId, classId, subjectId)) throw bad('Template signature is invalid. Download a fresh template from the system.');
  if (expected && (expected.examId !== examId || expected.classId !== classId || expected.subjectId !== subjectId)) throw bad('The file does not match the examination / class / subject you selected.');
  if (!(await canTeach(user, classId, subjectId))) throw bad('Unauthorized: you are not assigned to this class/subject.', 403);
  const ctx = await loadContext(examId, classId, subjectId);
  const max = Number(ctx.cfg.max_marks), byNo = new Map(ctx.students.map(s => [s.student_no, s])), seen = new Set(), rows = [];
  for (const { row, v } of wbData.rows) {
    const no = String(v[0] ?? '').trim(), raw = v[6] == null ? '' : String(v[6]).trim(), st = byNo.get(no);
    const r = { row, student_no: no, name: v[1] || '', raw, status: 'valid', message: '', student_id: st ? st.id : null };
    const fail = (status, message) => { r.status = status; r.message = message; rows.push(r); };
    if (!no) { fail('invalid', 'Missing Student ID.'); continue; }
    if (!st) { fail('invalid', 'Invalid Student ID (not in this class).'); continue; }
    r.name = st.full_name;
    if (seen.has(no)) { fail('duplicate', 'Duplicate record - first occurrence is used.'); continue; }
    seen.add(no);
    if (String(v[4] ?? '').trim() !== ctx.subject.name) { fail('invalid', `Unauthorized subject "${v[4]}" in row.`); continue; }
    if (String(v[3] ?? '').trim() !== ctx.cls.name || String(v[2] ?? '').trim() !== ctx.cls.grade) { fail('invalid', 'Grade/Class does not match the template.'); continue; }
    if (Number(v[5]) !== max) { fail('invalid', `Maximum marks altered (expected ${max}).`); continue; }
    if (raw === '') { fail('missing', 'Marks not entered.'); continue; }
    if (raw.toUpperCase() === 'AB') { r.absent = true; r.marks = null; rows.push(r); continue; }
    const n = Number(raw);
    if (!Number.isFinite(n) || !/^\d+(\.\d{1,2})?$/.test(raw)) { fail('invalid', 'Marks must be a number (max 2 decimals) or AB.'); continue; }
    if (n < 0 || n > max) { fail('invalid', `Marks ${n} exceed the allowed range 0-${max}.`); continue; }
    r.marks = n; rows.push(r);
  }
  for (const s of ctx.students) if (!seen.has(s.student_no)) rows.push({ row: 0, student_no: s.student_no, name: s.full_name, raw: '', status: 'missing', message: 'Student row missing from the file.' });
  const count = st => rows.filter(r => r.status === st).length;
  return { ctx, rows, summary: { total: ctx.students.length, valid: count('valid'), invalid: count('invalid'), missing: count('missing'), duplicate: count('duplicate') } };
}

async function storePreview(a, user, file) {
  const stored = crypto.randomBytes(16).toString('hex') + '.xlsx';
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), file.buffer, { mode: 0o600 });
  const s = a.summary;
  const [r] = await pool.query('INSERT INTO imports(exam_id,class_id,subject_id,teacher_id,original_name,stored_name,status,total_students,valid_count,invalid_count,missing_count,duplicate_count,preview_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [a.ctx.exam.id, a.ctx.cls.id, a.ctx.subject.id, user.id, file.originalname.slice(0, 250), stored, 'preview', s.total, s.valid, s.invalid, s.missing, s.duplicate, JSON.stringify(a.rows)]);
  return r.insertId;
}

// ---------- Step 7: Confirm & save in ONE transaction ----------
async function commitImport(id, user, req) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[imp]] = await conn.query('SELECT * FROM imports WHERE id=? FOR UPDATE', [id]);
    if (!imp || (user.role !== 'admin' && imp.teacher_id !== user.id)) throw bad('Import not found.', 404);
    if (imp.status !== 'preview') throw bad('This import was already submitted or cancelled.');
    if (!(await canTeach(user, imp.class_id, imp.subject_id))) throw bad('Unauthorized.', 403);
    const rows = JSON.parse(imp.preview_json).filter(r => r.status === 'valid'), conflicts = [];
    let saved = 0;
    for (const r of rows) {
      const [[ex]] = await conn.query('SELECT status FROM marks WHERE exam_id=? AND student_id=? AND subject_id=? FOR UPDATE', [imp.exam_id, r.student_id, imp.subject_id]);
      if (ex && ex.status === 'approved') { conflicts.push({ ...r, message: 'Already approved - Admin authorization required to overwrite.' }); continue; }
      await conn.query(`INSERT INTO marks(exam_id,student_id,subject_id,marks,absent,status,import_id,uploaded_by,uploaded_at) VALUES (?,?,?,?,?,'pending',?,?,NOW())
        ON DUPLICATE KEY UPDATE marks=VALUES(marks),absent=VALUES(absent),status='pending',import_id=VALUES(import_id),uploaded_by=VALUES(uploaded_by),uploaded_at=NOW(),approved_by=NULL,approved_at=NULL`,
        [imp.exam_id, r.student_id, imp.subject_id, r.marks ?? null, r.absent ? 1 : 0, id, user.id]);
      saved++;
    }
    await conn.query("UPDATE imports SET status='pending',saved_count=?,conflict_json=?,submitted_at=NOW() WHERE id=?", [saved, conflicts.length ? JSON.stringify(conflicts) : null, id]);
    await audit(user.id, 'IMPORT_SUBMITTED', `import ${id}: saved ${saved}, blocked ${conflicts.length}`, req, conn);
    await conn.commit();
    return { saved, blocked: conflicts.length };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

app.post('/api/imports/upload', needLogin, upload.single('file'), ah(async (req, res) => {
  if (!req.file) throw bad('Please choose an .xlsx file.');
  const b = req.body, expected = { examId: +b.exam_id, classId: +b.class_id, subjectId: +b.subject_id };
  let a;
  try { a = await analyze(req.file.buffer, req.session.user, expected); }
  catch (e) { await audit(req.session.user.id, 'UPLOAD_REJECTED', e.message, req); throw e; }
  const id = await storePreview(a, req.session.user, req.file);
  await audit(req.session.user.id, 'UPLOAD_PREVIEW', `import ${id} ${JSON.stringify(a.summary)}`, req);
  res.json({ id, summary: a.summary, exam: a.ctx.exam.name, cls: `${a.ctx.cls.grade} ${a.ctx.cls.name}`, subject: a.ctx.subject.name,
    issues: a.rows.filter(r => r.status !== 'valid').slice(0, 300), preview: a.rows.filter(r => r.status === 'valid').slice(0, 15) });
}));
app.post('/api/imports/:id/confirm', needLogin, ah(async (req, res) => res.json(await commitImport(+req.params.id, req.session.user, req))));
app.delete('/api/imports/:id', needLogin, ah(async (req, res) => {
  const r = await q("UPDATE imports SET status='cancelled' WHERE id=? AND teacher_id=? AND status='preview'", [+req.params.id, req.session.user.id]);
  res.json({ ok: true });
}));

const ownImport = async (req) => {
  const [i] = await q('SELECT * FROM imports WHERE id=?', [+req.params.id]);
  if (!i || (req.session.user.role !== 'admin' && i.teacher_id !== req.session.user.id)) throw bad('Not found.', 404);
  return i;
};
app.get('/api/imports/:id/errors', needLogin, ah(async (req, res) => {
  const i = await ownImport(req), buf = await buildErrorReport(JSON.parse(i.preview_json));
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="import_${i.id}_errors.xlsx"` }).send(Buffer.from(buf));
}));
app.get('/api/imports', needLogin, ah(async (req, res) => {
  const u = req.session.user, admin = u.role === 'admin';
  res.json(await q(`SELECT i.id,i.status,i.original_name,i.created_at,i.submitted_at,i.total_students,i.valid_count,i.invalid_count,i.missing_count,i.duplicate_count,i.saved_count,(i.conflict_json IS NOT NULL) has_conflicts,
    u.full_name teacher,e.name exam,CONCAT(g.name,' ',c.name) class_name,s.name subject FROM imports i JOIN users u ON u.id=i.teacher_id JOIN exams e ON e.id=i.exam_id JOIN classes c ON c.id=i.class_id JOIN grades g ON g.id=c.grade_id JOIN subjects s ON s.id=i.subject_id
    WHERE i.status<>'preview' ${admin ? '' : 'AND i.teacher_id=?'} ORDER BY i.id DESC LIMIT 200`, admin ? [] : [u.id]));
}));

// ---------- Admin: template configuration ----------
app.get('/api/admin/exam-subjects', needAdmin, ah(async (req, res) => res.json(await q('SELECT es.*,g.name grade,s.name subject FROM exam_subjects es JOIN grades g ON g.id=es.grade_id JOIN subjects s ON s.id=es.subject_id WHERE es.exam_id=? ORDER BY g.name,s.name', [+req.query.exam_id]))));
app.put('/api/admin/exam-subjects', needAdmin, ah(async (req, res) => {
  const b = req.body, max = Number(b.max_marks), pass = Number(b.pass_marks);
  if (!(max > 0 && max <= 1000) || !(pass >= 0 && pass <= max)) throw bad('Invalid maximum / pass marks.');
  await q('INSERT INTO exam_subjects(exam_id,grade_id,subject_id,max_marks,pass_marks,is_compulsory) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE max_marks=VALUES(max_marks),pass_marks=VALUES(pass_marks),is_compulsory=VALUES(is_compulsory)',
    [+b.exam_id, +b.grade_id, +b.subject_id, max, pass, b.is_compulsory ? 1 : 0]);
  await audit(req.session.user.id, 'CONFIG_CHANGED', JSON.stringify(b), req); res.json({ ok: true });
}));
app.delete('/api/admin/exam-subjects', needAdmin, ah(async (req, res) => {
  await q('DELETE FROM exam_subjects WHERE exam_id=? AND grade_id=? AND subject_id=?', [+req.query.exam_id, +req.query.grade_id, +req.query.subject_id]);
  await audit(req.session.user.id, 'CONFIG_DELETED', JSON.stringify(req.query), req); res.json({ ok: true });
}));

// ---------- Admin: view files, approve / reject, overwrite approved marks ----------
app.get('/api/admin/imports/:id/file', needAdmin, ah(async (req, res) => {
  const i = await ownImport(req);
  await audit(req.session.user.id, 'FILE_VIEWED', `import ${i.id}`, req);
  res.download(path.join(UPLOAD_DIR, path.basename(i.stored_name)), i.original_name);
}));
app.post('/api/admin/imports/:id/review', needAdmin, ah(async (req, res) => {
  const { action, overwrite, note } = req.body, id = +req.params.id, uid = req.session.user.id, conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[imp]] = await conn.query('SELECT * FROM imports WHERE id=? FOR UPDATE', [id]);
    if (!imp || imp.status !== 'pending') throw bad('Only pending imports can be reviewed.');
    if (action === 'approve') {
      await conn.query("UPDATE marks SET status='approved',approved_by=?,approved_at=NOW() WHERE import_id=? AND status='pending'", [uid, id]);
      if (overwrite && imp.conflict_json) for (const r of JSON.parse(imp.conflict_json))
        await conn.query(`UPDATE marks SET marks=?,absent=?,status='approved',import_id=?,uploaded_by=?,uploaded_at=NOW(),approved_by=?,approved_at=NOW() WHERE exam_id=? AND student_id=? AND subject_id=?`,
          [r.marks ?? null, r.absent ? 1 : 0, id, imp.teacher_id, uid, imp.exam_id, r.student_id, imp.subject_id]);
      await conn.query("UPDATE imports SET status='approved',reviewed_by=?,reviewed_at=NOW(),review_note=? WHERE id=?", [uid, String(note || '').slice(0, 250), id]);
    } else if (action === 'reject') {
      await conn.query("UPDATE marks SET status='rejected' WHERE import_id=? AND status='pending'", [id]);
      await conn.query("UPDATE imports SET status='rejected',reviewed_by=?,reviewed_at=NOW(),review_note=? WHERE id=?", [uid, String(note || '').slice(0, 250), id]);
    } else throw bad('Unknown action.');
    await audit(uid, `IMPORT_${action.toUpperCase()}`, `import ${id} overwrite=${!!overwrite}`, req, conn);
    await conn.commit(); res.json({ ok: true });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

// ---------- Admin: optional bulk multi-subject upload (each file validated separately) ----------
app.post('/api/admin/bulk-upload', needAdmin, upload.array('files', 30), ah(async (req, res) => {
  if (!req.files || !req.files.length) throw bad('Choose one or more .xlsx files.');
  const results = [];
  for (const f of req.files) {
    try {
      const a = await analyze(f.buffer, req.session.user, null);
      const id = await storePreview(a, req.session.user, f);
      const c = await commitImport(id, req.session.user, req);
      results.push({ file: f.originalname, ok: true, import_id: id, subject: a.ctx.subject.name, cls: `${a.ctx.cls.grade} ${a.ctx.cls.name}`, summary: a.summary, saved: c.saved, blocked: c.blocked });
    } catch (e) { results.push({ file: f.originalname, ok: false, error: e.message }); }
  }
  await audit(req.session.user.id, 'BULK_UPLOAD', `${results.length} files`, req);
  res.json(results);
}));
app.get('/api/admin/audit', needAdmin, ah(async (req, res) => res.json(await q('SELECT a.id,a.action,a.details,a.ip,a.created_at,u.username FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 300'))));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) err = bad(err.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 5 MB).' : err.message);
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Server error.' });
});
app.listen(process.env.PORT || 3000, () => console.log(`${SCHOOL} marks system on http://localhost:${process.env.PORT || 3000}`));
