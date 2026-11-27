# Ke/De Nakkavita Kanishta Vidyalaya - Excel Marks Management System

Node.js + Express + MySQL. Teachers enter marks directly in Excel and upload the file.

## Setup
1. Install Node.js 18+ and MySQL 8.
2. `npm install`
3. Copy `.env.example` to `.env`; set DB_PASSWORD, SESSION_SECRET and TEMPLATE_SECRET (long random strings).
4. `npm run init-db`  (creates tables + sample data)
5. `npm start`  ->  http://localhost:3000
Sample logins: admin / Admin@123, teacher1 / Teacher@123 (change immediately).

## Workflow
Login -> select year/grade/class/term/exam/subject -> Download Excel -> type marks in Excel (AB = absent)
-> Upload -> Preview (valid / invalid / missing / duplicate + error report) -> Confirm -> Admin approves.

## Security built in
- Teachers only see/use classes+subjects in `teacher_assignments`; re-checked on download, upload and confirm.
- Template carries a hidden HMAC-signed exam/class/subject ID; every Student ID, class, subject and max mark is re-verified against MySQL.
- .xlsx only, 5 MB limit, ZIP-signature check, macro-containing files rejected, files never executed, stored under random names.
- Approved marks are never overwritten by teachers; only Admin "Approve + overwrite".
- Confirm/approve run in MySQL transactions; every action is written to `audit_logs`; bcrypt passwords, rate-limited login, CSRF header + SameSite cookies, Helmet CSP.

## Production notes
Use HTTPS (set NODE_ENV=production) and a persistent session store (e.g. express-mysql-session). Add students/classes/teachers via SQL or extend the admin UI.
