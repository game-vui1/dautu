const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const path = require('path');
const { neon } = require('@neondatabase/serverless');

// ============ DATABASE ============
const sql = neon(process.env.DATABASE_URL);

async function initDb() {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      balance NUMERIC(18,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('deposit','withdraw')),
      amount NUMERIC(18,2) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
}
initDb().catch(err => console.error('initDb error:', err));

// ============ APP ============
const app = express();
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-me-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, maxAge: 1000 * 60 * 60 * 24 }
}));

const auth = (req, res, next) =>
  req.session.userId ? next() : res.status(401).json({ error: 'Chưa đăng nhập' });

// ============ AUTH ============
app.post('/api/register', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Thiếu thông tin' });
    if (username.length < 3) return res.status(400).json({ error: 'Username >= 3 ký tự' });
    if (password.length < 6) return res.status(400).json({ error: 'Password >= 6 ký tự' });

    const exists = await sql`SELECT id FROM users WHERE username = ${username}`;
    if (exists.length) return res.status(409).json({ error: 'Username đã tồn tại' });

    const hash = await bcrypt.hash(password, 10);
    const rows = await sql`
      INSERT INTO users (username, password)
      VALUES (${username}, ${hash})
      RETURNING id
    `;
    req.session.userId = rows[0].id;
    res.json({ ok: true, username });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Thiếu thông tin' });

    const rows = await sql`SELECT * FROM users WHERE username = ${username}`;
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password)))
      return res.status(401).json({ error: 'Sai tài khoản hoặc mật khẩu' });

    req.session.userId = user.id;
    res.json({ ok: true, username: user.username });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/logout', (req, res) =>
  req.session.destroy(() => res.json({ ok: true })));

// ============ WALLET ============
app.get('/api/me', auth, async (req, res) => {
  try {
    const rows = await sql`
      SELECT id, username, balance, created_at
      FROM users WHERE id = ${req.session.userId}
    `;
    if (!rows.length) return res.status(404).json({ error: 'Không tìm thấy user' });
    res.json(rows[0]);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/deposit', auth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ error: 'Số tiền không hợp lệ' });
    if (amount > 1e9) return res.status(400).json({ error: 'Vượt hạn mức' });

    const result = await sql.transaction([
      sql`UPDATE users SET balance = balance + ${amount} WHERE id = ${req.session.userId} RETURNING balance`,
      sql`INSERT INTO transactions (user_id, type, amount)
          VALUES (${req.session.userId}, 'deposit', ${amount})`
    ]);

    const balance = result[0][0].balance;
    res.json({ ok: true, balance });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/withdraw', auth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ error: 'Số tiền không hợp lệ' });

    const rows = await sql`SELECT balance FROM users WHERE id = ${req.session.userId}`;
    if (!rows.length) return res.status(404).json({ error: 'Không tìm thấy user' });
    if (Number(rows[0].balance) < amount)
      return res.status(400).json({ error: 'Số dư không đủ' });

    const result = await sql.transaction([
      sql`UPDATE users SET balance = balance - ${amount} WHERE id = ${req.session.userId} RETURNING balance`,
      sql`INSERT INTO transactions (user_id, type, amount)
          VALUES (${req.session.userId}, 'withdraw', ${amount})`
    ]);

    const balance = result[0][0].balance;
    res.json({ ok: true, balance });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/transactions', auth, async (req, res) => {
  try {
    const rows = await sql`
      SELECT type, amount, created_at
      FROM transactions
      WHERE user_id = ${req.session.userId}
      ORDER BY id DESC
      LIMIT 50
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

// ============ FRONTEND ============
app.get('/', (_, res) => res.sendFile(path.join(__dirname, 'public.html')));

// ============ LOCAL DEV ============
if (require.main === module) {
  app.listen(3000, () => console.log('🚀 http://localhost:3000'));
}

module.exports = app;
