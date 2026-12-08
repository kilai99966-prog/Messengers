const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const JWT_SECRET = 'change-this-secret-key-in-production-9284';
const UPLOADS = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });

const uid = () => crypto.randomBytes(8).toString('hex');

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------
function publicUser(u) {
  if (!u) return null;
  return { id: u.id, username: u.username, name: u.name, avatar: u.avatar, bio: u.bio, createdAt: u.created_at };
}
const getUser = id => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const getChat = id => db.prepare('SELECT * FROM chats WHERE id = ?').get(id);
const isMember = (chatId, userId) =>
  !!db.prepare('SELECT 1 FROM chat_members WHERE chat_id=? AND user_id=?').get(chatId, userId);
const isAdmin = (chatId, userId) =>
  !!db.prepare('SELECT 1 FROM chat_members WHERE chat_id=? AND user_id=? AND is_admin=1').get(chatId, userId);

function chatInfo(chat, userId) {
  if (!chat) return null;
  const members = db.prepare(`
    SELECT u.*, m.is_admin FROM chat_members m
    JOIN users u ON u.id = m.user_id
    WHERE m.chat_id = ?
    ORDER BY m.is_admin DESC, m.joined_at ASC
  `).all(chat.id);
  const admins = members.filter(m => m.is_admin).map(m => m.id);
  const myRow = db.prepare('SELECT last_read_at FROM chat_members WHERE chat_id=? AND user_id=?').get(chat.id, userId);
  const unread = db.prepare(`
    SELECT COUNT(*) AS c FROM messages
    WHERE chat_id=? AND deleted=0 AND sender_id != ? AND created_at > ?
  `).get(chat.id, userId, myRow ? myRow.last_read_at : 0).c;
  return {
    id: chat.id,
    type: chat.type,
    name: chat.name,
    avatar: chat.avatar,
    description: chat.description || '',
    ownerId: chat.owner_id,
    createdAt: chat.created_at,
    members: members.map(publicUser),
    admins,
    isAdmin: admins.includes(userId),
    isOwner: chat.owner_id === userId,
    unread
  };
}

function fullMsg(m) {
  if (!m) return null;
  const reactions = db.prepare('SELECT user_id, emoji FROM reactions WHERE message_id = ?').all(m.id);
  const reactionMap = {};
  for (const r of reactions) {
    reactionMap[r.emoji] = reactionMap[r.emoji] || [];
    reactionMap[r.emoji].push(r.user_id);
  }
  let replyTo = null;
  if (m.reply_to) {
    const rm = db.prepare('SELECT * FROM messages WHERE id = ?').get(m.reply_to);
    if (rm && !rm.deleted) {
      replyTo = {
        id: rm.id,
        senderId: rm.sender_id,
        text: rm.text ? rm.text.slice(0, 120) : (rm.type !== 'text' ? '[' + rm.type + ']' : ''),
        type: rm.type
      };
    }
  }
  return {
    id: m.id,
    chatId: m.chat_id,
    senderId: m.sender_id,
    text: m.text || '',
    type: m.type || 'text',
    file: m.file_url ? { url: m.file_url, name: m.file_name } : null,
    replyTo,
    reactions: reactionMap,
    edited: !!m.edited,
    deleted: !!m.deleted,
    createdAt: m.created_at
  };
}

function parseMentions(text, chatId) {
  const found = new Set();
  const re = /@([a-zA-Z0-9_]{3,20})/g;
  let m;
  while ((m = re.exec(text || ''))) {
    const u = db.prepare('SELECT id FROM users WHERE LOWER(username)=LOWER(?)').get(m[1]);
    if (u && isMember(chatId, u.id)) found.add(u.id);
  }
  return [...found];
}

function chatDisplayTitle(chatId, forUserId) {
  const c = getChat(chatId); if (!c) return '—';
  if (c.type === 'dm') {
    const other = db.prepare(`
      SELECT u.* FROM chat_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.chat_id=? AND cm.user_id != ?
    `).get(chatId, forUserId);
    return other ? (other.name || other.username) : 'Личный чат';
  }
  return c.name || 'Без названия';
}

