import express from 'express';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join, extname } from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const app = express();
const PORT = 3000;
const DATA_DIR = join(__dirname, 'data');
const WORDS_FILE = join(DATA_DIR, 'words.json');
const USERS_FILE = join(DATA_DIR, 'users.json');

app.use(express.json());

// ── DB helpers ──────────────────────────────────────────────────
async function readJSON(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { return fallback; }
}
async function writeJSON(file, data) {
  if (!existsSync(DATA_DIR)) await mkdir(DATA_DIR, { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2));
}

// ── GET /api/word-of-day ────────────────────────────────────────
app.get('/api/word-of-day', async (req, res) => {
  const words = await readJSON(WORDS_FILE, []);
  const start = new Date(new Date().getFullYear(), 0, 0);
  const dayOfYear = Math.floor((Date.now() - start) / 86400000);
  res.json(words[dayOfYear % words.length] || words[0]);
});

// ── GET /api/words ──────────────────────────────────────────────
// Query params: grade, count, exclude (comma-separated ids)
app.get('/api/words', async (req, res) => {
  let words = await readJSON(WORDS_FILE, []);
  const { grade, count, exclude } = req.query;
  if (grade) words = words.filter(w => w.grade <= parseInt(grade));
  if (exclude) {
    const excl = new Set(exclude.split(','));
    words = words.filter(w => !excl.has(w.id));
  }
  // Shuffle
  for (let i = words.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [words[i], words[j]] = [words[j], words[i]];
  }
  if (count) words = words.slice(0, parseInt(count));
  res.json(words);
});

// ── GET /api/words/all ──────────────────────────────────────────
app.get('/api/words/all', async (req, res) => {
  const words = await readJSON(WORDS_FILE, []);
  res.json(words);
});

// ── POST /api/users ─────────────────────────────────────────────
app.post('/api/users', async (req, res) => {
  const { name, grade = 2, avatar = '⭐' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });

  const users = await readJSON(USERS_FILE, {});
  const existingId = Object.keys(users).find(
    id => users[id].name.toLowerCase() === name.trim().toLowerCase()
  );

  const today = new Date().toDateString();

  if (existingId) {
    const user = users[existingId];
    if (user.lastActive !== today) {
      const yesterday = new Date(Date.now() - 86400000).toDateString();
      user.streak = user.lastActive === yesterday ? (user.streak || 0) + 1 : 1;
      user.dailyXP = 0;
      user.dailyWordsLearned = 0;
      user.lastActive = today;
      await writeJSON(USERS_FILE, users);
    }
    return res.json({ id: existingId, ...user, isNew: false });
  }

  const id = crypto.randomUUID();
  const user = {
    name: name.trim(), grade: parseInt(grade), avatar,
    xp: 0, dailyXP: 0, level: 1, streak: 1,
    lastActive: today, dailyWordsLearned: 0,
    learnedWords: [], masteredWords: [],
    createdAt: new Date().toISOString(),
  };
  users[id] = user;
  await writeJSON(USERS_FILE, users);
  res.json({ id, ...user, isNew: true });
});

// ── GET /api/users/:id ──────────────────────────────────────────
app.get('/api/users/:id', async (req, res) => {
  const users = await readJSON(USERS_FILE, {});
  const user = users[req.params.id];
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ id: req.params.id, ...user });
});

// ── POST /api/users/:id/learn ───────────────────────────────────
// Body: { wordId }  → marks word as "seen", awards +5 XP
app.post('/api/users/:id/learn', async (req, res) => {
  const { wordId } = req.body;
  const users = await readJSON(USERS_FILE, {});
  const user = users[req.params.id];
  if (!user) return res.status(404).json({ error: 'User not found' });

  let xpGained = 0;
  if (!user.learnedWords.includes(wordId)) {
    user.learnedWords.push(wordId);
    user.xp = (user.xp || 0) + 5;
    user.dailyXP = (user.dailyXP || 0) + 5;
    user.dailyWordsLearned = (user.dailyWordsLearned || 0) + 1;
    xpGained = 5;
  }
  user.level = Math.max(1, Math.floor((user.xp || 0) / 100) + 1);

  await writeJSON(USERS_FILE, users);
  res.json({ id: req.params.id, xpGained, ...user });
});

// ── POST /api/users/:id/quiz ────────────────────────────────────
// Body: { wordId, correct: boolean }  → awards +10 XP if correct, marks as mastered
app.post('/api/users/:id/quiz', async (req, res) => {
  const { wordId, correct } = req.body;
  const users = await readJSON(USERS_FILE, {});
  const user = users[req.params.id];
  if (!user) return res.status(404).json({ error: 'User not found' });

  let xpGained = 0;
  if (correct) {
    user.xp = (user.xp || 0) + 10;
    user.dailyXP = (user.dailyXP || 0) + 10;
    xpGained = 10;
    if (!user.masteredWords.includes(wordId)) {
      user.masteredWords.push(wordId);
    }
    if (!user.learnedWords.includes(wordId)) {
      user.learnedWords.push(wordId);
    }
  }
  user.level = Math.max(1, Math.floor((user.xp || 0) / 100) + 1);

  await writeJSON(USERS_FILE, users);
  res.json({ id: req.params.id, xpGained, ...user });
});

// Static files — MUST be after all API routes
app.use(express.static(__dirname, { extensions: ['html'] }));

app.listen(PORT, () => console.log(`WordWiz server running at http://localhost:${PORT}`));
