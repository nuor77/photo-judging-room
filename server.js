const express = require('express');
const session = require('express-session');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!process.env.LEADER_PASSWORD) {
  console.error('Missing LEADER_PASSWORD environment variable. Set a strong leader password before starting.');
  process.exit(1);
}

const db = new Database(path.join(DATA_DIR, 'judging.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS judges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    image_no INTEGER NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    judge_id INTEGER NOT NULL REFERENCES judges(id) ON DELETE CASCADE,
    value TEXT NOT NULL CHECK(value IN ('pass','fail')),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(image_id, judge_id)
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS leader_sessions (
    session_id TEXT PRIMARY KEY,
    last_seen INTEGER NOT NULL
  );
`);
const getSetting = db.prepare('SELECT value FROM settings WHERE key=?');
const setSetting = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
if (!getSetting.get('current_image_id')) setSetting.run('current_image_id', '');

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPin(pin, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expected] = stored.split(':');
  const actual = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}
function currentImageId() { return Number(getSetting.get('current_image_id')?.value || 0) || null; }
function secondLeaderEnabled() { return getSetting.get('allow_second_leader')?.value === '1'; }
function cleanLeaderSessions() {
  // A leader session is considered active while it sends a heartbeat at least once every 45 seconds.
  db.prepare('DELETE FROM leader_sessions WHERE last_seen < ?').run(Date.now() - 45000);
}
function activeLeaderCount() {
  cleanLeaderSessions();
  return db.prepare('SELECT COUNT(*) AS n FROM leader_sessions').get().n;
}
function touchLeaderSession(sessionId) {
  db.prepare(`INSERT INTO leader_sessions(session_id,last_seen) VALUES(?,?)
    ON CONFLICT(session_id) DO UPDATE SET last_seen=excluded.last_seen`).run(sessionId, Date.now());
}
function currentImages() { return db.prepare('SELECT id,image_no,original_name,created_at FROM images ORDER BY image_no').all(); }
function resultForImage(imageId, votes, judgeCount) {
  const pass = votes.filter(v => v.value === 'pass').length;
  const fail = votes.filter(v => v.value === 'fail').length;
  const total = pass + fail;
  const majority = Math.floor(judgeCount / 2) + 1;
  let status = 'pending';

  // A strict majority decides the result, even if one judge has not voted yet.
  if (judgeCount > 0 && pass >= majority) status = 'passed';
  else if (judgeCount > 0 && fail >= majority) status = 'not_passed';
  // A tie is only final after every configured judge has submitted a vote.
  else if (judgeCount > 0 && total === judgeCount && pass === fail) status = 'tie';

  return { imageId, pass, fail, total, judgeCount, majority, status };
}
function stateFor(user) {
  const images = currentImages();
  const judges = db.prepare('SELECT id,name FROM judges ORDER BY id').all();
  const votes = db.prepare(`SELECT v.image_id,v.judge_id,v.value,v.updated_at,j.name AS judge_name
    FROM votes v JOIN judges j ON j.id=v.judge_id`).all();
  const ownVotes = user.role === 'judge' ? votes.filter(v => v.judge_id === user.judgeId) : [];
  const currentId = currentImageId();
  if (user.role === 'leader') {
    const results = images.map(img => {
      const imageVotes = votes.filter(v => v.image_id === img.id);
      return { ...img, votes: imageVotes, result: resultForImage(img.id, imageVotes, judges.length) };
    });
    return {
      role: 'leader', images, judges, currentImageId: currentId, results,
      allowSecondLeader: secondLeaderEnabled(),
      activeLeaderCount: activeLeaderCount()
    };
  }
  return {
    role: 'judge', judgeId: user.judgeId,
    currentImageId: currentId,
    currentImage: images.find(i => i.id === currentId) || null,
    images: images.map(i => ({ id: i.id, image_no: i.image_no })),
    ownVotes: ownVotes.map(v => ({ image_id: v.image_id, value: v.value, updated_at: v.updated_at }))
  };
}
function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'يلزم تسجيل الدخول' });
  next();
}
function requireLeader(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'leader') return res.status(403).json({ error: 'هذه الصلاحية لليدر فقط' });
  next();
}
function requireJudge(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'judge') return res.status(403).json({ error: 'هذه الصلاحية للحكام فقط' });
  next();
}

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'change-this-session-secret-before-deploying',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 12 * 60 * 60 * 1000 }
});
app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${path.extname(file.originalname).toLowerCase()}`)
});
const upload = multer({
  storage,
  limits: { fileSize: 12 * 1024 * 1024, files: 50 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    cb(allowed.includes(file.mimetype) ? null : new Error('يسمح فقط بصور JPG وPNG وWEBP وGIF'), allowed.includes(file.mimetype));
  }
});

