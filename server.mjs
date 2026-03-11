import express from 'express';
import Database from 'better-sqlite3';
import { readFileSync, existsSync, renameSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const app = express();
const PORT = 3000;
const DATA_DIR = join(__dirname, 'data');

app.use(express.json());

// ── Words: load once into memory at startup ──────────────────────
const WORDS = JSON.parse(readFileSync(join(DATA_DIR, 'words.json'), 'utf8'));
const WORDS_MAP = Object.fromEntries(WORDS.map(w => [w.id, w]));
console.log(`✓ Loaded ${WORDS.length} words into memory`);

// ── SQLite setup ─────────────────────────────────────────────────
const db = new Database(join(DATA_DIR, 'wordwiz.db'));
db.pragma('journal_mode = WAL');   // safe concurrent reads
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL UNIQUE COLLATE NOCASE,
    grade          INTEGER NOT NULL DEFAULT 2,
    avatar         TEXT NOT NULL DEFAULT '⭐',
    xp             INTEGER NOT NULL DEFAULT 0,
    daily_xp       INTEGER NOT NULL DEFAULT 0,
    level          INTEGER NOT NULL DEFAULT 1,
    streak         INTEGER NOT NULL DEFAULT 1,
    last_active    TEXT NOT NULL,
    daily_words    INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_words (
    user_id    TEXT NOT NULL,
    word_id    TEXT NOT NULL,
    mastered   INTEGER NOT NULL DEFAULT 0,
    learned_at TEXT NOT NULL DEFAULT (date('now')),
    PRIMARY KEY (user_id, word_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_user_words_user ON user_words(user_id);
`);
console.log('✓ SQLite database ready');

// ── Migrate from users.json if it exists ────────────────────────
const LEGACY_FILE = join(DATA_DIR, 'users.json');
if (existsSync(LEGACY_FILE)) {
  try {
    const legacy = JSON.parse(readFileSync(LEGACY_FILE, 'utf8'));
    const insert = db.prepare(`
      INSERT OR IGNORE INTO users (id, name, grade, avatar, xp, daily_xp, level, streak, last_active, daily_words, created_at)
      VALUES (@id, @name, @grade, @avatar, @xp, @daily_xp, @level, @streak, @last_active, @daily_words, @created_at)
    `);
    const insertWord = db.prepare(`
      INSERT OR IGNORE INTO user_words (user_id, word_id, mastered) VALUES (?, ?, ?)
    `);
    const migrate = db.transaction(() => {
      for (const [id, u] of Object.entries(legacy)) {
        insert.run({
          id, name: u.name, grade: u.grade || 2, avatar: u.avatar || '⭐',
          xp: u.xp || 0, daily_xp: u.dailyXP || 0, level: u.level || 1,
          streak: u.streak || 1, last_active: u.lastActive || new Date().toDateString(),
          daily_words: u.dailyWordsLearned || 0, created_at: u.createdAt || new Date().toISOString(),
        });
        for (const wid of (u.learnedWords || [])) {
          insertWord.run(id, wid, (u.masteredWords || []).includes(wid) ? 1 : 0);
        }
      }
    });
    migrate();
    renameSync(LEGACY_FILE, LEGACY_FILE + '.migrated');
    console.log(`✓ Migrated ${Object.keys(legacy).length} users from users.json → SQLite`);
  } catch (e) {
    console.warn('Migration warning:', e.message);
  }
}

// ── Helpers ──────────────────────────────────────────────────────
function formatUser(row) {
  if (!row) return null;
  const words = db.prepare('SELECT word_id, mastered FROM user_words WHERE user_id = ?').all(row.id);
  return {
    id:                row.id,
    name:              row.name,
    grade:             row.grade,
    avatar:            row.avatar,
    xp:                row.xp,
    dailyXP:           row.daily_xp,
    level:             row.level,
    streak:            row.streak,
    lastActive:        row.last_active,
    dailyWordsLearned: row.daily_words,
    createdAt:         row.created_at,
    learnedWords:      words.map(w => w.word_id),
    masteredWords:     words.filter(w => w.mastered).map(w => w.word_id),
  };
}

// ── GET /api/word-of-day ─────────────────────────────────────────
app.get('/api/word-of-day', (req, res) => {
  const start = new Date(new Date().getFullYear(), 0, 0);
  const day = Math.floor((Date.now() - start) / 86400000);
  res.json(WORDS[day % WORDS.length]);
});

// ── GET /api/words/all ───────────────────────────────────────────
app.get('/api/words/all', (req, res) => res.json(WORDS));

// ── GET /api/words ───────────────────────────────────────────────
app.get('/api/words', (req, res) => {
  const { grade, count, exclude } = req.query;
  const excl = new Set(exclude ? exclude.split(',') : []);
  let words = WORDS.filter(w =>
    (!grade || w.grade <= parseInt(grade)) && !excl.has(w.id)
  );
  // Shuffle (Fisher-Yates)
  for (let i = words.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [words[i], words[j]] = [words[j], words[i]];
  }
  res.json(count ? words.slice(0, parseInt(count)) : words);
});

// ── POST /api/users ──────────────────────────────────────────────
app.post('/api/users', (req, res) => {
  const { name, grade = 2, avatar = '⭐' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });

  const today = new Date().toDateString();
  let row = db.prepare('SELECT * FROM users WHERE name = ? COLLATE NOCASE').get(name.trim());

  if (row) {
    // Returning user — update streak if needed
    if (row.last_active !== today) {
      const yesterday = new Date(Date.now() - 86400000).toDateString();
      const newStreak = row.last_active === yesterday ? row.streak + 1 : 1;
      db.prepare(`
        UPDATE users SET streak = ?, daily_xp = 0, daily_words = 0, last_active = ? WHERE id = ?
      `).run(newStreak, today, row.id);
      row = db.prepare('SELECT * FROM users WHERE id = ?').get(row.id);
    }
    return res.json({ ...formatUser(row), isNew: false });
  }

  // New user
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO users (id, name, grade, avatar, xp, daily_xp, level, streak, last_active, daily_words, created_at)
    VALUES (?, ?, ?, ?, 0, 0, 1, 1, ?, 0, ?)
  `).run(id, name.trim(), parseInt(grade), avatar, today, new Date().toISOString());

  res.json({ ...formatUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)), isNew: true });
});