// ---------- auth ----------
function auth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Нет токена' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = getUser(payload.id);
    if (!user) return res.status(401).json({ error: 'Пользователь не найден' });
    req.user = user;
    next();
  } catch (e) { res.status(401).json({ error: 'Неверный токен' }); }
}

// ---------- upload ----------
const storage = multer.diskStorage({
  destination: UPLOADS,
  filename: (req, file, cb) => cb(null, uid() + path.extname(file.originalname))
});
const upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });
app.post('/api/upload', auth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Нет файла' });
  res.json({ url: '/uploads/' + req.file.filename, name: req.file.originalname });
});

// ---------- register / login ----------
app.post('/api/register', async (req, res) => {
  const { username, password, name } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Заполните поля' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
    return res.status(400).json({ error: 'Юзернейм: 3-20 символов, a-z 0-9 _' });
  if (password.length < 4) return res.status(400).json({ error: 'Пароль минимум 4 символа' });
  const exists = db.prepare('SELECT 1 FROM users WHERE LOWER(username)=LOWER(?)').get(username);
  if (exists) return res.status(400).json({ error: 'Юзернейм занят' });

  const hash = await bcrypt.hash(password, 10);
  const id = uid();
  db.prepare(`INSERT INTO users (id, username, name, password, bio, created_at)
              VALUES (?, ?, ?, ?, '', ?)`).run(id, username, name || username, hash, Date.now());
  const user = getUser(id);
  const token = jwt.sign({ id }, JWT_SECRET);
  res.json({ token, user: publicUser(user) });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE LOWER(username)=LOWER(?)').get(username || '');
  if (!user) return res.status(400).json({ error: 'Неверный логин или пароль' });
  const ok = await bcrypt.compare(password, user.password);
  if (!ok) return res.status(400).json({ error: 'Неверный логин или пароль' });
  const token = jwt.sign({ id: user.id }, JWT_SECRET);
  res.json({ token, user: publicUser(user) });
});

// ---------- profile ----------
app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.put('/api/me', auth, (req, res) => {
  const { name, bio, avatar } = req.body;
  const u = req.user;
  db.prepare('UPDATE users SET name=?, bio=?, avatar=? WHERE id=?').run(
    name !== undefined ? String(name).slice(0, 60) : u.name,
    bio !== undefined ? String(bio).slice(0, 200) : u.bio,
    avatar !== undefined ? avatar : u.avatar,
    u.id
  );
  res.json({ user: publicUser(getUser(u.id)) });
});

app.get('/api/user/:username', auth, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE LOWER(username)=LOWER(?)').get(req.params.username);
  if (!u) return res.status(404).json({ error: 'Не найден' });
  res.json({ user: publicUser(u) });
});

app.get('/api/search', auth, (req, res) => {
  const q = '%' + (req.query.q || '').toLowerCase().trim() + '%';
  if (q === '%%') return res.json({ users: [] });
  const users = db.prepare(`
    SELECT * FROM users
    WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(name) LIKE ?)
    LIMIT 30
  `).all(req.user.id, q, q).map(publicUser);
  res.json({ users });
});

app.get('/api/messages/search', auth, (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ results: [] });
  const chatId = req.query.chatId || null;
  const like = '%' + q.toLowerCase() + '%';
  let rows;
  if (chatId) {
    if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
    rows = db.prepare(`
      SELECT m.* FROM messages m
      WHERE m.chat_id=? AND m.deleted=0 AND LOWER(m.text) LIKE ?
      ORDER BY m.created_at DESC LIMIT 100
    `).all(chatId, like);
  } else {
    rows = db.prepare(`
      SELECT m.* FROM messages m
      JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = ?
      WHERE m.deleted=0 AND LOWER(m.text) LIKE ?
      ORDER BY m.created_at DESC LIMIT 100
    `).all(req.user.id, like);
  }
  res.json({ results: rows.map(r => ({ ...fullMsg(r), chatTitle: chatDisplayTitle(r.chat_id, req.user.id) })) });
});

