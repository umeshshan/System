// Creates tables + sample data. Run once:  npm run init-db
require('dotenv').config();
const fs = require('fs'), path = require('path'), mysql = require('mysql2/promise'), bcrypt = require('bcryptjs');
(async () => {
  const c = await mysql.createConnection({ host: process.env.DB_HOST || 'localhost', user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', multipleStatements: true });
  const db = process.env.DB_NAME || 'nakkavita_school';
  await c.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8').replace(/nakkavita_school/g, db));
  const [[{ n }]] = await c.query('SELECT COUNT(*) n FROM users');
  if (!n) {
    await c.query("INSERT INTO users(username,password_hash,full_name,role) VALUES ('admin',?, 'System Administrator','admin'),('teacher1',?,'Sample Teacher','teacher')",
      [await bcrypt.hash('Admin@123', 12), await bcrypt.hash('Teacher@123', 12)]);
    await c.query("INSERT INTO academic_years(name) VALUES ('2026'); INSERT INTO terms(name) VALUES ('Term 1'),('Term 2'),('Term 3'); INSERT INTO grades(name) VALUES ('Grade 6'),('Grade 7');" +
      "INSERT INTO classes(year_id,grade_id,name) VALUES (1,1,'A'),(1,1,'B'),(1,2,'A');" +
      "INSERT INTO subjects(name) VALUES ('Sinhala'),('Mathematics'),('Science'),('English'),('Buddhism');" +
      "INSERT INTO exams(year_id,term_id,name) VALUES (1,1,'First Term Examination 2026');" +
      "INSERT INTO exam_subjects(exam_id,grade_id,subject_id,max_marks,pass_marks,is_compulsory) SELECT 1,g.id,s.id,100,35,IF(s.name='Buddhism',0,1) FROM grades g CROSS JOIN subjects s;" +
      "INSERT INTO teacher_assignments VALUES (2,1,2),(2,2,2),(2,3,2);");
    for (let cl = 1; cl <= 3; cl++) for (let i = 1; i <= 8; i++)
      await c.query('INSERT INTO students(student_no,full_name,class_id) VALUES (?,?,?)', [`${2600 + cl * 100 + i}`, `Sample Student ${cl}-${i}`, cl]);
    console.log('Sample data created. Logins: admin / Admin@123 , teacher1 / Teacher@123  (CHANGE THESE)');
  }
  console.log('Database ready.'); await c.end();
})().catch(e => { console.error(e); process.exit(1); });
