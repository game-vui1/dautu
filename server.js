const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const path = require('path');
const { neon } = require('@neondatabase/serverless');

const sql = neon(process.env.DATABASE_URL);
if (!process.env.SESSION_SECRET) console.error('⚠️ SESSION_SECRET chưa cấu hình!');

// ============ BANK CONFIG (sửa theo của bạn) ============
const BANK = {
  bankId: process.env.BANK_ID || '970436',          // Vietcombank = 970436
  accountNo: process.env.BANK_ACCOUNT || '0123456789',
  accountName: process.env.BANK_NAME || 'NGUYEN VAN A',
};
const ADMIN_USER = process.env.ADMIN_USER || 'admin';

// ============ DB INIT ============
async function initDb() {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      balance NUMERIC(18,2) NOT NULL DEFAULT 0,
      total_invested NUMERIC(18,2) NOT NULL DEFAULT 0,
      total_profit NUMERIC(18,2) NOT NULL DEFAULT 0,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      amount NUMERIC(18,2) NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS investments (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL,
      plan_name TEXT NOT NULL,
      amount NUMERIC(18,2) NOT NULL,
      daily_rate NUMERIC(6,4) NOT NULL,
      duration_days INTEGER NOT NULL,
      start_date TIMESTAMPTZ DEFAULT NOW(),
      end_date TIMESTAMPTZ NOT NULL,
      last_payout TIMESTAMPTZ DEFAULT NOW(),
      total_paid NUMERIC(18,2) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active'
    )
  `;
  // Lệnh nạp tiền (chờ admin duyệt)
  await sql`
    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount NUMERIC(18,2) NOT NULL,
      code TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      processed_at TIMESTAMPTZ
    )
  `;
  // Lệnh rút tiền (chờ admin duyệt)
  await sql`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount NUMERIC(18,2) NOT NULL,
      bank_info TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      processed_at TIMESTAMPTZ
    )
  `;
}
initDb().catch(err => console.error('initDb error:', err));

// ============ PLANS ============
const PLANS = [
  { id: 'basic',   name: 'Cơ bản',        rate: 1.5, days: 30, min: 100000,  max: 10000000,  color: '#4299e1', icon: '🌱' },
  { id: 'pro',     name: 'Chuyên nghiệp', rate: 2.5, days: 45, min: 500000,  max: 50000000,  color: '#9f7aea', icon: '🚀' },
  { id: 'vip',     name: 'VIP',           rate: 3.5, days: 60, min: 2000000, max: 200000000, color: '#ed8936', icon: '👑' },
  { id: 'diamond', name: 'Kim cương',     rate: 5.0, days: 90, min: 10000000, max: 500000000, color: '#e53e3e', icon: '💎' },
];

// ============ APP ============
const app = express();
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, maxAge: 1000 * 60 * 60 * 24 * 7 }
}));

const auth = (req, res, next) =>
  req.session.userId ? next() : res.status(401).json({ error: 'Chưa đăng nhập' });

const adminOnly = async (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Chưa đăng nhập' });
  const rows = await sql`SELECT is_admin FROM users WHERE id = ${req.session.userId}`;
  if (!rows.length || !rows[0].is_admin)
    return res.status(403).json({ error: 'Không có quyền admin' });
  next();
};

// ============ PAYOUT ENGINE ============
async function processPayouts(userId) {
  const now = new Date();
  const rows = await sql`
    SELECT * FROM investments
    WHERE user_id = ${userId} AND status = 'active'
  `;
  for (const inv of rows) {
    const end = new Date(inv.end_date);
    const last = new Date(inv.last_payout);
    const effectiveEnd = now < end ? now : end;
    const msPerDay = 1000 * 60 * 60 * 24;
    const days = Math.floor((effectiveEnd - last) / msPerDay);
    if (days <= 0) continue;

    const amount = Number(inv.amount);
    const rate = Number(inv.daily_rate);
    const payout = amount * (rate / 100) * days;
    const newTotalPaid = Number(inv.total_paid) + payout;

    await sql.transaction([
      sql`UPDATE users SET balance = balance + ${payout}, total_profit = total_profit + ${payout} WHERE id = ${userId}`,
      sql`UPDATE investments SET last_payout = ${effectiveEnd.toISOString()}, total_paid = ${newTotalPaid} WHERE id = ${inv.id}`,
      sql`INSERT INTO transactions (user_id, type, amount, note)
          VALUES (${userId}, 'profit', ${payout}, ${'Lãi đầu tư ' + inv.plan_name})`
    ]);

    if (now >= end) {
      await sql`UPDATE investments SET status = 'completed' WHERE id = ${inv.id}`;
    }
  }
}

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
    const isAdmin = username === ADMIN_USER;
    const rows = await sql`
      INSERT INTO users (username, password, is_admin)
      VALUES (${username}, ${hash}, ${isAdmin})
      RETURNING id
    `;
    req.session.userId = rows[0].id;
    res.json({ ok: true, username, is_admin: isAdmin });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const rows = await sql`SELECT * FROM users WHERE username = ${username}`;
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password)))
      return res.status(401).json({ error: 'Sai tài khoản hoặc mật khẩu' });
    req.session.userId = user.id;
    res.json({ ok: true, username: user.username, is_admin: user.is_admin });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/logout', (req, res) =>
  req.session.destroy(() => res.json({ ok: true })));

// ============ USER INFO ============
app.get('/api/me', auth, async (req, res) => {
  try {
    await processPayouts(req.session.userId);
    const rows = await sql`
      SELECT id, username, balance, total_invested, total_profit, is_admin, created_at
      FROM users WHERE id = ${req.session.userId}
    `;
    const activeCount = await sql`
      SELECT COUNT(*)::int AS c FROM investments
      WHERE user_id = ${req.session.userId} AND status = 'active'
    `;
    res.json({ ...rows[0], active_investments: activeCount[0].c });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

// ============ PLANS ============
app.get('/api/plans', (_, res) => res.json(PLANS));

// ============ DEPOSIT (tạo lệnh + QR) ============
app.post('/api/deposit/create', auth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ error: 'Số tiền không hợp lệ' });
    if (amount < 10000) return res.status(400).json({ error: 'Tối thiểu 10.000 ₫' });
    if (amount > 1e9) return res.status(400).json({ error: 'Vượt hạn mức' });

    const code = 'NAP' + Date.now().toString(36).toUpperCase() +
                 Math.random().toString(36).slice(2, 6).toUpperCase();

    const rows = await sql`
      INSERT INTO deposits (user_id, amount, code)
      VALUES (${req.session.userId}, ${amount}, ${code})
      RETURNING id, amount, code, status, created_at
    `;

    // Tạo URL QR VietQR
    const qrUrl = `https://img.vietqr.io/image/${BANK.bankId}-${BANK.accountNo}-compact2.png`
      + `?amount=${amount}&addInfo=${encodeURIComponent(code)}`
      + `&accountName=${encodeURIComponent(BANK.accountName)}`;

    res.json({
      ok: true,
      deposit: rows[0],
      qrUrl,
      bank: BANK,
      content: code,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/deposits/my', auth, async (req, res) => {
  try {
    const rows = await sql`
      SELECT id, amount, code, status, created_at, processed_at
      FROM deposits WHERE user_id = ${req.session.userId}
      ORDER BY id DESC LIMIT 20
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

// ============ WITHDRAW (tạo lệnh, trừ tiền tạm) ============
app.post('/api/withdraw/create', auth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    const bankInfo = String(req.body.bankInfo || '').trim();
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ error: 'Số tiền không hợp lệ' });
    if (amount < 50000) return res.status(400).json({ error: 'Tối thiểu 50.000 ₫' });
    if (!bankInfo || bankInfo.length < 5)
      return res.status(400).json({ error: 'Nhập thông tin ngân hàng nhận tiền' });

    const rows = await sql`SELECT balance FROM users WHERE id = ${req.session.userId}`;
    if (Number(rows[0].balance) < amount)
      return res.status(400).json({ error: 'Số dư không đủ' });

    // Trừ tiền ngay (khóa tạm) + tạo lệnh pending
    await sql.transaction([
      sql`UPDATE users SET balance = balance - ${amount} WHERE id = ${req.session.userId}`,
      sql`INSERT INTO withdrawals (user_id, amount, bank_info)
          VALUES (${req.session.userId}, ${amount}, ${bankInfo})`,
      sql`INSERT INTO transactions (user_id, type, amount, note)
          VALUES (${req.session.userId}, 'withdraw_pending', ${amount}, 'Yêu cầu rút tiền')`
    ]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/withdrawals/my', auth, async (req, res) => {
  try {
    const rows = await sql`
      SELECT id, amount, bank_info, status, created_at, processed_at
      FROM withdrawals WHERE user_id = ${req.session.userId}
      ORDER BY id DESC LIMIT 20
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

// ============ INVEST ============
app.post('/api/invest', auth, async (req, res) => {
  try {
    const { planId, amount } = req.body;
    const amt = Number(amount);
    const plan = PLANS.find(p => p.id === planId);
    if (!plan) return res.status(400).json({ error: 'Gói không tồn tại' });
    if (!Number.isFinite(amt) || amt < plan.min || amt > plan.max)
      return res.status(400).json({ error: `Số tiền phải từ ${plan.min.toLocaleString()} đến ${plan.max.toLocaleString()} ₫` });

    const rows = await sql`SELECT balance FROM users WHERE id = ${req.session.userId}`;
    if (Number(rows[0].balance) < amt)
      return res.status(400).json({ error: 'Số dư không đủ' });

    const endDate = new Date(Date.now() + plan.days * 24 * 60 * 60 * 1000);
    await sql.transaction([
      sql`UPDATE users SET balance = balance - ${amt}, total_invested = total_invested + ${amt}
          WHERE id = ${req.session.userId}`,
      sql`INSERT INTO investments (user_id, plan_id, plan_name, amount, daily_rate, duration_days, end_date)
          VALUES (${req.session.userId}, ${plan.id}, ${plan.name}, ${amt}, ${plan.rate}, ${plan.days}, ${endDate.toISOString()})`,
      sql`INSERT INTO transactions (user_id, type, amount, note)
          VALUES (${req.session.userId}, 'invest', ${amt}, ${'Đầu tư gói ' + plan.name})`
    ]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/investments', auth, async (req, res) => {
  try {
    await processPayouts(req.session.userId);
    const rows = await sql`
      SELECT id, plan_name, amount, daily_rate, duration_days,
             start_date, end_date, total_paid, status
      FROM investments WHERE user_id = ${req.session.userId}
      ORDER BY id DESC
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/transactions', auth, async (req, res) => {
  try {
    await processPayouts(req.session.userId);
    const rows = await sql`
      SELECT type, amount, note, created_at
      FROM transactions WHERE user_id = ${req.session.userId}
      ORDER BY id DESC LIMIT 100
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

// ============ ADMIN API ============
app.get('/api/admin/stats', adminOnly, async (req, res) => {
  try {
    const [users, pendingD, pendingW, totalD, totalW] = await Promise.all([
      sql`SELECT COUNT(*)::int AS c FROM users`,
      sql`SELECT COUNT(*)::int AS c FROM deposits WHERE status='pending'`,
      sql`SELECT COUNT(*)::int AS c FROM withdrawals WHERE status='pending'`,
      sql`SELECT COALESCE(SUM(amount),0) AS s FROM deposits WHERE status='approved'`,
      sql`SELECT COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status='approved'`,
    ]);
    res.json({
      total_users: users[0].c,
      pending_deposits: pendingD[0].c,
      pending_withdrawals: pendingW[0].c,
      total_deposited: totalD[0].s,
      total_withdrawn: totalW[0].s,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/admin/deposits', adminOnly, async (req, res) => {
  try {
    const status = req.query.status || 'pending';
    const rows = await sql`
      SELECT d.id, d.amount, d.code, d.status, d.created_at, d.processed_at,
             u.username, u.id AS user_id
      FROM deposits d JOIN users u ON u.id = d.user_id
      WHERE d.status = ${status}
      ORDER BY d.id DESC LIMIT 100
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/admin/deposits/:id/approve', adminOnly, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const rows = await sql`SELECT * FROM deposits WHERE id = ${id} AND status = 'pending'`;
    if (!rows.length) return res.status(404).json({ error: 'Không tìm thấy hoặc đã xử lý' });
    const d = rows[0];

    await sql.transaction([
      sql`UPDATE users SET balance = balance + ${d.amount} WHERE id = ${d.user_id}`,
      sql`UPDATE deposits SET status = 'approved', processed_at = NOW() WHERE id = ${id}`,
      sql`INSERT INTO transactions (user_id, type, amount, note)
          VALUES (${d.user_id}, 'deposit', ${d.amount}, ${'Nạp tiền ' + d.code})`
    ]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/admin/deposits/:id/reject', adminOnly, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await sql`UPDATE deposits SET status = 'rejected', processed_at = NOW()
              WHERE id = ${id} AND status = 'pending'`;
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.get('/api/admin/withdrawals', adminOnly, async (req, res) => {
  try {
    const status = req.query.status || 'pending';
    const rows = await sql`
      SELECT w.id, w.amount, w.bank_info, w.status, w.created_at, w.processed_at,
             u.username, u.id AS user_id
      FROM withdrawals w JOIN users u ON u.id = w.user_id
      WHERE w.status = ${status}
      ORDER BY w.id DESC LIMIT 100
    `;
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/admin/withdrawals/:id/approve', adminOnly, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const rows = await sql`SELECT * FROM withdrawals WHERE id = ${id} AND status = 'pending'`;
    if (!rows.length) return res.status(404).json({ error: 'Không tìm thấy hoặc đã xử lý' });
    const w = rows[0];

    await sql.transaction([
      sql`UPDATE withdrawals SET status = 'approved', processed_at = NOW() WHERE id = ${id}`,
      sql`INSERT INTO transactions (user_id, type, amount, note)
          VALUES (${w.user_id}, 'withdraw', ${w.amount}, 'Rút tiền đã duyệt')`
    ]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

app.post('/api/admin/withdrawals/:id/reject', adminOnly, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const rows = await sql`SELECT * FROM withdrawals WHERE id = ${id} AND status = 'pending'`;
    if (!rows.length) return res.status(404).json({ error: 'Không tìm thấy hoặc đã xử lý' });
    const w = rows[0];

    // Hoàn tiền lại vào balance
    await sql.transaction([
      sql`UPDATE users SET balance = balance + ${w.amount} WHERE id = ${w.user_id}`,
      sql`UPDATE withdrawals SET status = 'rejected', processed_at = NOW() WHERE id = ${id}`,
      sql`INSERT INTO transactions (user_id, type, amount, note)
          VALUES (${w.user_id}, 'refund', ${w.amount}, 'Hoàn tiền do rút bị từ chối')`
    ]);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lỗi server' });
  }
});

// ============ FRONTEND ============
app.get('/', (_, res) => res.sendFile(path.join(__dirname, 'public.html')));

if (require.main === module) {
  app.listen(3000, () => console.log('🚀 http://localhost:3000'));
}
module.exports = app;