// ---------- chats ----------
app.get('/api/chats', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT c.* FROM chats c
    JOIN chat_members m ON m.chat_id = c.id
    WHERE m.user_id = ?
  `).all(req.user.id);
  const result = rows.map(c => {
    const info = chatInfo(c, req.user.id);
    const last = db.prepare(`
      SELECT * FROM messages WHERE chat_id=? AND deleted=0
      ORDER BY created_at DESC LIMIT 1
    `).get(c.id);
    info.lastMessage = last ? {
      id: last.id, text: last.text, senderId: last.sender_id,
      createdAt: last.created_at, type: last.type
    } : null;
    return info;
  }).sort((a, b) => (b.lastMessage?.createdAt || 0) - (a.lastMessage?.createdAt || 0));
  res.json({ chats: result });
});

app.post('/api/dm/:userId', auth, (req, res) => {
  const other = getUser(req.params.userId);
  if (!other) return res.status(404).json({ error: 'Не найден' });
  const found = db.prepare(`
    SELECT c.* FROM chats c
    WHERE c.type='dm'
      AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id) = 2
      AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id=c.id AND user_id=?)
      AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id=c.id AND user_id=?)
  `).get(req.user.id, other.id);
  let chat = found;
  if (!chat) {
    const id = uid();
    const now = Date.now();
    db.prepare('INSERT INTO chats (id, type, owner_id, created_at) VALUES (?,?,?,?)')
      .run(id, 'dm', req.user.id, now);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, is_admin, joined_at) VALUES (?,?,1,?)')
      .run(id, req.user.id, now);
    db.prepare('INSERT INTO chat_members (chat_id, user_id, is_admin, joined_at) VALUES (?,?,1,?)')
      .run(id, other.id, now);
    chat = getChat(id);
  }
  res.json({ chat: chatInfo(chat, req.user.id) });
});

app.post('/api/chats', auth, (req, res) => {
  const { type, name, description } = req.body;
  if (!['group', 'channel'].includes(type)) return res.status(400).json({ error: 'Неверный тип' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Введите название' });
  const id = uid();
  const now = Date.now();
  db.prepare('INSERT INTO chats (id, type, name, description, owner_id, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, type, name.trim().slice(0, 60), (description || '').slice(0, 200), req.user.id, now);
  db.prepare('INSERT INTO chat_members (chat_id, user_id, is_admin, joined_at) VALUES (?,?,1,?)')
    .run(id, req.user.id, now);
  res.json({ chat: chatInfo(getChat(id), req.user.id) });
});

app.get('/api/chats/:id', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  res.json({ chat: chatInfo(chat, req.user.id) });
});

app.put('/api/chats/:id', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  const { name, description, avatar } = req.body;
  db.prepare('UPDATE chats SET name=?, description=?, avatar=? WHERE id=?').run(
    name !== undefined && chat.type !== 'dm' ? String(name).slice(0, 60) : chat.name,
    description !== undefined ? String(description).slice(0, 200) : chat.description,
    avatar !== undefined ? avatar : chat.avatar,
    chat.id
  );
  broadcastChatUpdate(chat.id);
  res.json({ chat: chatInfo(getChat(chat.id), req.user.id) });
});

app.post('/api/chats/:id/members', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (chat.type === 'dm') return res.status(400).json({ error: 'Личный чат' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  const target = getUser(req.body.userId);
  if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
  if (isMember(chat.id, target.id)) return res.status(400).json({ error: 'Уже участник' });
  db.prepare('INSERT INTO chat_members (chat_id, user_id, is_admin, joined_at) VALUES (?,?,0,?)')
    .run(chat.id, target.id, Date.now());
  broadcastChatUpdate(chat.id);
  res.json({ chat: chatInfo(getChat(chat.id), req.user.id) });
});

app.delete('/api/chats/:id/members/:userId', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  if (req.params.userId === chat.owner_id) return res.status(400).json({ error: 'Нельзя кикнуть владельца' });
  db.prepare('DELETE FROM chat_members WHERE chat_id=? AND user_id=?').run(chat.id, req.params.userId);
  broadcastChatUpdate(chat.id);
  res.json({ ok: true });
});

app.post('/api/chats/:id/admins', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (chat.owner_id !== req.user.id) return res.status(403).json({ error: 'Только владелец' });
  const { userId, admin } = req.body;
  if (!isMember(chat.id, userId)) return res.status(400).json({ error: 'Не участник' });
  if (userId === chat.owner_id) return res.status(400).json({ error: 'Владелец всегда админ' });
  db.prepare('UPDATE chat_members SET is_admin=? WHERE chat_id=? AND user_id=?')
    .run(admin ? 1 : 0, chat.id, userId);
  broadcastChatUpdate(chat.id);
  res.json({ chat: chatInfo(getChat(chat.id), req.user.id) });
});

app.post('/api/chats/:id/leave', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  db.prepare('DELETE FROM chat_members WHERE chat_id=? AND user_id=?').run(chat.id, req.user.id);
  const remaining = db.prepare('SELECT user_id FROM chat_members WHERE chat_id=? ORDER BY joined_at').all(chat.id);
  if (!remaining.length) {
    db.prepare('DELETE FROM chats WHERE id=?').run(chat.id);
  } else if (chat.owner_id === req.user.id) {
    db.prepare('UPDATE chats SET owner_id=? WHERE id=?').run(remaining[0].user_id, chat.id);
    db.prepare('UPDATE chat_members SET is_admin=1 WHERE chat_id=? AND user_id=?').run(chat.id, remaining[0].user_id);
  }
  broadcastChatUpdate(chat.id);
  res.json({ ok: true });
});

app.delete('/api/chats/:id', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (chat.owner_id !== req.user.id) return res.status(403).json({ error: 'Только владелец' });
  broadcastToChat(chat.id, { type: 'chat_deleted', chatId: chat.id });
  db.prepare('DELETE FROM chats WHERE id=?').run(chat.id);
  res.json({ ok: true });
});

// ---------- unread ----------
app.post('/api/chats/:id/read', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const now = Date.now();
  db.prepare('UPDATE chat_members SET last_read_at=? WHERE chat_id=? AND user_id=?')
    .run(now, chat.id, req.user.id);
  sendToUser(req.user.id, { type: 'unread_update', chatId: chat.id, unread: 0 });
  res.json({ ok: true, lastReadAt: now });
});

// ---------- messages ----------
app.get('/api/chats/:id/messages', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const rows = db.prepare(`
    SELECT * FROM messages
    WHERE chat_id=? AND deleted=0
    ORDER BY created_at ASC
    LIMIT 200
  `).all(chat.id);
  res.json({ messages: rows.map(fullMsg) });
});

app.get('/api/messages/:id', auth, (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id=?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Не найдено' });
  if (!isMember(m.chat_id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  res.json({ message: fullMsg(m) });
});

app.put('/api/messages/:id', auth, (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id=?').get(req.params.id);
  if (!m || m.deleted) return res.status(404).json({ error: 'Не найдено' });
  if (m.sender_id !== req.user.id) return res.status(403).json({ error: 'Только автор' });
  if (m.type !== 'text') return res.status(400).json({ error: 'Только текст' });
  db.prepare('UPDATE messages SET text=?, edited=1 WHERE id=?')
    .run(String(req.body.text || '').slice(0, 4000), m.id);
  db.prepare('DELETE FROM mentions WHERE message_id=?').run(m.id);
  const now = Date.now();
  const text = req.body.text || '';
  for (const uidM of parseMentions(text, m.chat_id)) {
    if (uidM === req.user.id) continue;
    db.prepare('INSERT OR IGNORE INTO mentions (message_id, user_id, chat_id, created_at) VALUES (?,?,?,?)')
      .run(m.id, uidM, m.chat_id, now);
  }
  const updated = fullMsg(db.prepare('SELECT * FROM messages WHERE id=?').get(m.id));
  broadcastToChat(m.chat_id, { type: 'message_edited', message: updated });
  res.json({ message: updated });
});

app.delete('/api/messages/:id', auth, (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id=?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Не найдено' });
  const canDelete = m.sender_id === req.user.id || isAdmin(m.chat_id, req.user.id);
  if (!canDelete) return res.status(403).json({ error: 'Нет прав' });
  db.prepare('UPDATE messages SET deleted=1, text=? WHERE id=?').run('', m.id);
  db.prepare('DELETE FROM pins WHERE message_id=?').run(m.id);
  db.prepare('DELETE FROM mentions WHERE message_id=?').run(m.id);
  broadcastToChat(m.chat_id, { type: 'message_deleted', messageId: m.id, chatId: m.chat_id });
  res.json({ ok: true });
});

// ---------- reactions ----------
app.post('/api/messages/:id/reactions', auth, (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id=?').get(req.params.id);
  if (!m || m.deleted) return res.status(404).json({ error: 'Не найдено' });
  if (!isMember(m.chat_id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const emoji = String(req.body.emoji || '').slice(0, 8);
  if (!emoji) return res.status(400).json({ error: 'Пустая реакция' });
  const existing = db.prepare('SELECT 1 FROM reactions WHERE message_id=? AND user_id=? AND emoji=?')
    .get(m.id, req.user.id, emoji);
  if (existing) {
    db.prepare('DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?')
      .run(m.id, req.user.id, emoji);
  } else {
    db.prepare('DELETE FROM reactions WHERE message_id=? AND user_id=?').run(m.id, req.user.id);
    db.prepare('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?,?,?,?)')
      .run(m.id, req.user.id, emoji, Date.now());
  }
  const updated = fullMsg(db.prepare('SELECT * FROM messages WHERE id=?').get(m.id));
  broadcastToChat(m.chat_id, { type: 'message_reaction', message: updated });
  res.json({ message: updated });
});

// ---------- pins ----------
app.get('/api/chats/:id/pins', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const rows = db.prepare(`
    SELECT m.* FROM pins p JOIN messages m ON m.id = p.message_id
    WHERE p.chat_id=? AND m.deleted=0
    ORDER BY p.pinned_at DESC
  `).all(chat.id);
  res.json({ pins: rows.map(fullMsg) });
});

app.post('/api/chats/:id/pins', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  const m = db.prepare('SELECT * FROM messages WHERE id=? AND chat_id=?').get(req.body.messageId, chat.id);
  if (!m || m.deleted) return res.status(404).json({ error: 'Сообщение не найдено' });
  db.prepare('INSERT OR IGNORE INTO pins (chat_id, message_id, pinned_by, pinned_at) VALUES (?,?,?,?)')
    .run(chat.id, m.id, req.user.id, Date.now());
  broadcastToChat(chat.id, { type: 'pin_update', chatId: chat.id });
  res.json({ ok: true });
});

app.delete('/api/chats/:id/pins/:messageId', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  db.prepare('DELETE FROM pins WHERE chat_id=? AND message_id=?').run(chat.id, req.params.messageId);
  broadcastToChat(chat.id, { type: 'pin_update', chatId: chat.id });
  res.json({ ok: true });
});

// ---------- mentions ----------
app.get('/api/mentions', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT mn.chat_id, mn.message_id, mn.created_at AS mentioned_at,
           m.text, m.sender_id, m.type, m.created_at AS msg_created_at
    FROM mentions mn
    JOIN messages m ON m.id = mn.message_id AND m.deleted=0
    WHERE mn.user_id = ?
    ORDER BY mn.created_at DESC
    LIMIT 50
  `).all(req.user.id);
  res.json({
    mentions: rows.map(r => ({
      chatId: r.chat_id,
      chatTitle: chatDisplayTitle(r.chat_id, req.user.id),
      messageId: r.message_id,
      text: r.text,
      type: r.type,
      senderId: r.sender_id,
      createdAt: r.msg_created_at
    }))
  });
});