app.get('/api/me', (req, res) => res.json({ user: req.session.user || null }));
app.post('/api/login/leader', (req, res) => {
  const supplied = Buffer.from(String(req.body?.password || ''));
  const expected = Buffer.from(String(process.env.LEADER_PASSWORD));
  if (!supplied.length || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ error: 'كلمة مرور الليدر غير صحيحة' });
  }

  cleanLeaderSessions();
  const existingSession = db.prepare('SELECT session_id FROM leader_sessions WHERE session_id=?').get(req.sessionID);
  const maxLeaders = secondLeaderEnabled() ? 2 : 1;
  const currentLeaders = activeLeaderCount();
  if (!existingSession && currentLeaders >= maxLeaders) {
    return res.status(403).json({
      error: secondLeaderEnabled()
        ? 'الحد الأقصى لليدرين قد اكتمل. يوجد ليدران داخل النظام حاليًا.'
        : 'دخول ليدر واحد فقط مسموح حاليًا. فعّل خيار الليدر الثاني من لوحة التحكم أولًا.'
    });
  }

  req.session.user = { role: 'leader' };
  touchLeaderSession(req.sessionID);
  req.session.save(err => {
    if (err) {
      db.prepare('DELETE FROM leader_sessions WHERE session_id=?').run(req.sessionID);
      return res.status(500).json({ error: 'تعذر حفظ جلسة الدخول، حاول مرة أخرى' });
    }
    res.json({ ok: true, user: req.session.user });
  });
});
app.post('/api/login/judge', (req, res) => {
  const judge = db.prepare('SELECT id,name,pin_hash FROM judges WHERE id=?').get(Number(req.body?.judgeId));
  if (!judge || !verifyPin(req.body?.pin || '', judge.pin_hash)) return res.status(401).json({ error: 'بيانات الحكم غير صحيحة' });
  req.session.user = { role: 'judge', judgeId: judge.id, judgeName: judge.name };
  req.session.save(() => res.json({ ok: true, user: req.session.user }));
});
app.post('/api/logout', requireAuth, (req, res) => {
  if (req.session.user?.role === 'leader') {
    db.prepare('DELETE FROM leader_sessions WHERE session_id=?').run(req.sessionID);
  }
  req.session.destroy(() => res.json({ ok: true }));
});
app.get('/api/state', requireAuth, (req, res) => res.json(stateFor(req.session.user)));
app.post('/api/leader/heartbeat', requireLeader, (req, res) => {
  cleanLeaderSessions();
  const existingSession = db.prepare('SELECT session_id FROM leader_sessions WHERE session_id=?').get(req.sessionID);
  const maxLeaders = secondLeaderEnabled() ? 2 : 1;
  if (!existingSession && activeLeaderCount() >= maxLeaders) {
    return res.status(403).json({ error: 'انتهت صلاحية دخول الليدر؛ الحد المسموح من جلسات الليدر مكتمل.' });
  }
  touchLeaderSession(req.sessionID);
  res.json({ ok: true });
});
app.put('/api/settings/second-leader', requireLeader, (req, res) => {
  const enabled = req.body?.enabled === true;
  setSetting.run('allow_second_leader', enabled ? '1' : '0');
  io.emit('state:changed');
  res.json({ ok: true, enabled, activeLeaderCount: activeLeaderCount() });
});
app.get('/api/judge-list', (_req, res) => res.json(db.prepare('SELECT id,name FROM judges ORDER BY id').all()));

app.post('/api/judges', requireLeader, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const pin = String(req.body?.pin || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'اكتب اسم الحكم (حتى 40 حرفًا)' });
  if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'رمز الحكم يجب أن يكون من 4 إلى 8 أرقام' });
  if (db.prepare('SELECT COUNT(*) AS n FROM judges').get().n >= 4) return res.status(400).json({ error: 'الحد الأقصى أربعة حكام' });
  const info = db.prepare('INSERT INTO judges(name,pin_hash) VALUES(?,?)').run(name, hashPin(pin));
  io.emit('state:changed');
  res.json({ ok: true, judge: { id: Number(info.lastInsertRowid), name } });
});
app.put('/api/judges/:id/pin', requireLeader, (req, res) => {
  const pin = String(req.body?.pin || '').trim();
  if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'رمز الحكم يجب أن يكون من 4 إلى 8 أرقام' });
  const info = db.prepare('UPDATE judges SET pin_hash=? WHERE id=?').run(hashPin(pin), Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'الحكم غير موجود' });
  res.json({ ok: true });
});
app.delete('/api/judges/:id', requireLeader, (req, res) => {
  db.prepare('DELETE FROM judges WHERE id=?').run(Number(req.params.id));
  io.emit('state:changed');
  res.json({ ok: true });
});