// ── GET /api/users/:id ───────────────────────────────────────────
app.get('/api/users/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'User not found' });
  res.json(formatUser(row));
});

// ── POST /api/users/:id/learn ────────────────────────────────────
app.post('/api/users/:id/learn', (req, res) => {
  const { wordId } = req.body;
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'User not found' });

  const existing = db.prepare('SELECT 1 FROM user_words WHERE user_id = ? AND word_id = ?').get(req.params.id, wordId);
  let xpGained = 0;

  if (!existing) {
    db.prepare('INSERT INTO user_words (user_id, word_id, mastered) VALUES (?, ?, 0)').run(req.params.id, wordId);
    const newXp = row.xp + 5;
    const newLevel = Math.max(1, Math.floor(newXp / 100) + 1);
    db.prepare(`
      UPDATE users SET xp = ?, daily_xp = daily_xp + 5, daily_words = daily_words + 1, level = ? WHERE id = ?
    `).run(newXp, newLevel, req.params.id);
    xpGained = 5;
  }

  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  res.json({ ...formatUser(updated), xpGained });
});

// ── POST /api/users/:id/quiz ─────────────────────────────────────
app.post('/api/users/:id/quiz', (req, res) => {
  const { wordId, correct } = req.body;
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'User not found' });

  let xpGained = 0;
  if (correct) {
    // Upsert word as mastered
    db.prepare(`
      INSERT INTO user_words (user_id, word_id, mastered) VALUES (?, ?, 1)
      ON CONFLICT(user_id, word_id) DO UPDATE SET mastered = 1
    `).run(req.params.id, wordId);
    const newXp = row.xp + 10;
    const newLevel = Math.max(1, Math.floor(newXp / 100) + 1);
    db.prepare('UPDATE users SET xp = ?, daily_xp = daily_xp + 10, level = ? WHERE id = ?')
      .run(newXp, newLevel, req.params.id);
    xpGained = 10;
  }

  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  res.json({ ...formatUser(updated), xpGained });
});

// ── Static files (after all API routes) ─────────────────────────
app.use(express.static(__dirname, { extensions: ['html'] }));

app.listen(PORT, () => console.log(`WordWiz server running at http://localhost:${PORT}`));