// ---------- WebSocket ----------
const sockets = new Map();
function sendToUser(userId, obj) {
  const set = sockets.get(userId); if (!set) return;
  const data = JSON.stringify(obj);
  for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
}
function broadcastToChat(chatId, obj) {
  const members = db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(chatId);
  const data = JSON.stringify(obj);
  for (const { user_id } of members) {
    const set = sockets.get(user_id); if (!set) continue;
    for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}
function broadcastChatUpdate(chatId) {
  broadcastToChat(chatId, { type: 'chat_update', chatId });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const token = url.searchParams.get('token');
  let userId;
  try { userId = jwt.verify(token, JWT_SECRET).id; } catch { ws.close(); return; }
  const user = getUser(userId);
  if (!user) { ws.close(); return; }

  ws.userId = userId;
  if (!sockets.has(userId)) sockets.set(userId, new Set());
  sockets.get(userId).add(ws);
  ws.send(JSON.stringify({ type: 'connected', userId }));

  ws.on('message', raw => {
    let data; try { data = JSON.parse(raw); } catch { return; }
    handleWS(ws, user, data);
  });
  ws.on('close', () => {
    const set = sockets.get(userId);
    if (set) { set.delete(ws); if (!set.size) sockets.delete(userId); }
  });
});

function handleWS(ws, user, data) {
  if (data.type === 'send_message') {
    const chat = getChat(data.chatId);
    if (!chat || !isMember(chat.id, user.id)) return;
    if (chat.type === 'channel' && !isAdmin(chat.id, user.id)) {
      return ws.send(JSON.stringify({ type: 'error', error: 'В канале пишут только админы' }));
    }
    const msgType = ['text', 'image', 'file', 'voice'].includes(data.msgType) ? data.msgType : 'text';
    const text = String(data.text || '').slice(0, 4000);
    const file = data.file && data.file.url ? data.file : null;
    if (!text && !file) return;

    let replyTo = null;
    if (data.replyTo) {
      const rm = db.prepare('SELECT id FROM messages WHERE id=? AND chat_id=?').get(data.replyTo, chat.id);
      if (rm) replyTo = rm.id;
    }

    const id = uid();
    const now = Date.now();
    db.prepare(`INSERT INTO messages
      (id, chat_id, sender_id, text, type, file_url, file_name, reply_to, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      id, chat.id, user.id, text, msgType,
      file ? file.url : null, file ? file.name : null,
      replyTo, now
    );

    const mentionIds = parseMentions(text, chat.id).filter(x => x !== user.id);
    for (const mid of mentionIds) {
      db.prepare('INSERT OR IGNORE INTO mentions (message_id, user_id, chat_id, created_at) VALUES (?,?,?,?)')
        .run(id, mid, chat.id, now);
    }

    const members = db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(chat.id);
    for (const { user_id } of members) {
      if (user_id === user.id) continue;
      const myRow = db.prepare('SELECT last_read_at FROM chat_members WHERE chat_id=? AND user_id=?')
        .get(chat.id, user_id);
      const unread = db.prepare(`
        SELECT COUNT(*) AS c FROM messages
        WHERE chat_id=? AND deleted=0 AND sender_id != ? AND created_at > ?
      `).get(chat.id, user_id, myRow?.last_read_at || 0).c;
      sendToUser(user_id, { type: 'unread_update', chatId: chat.id, unread });
    }

    const msg = fullMsg(db.prepare('SELECT * FROM messages WHERE id=?').get(id));
    broadcastToChat(chat.id, { type: 'new_message', message: msg });

    for (const mid of mentionIds) {
      sendToUser(mid, { type: 'mention_notify', chatId: chat.id, message: msg });
    }
    if (replyTo) {
      const orig = db.prepare('SELECT sender_id FROM messages WHERE id=?').get(replyTo);
      if (orig && orig.sender_id !== user.id) {
        sendToUser(orig.sender_id, { type: 'reply_notify', chatId: chat.id, message: msg });
      }
    }
  }

  if (data.type === 'typing') {
    if (!isMember(data.chatId, user.id)) return;
    const members = db.prepare('SELECT user_id FROM chat_members WHERE chat_id=?').all(data.chatId);
    for (const { user_id } of members) {
      if (user_id === user.id) continue;
      sendToUser(user_id, { type: 'typing', chatId: data.chatId, userId: user.id, username: user.username });
    }
  }
}

// ---------- start ----------
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Сервер: http://localhost:${PORT}`));