app.post('/api/images', requireLeader, (req, res, next) => {
  upload.array('photos', 50)(req, res, err => err ? next(err) : next());
}, (req, res) => {
  const files = req.files || [];
  const currentCount = db.prepare('SELECT COUNT(*) AS n FROM images').get().n;
  if (!files.length) return res.status(400).json({ error: 'اختر صورة واحدة على الأقل' });
  if (currentCount + files.length > 50) {
    files.forEach(f => fs.existsSync(f.path) && fs.unlinkSync(f.path));
    return res.status(400).json({ error: `المسموح 50 صورة فقط. المتبقي ${50 - currentCount}` });
  }
  let nextNo = (db.prepare('SELECT COALESCE(MAX(image_no),0)+1 AS n FROM images').get().n);
  const insert = db.prepare('INSERT INTO images(image_no,filename,original_name) VALUES(?,?,?)');
  const transaction = db.transaction(() => files.forEach(f => insert.run(nextNo++, f.filename, f.originalname)));
  transaction();
  if (!currentImageId()) setSetting.run('current_image_id', String(db.prepare('SELECT id FROM images ORDER BY image_no LIMIT 1').get().id));
  io.emit('state:changed');
  res.json({ ok: true, added: files.length, images: currentImages() });
});
app.delete('/api/images/:id', requireLeader, (req, res) => {
  const img = db.prepare('SELECT * FROM images WHERE id=?').get(Number(req.params.id));
  if (!img) return res.status(404).json({ error: 'الصورة غير موجودة' });
  db.prepare('DELETE FROM images WHERE id=?').run(img.id);
  const next = db.prepare('SELECT id FROM images ORDER BY image_no LIMIT 1').get();
  if (currentImageId() === img.id) setSetting.run('current_image_id', next ? String(next.id) : '');
  const filePath = path.join(UPLOAD_DIR, img.filename);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  io.emit('state:changed');
  res.json({ ok: true });
});
app.post('/api/current-image', requireLeader, (req, res) => {
  const id = Number(req.body?.imageId);
  if (id && !db.prepare('SELECT id FROM images WHERE id=?').get(id)) return res.status(404).json({ error: 'الصورة غير موجودة' });
  setSetting.run('current_image_id', id ? String(id) : '');
  io.emit('state:changed');
  res.json({ ok: true });
});
app.post('/api/vote', requireJudge, (req, res) => {
  const imageId = Number(req.body?.imageId);
  const value = req.body?.value;
  if (!['pass', 'fail'].includes(value)) return res.status(400).json({ error: 'اختر مجتاز أو غير مجتاز' });
  if (!imageId || currentImageId() !== imageId) return res.status(409).json({ error: 'يمكن تقييم الصورة المعروضة حاليًا فقط' });
  const exists = db.prepare('SELECT id FROM images WHERE id=?').get(imageId);
  if (!exists) return res.status(404).json({ error: 'الصورة غير موجودة' });
  db.prepare(`INSERT INTO votes(image_id,judge_id,value,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(image_id,judge_id) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`)
    .run(imageId, req.session.user.judgeId, value);
  io.emit('state:changed');
  res.json({ ok: true, value });
});
app.get('/image/:id', requireAuth, (req, res) => {
  const img = db.prepare('SELECT filename FROM images WHERE id=?').get(Number(req.params.id));
  if (!img) return res.sendStatus(404);
  const filePath = path.join(UPLOAD_DIR, img.filename);
  if (!fs.existsSync(filePath)) return res.sendStatus(404);
  res.sendFile(filePath);
});
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(400).json({ error: err.message || 'حدث خطأ غير متوقع' });
});

io.engine.use(sessionMiddleware);
io.use((socket, next) => {
  if (!socket.request.session?.user) return next(new Error('unauthorized'));
  next();
});
io.on('connection', socket => { socket.emit('connected'); });

server.listen(PORT, () => console.log(`Photo judging app listening on ${PORT}`));
