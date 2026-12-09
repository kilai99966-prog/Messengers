const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const JWT_SECRET = 'change-this-secret-key-in-production-9284';
const UPLOADS = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });

const uid = () => crypto.randomBytes(8).toString('hex');

app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ========== ПРОСТАЯ БАЗА ДАННЫХ НА JSON ==========
const DB_FILE = path.join(__dirname, 'database.json');
let db = { users: [], chats: [], messages: [], chat_members: [], reactions: [], pins: [], mentions: [] };

if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = { ...db, ...loaded };
  } catch (e) {
    console.error('Ошибка чтения базы, создаём новую');
  }
}

let saveTimer = null;
function saveDB() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    saveTimer = null;
  }, 500);
}

// ---------- helpers ----------
function publicUser(u) {
  if (!u) return null;
  return { id: u.id, username: u.username, name: u.name, avatar: u.avatar, bio: u.bio, createdAt: u.created_at };
}
const getUser = id => db.users.find(u => u.id === id);
const getUserByUsername = username => db.users.find(u => u.username.toLowerCase() === username.toLowerCase());
const getChat = id => db.chats.find(c => c.id === id);
const isMember = (chatId, userId) => !!db.chat_members.find(m => m.chat_id === chatId && m.user_id === userId);
const isAdmin = (chatId, userId) => !!db.chat_members.find(m => m.chat_id === chatId && m.user_id === userId && m.is_admin === 1);

function chatInfo(chat, userId) {
  if (!chat) return null;
  const members = db.chat_members.filter(m => m.chat_id === chat.id);
  const users = members.map(m => {
    const u = getUser(m.user_id);
    return u ? { ...publicUser(u), is_admin: m.is_admin } : null;
  }).filter(Boolean);
  const admins = members.filter(m => m.is_admin).map(m => m.user_id);
  
  const myRow = db.chat_members.find(m => m.chat_id === chat.id && m.user_id === userId);
  const lastRead = myRow ? myRow.last_read_at : 0;
  const unread = db.messages.filter(m => m.chat_id === chat.id && !m.deleted && m.sender_id !== userId && m.created_at > lastRead).length;

  return {
    id: chat.id,
    type: chat.type,
    name: chat.name,
    avatar: chat.avatar,
    description: chat.description || '',
    ownerId: chat.owner_id,
    createdAt: chat.created_at,
    members: users,
    admins,
    isAdmin: admins.includes(userId),
    isOwner: chat.owner_id === userId,
    unread
  };
}

function fullMsg(m) {
  if (!m) return null;
  const reactions = db.reactions.filter(r => r.message_id === m.id);
  const reactionMap = {};
  for (const r of reactions) {
    reactionMap[r.emoji] = reactionMap[r.emoji] || [];
    reactionMap[r.emoji].push(r.user_id);
  }
  let replyTo = null;
  if (m.reply_to) {
    const rm = db.messages.find(x => x.id === m.reply_to);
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
    const u = getUserByUsername(m[1]);
    if (u && isMember(chatId, u.id)) found.add(u.id);
  }
  return [...found];
}

function chatDisplayTitle(chatId, forUserId) {
  const c = getChat(chatId); if (!c) return '—';
  if (c.type === 'dm') {
    const otherMember = db.chat_members.find(m => m.chat_id === chatId && m.user_id !== forUserId);
    if (otherMember) {
      const u = getUser(otherMember.user_id);
      return u ? (u.name || u.username) : 'Личный чат';
    }
    return 'Личный чат';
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
  const exists = getUserByUsername(username);
  if (exists) return res.status(400).json({ error: 'Юзернейм занят' });

  const hash = await bcrypt.hash(password, 10);
  const id = uid();
  const user = { id, username, name: name || username, password: hash, bio: '', avatar: null, created_at: Date.now() };
  db.users.push(user);
  saveDB();
  const token = jwt.sign({ id }, JWT_SECRET);
  res.json({ token, user: publicUser(user) });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const user = getUserByUsername(username || '');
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
  if (name !== undefined) u.name = String(name).slice(0, 60);
  if (bio !== undefined) u.bio = String(bio).slice(0, 200);
  if (avatar !== undefined) u.avatar = avatar;
  saveDB();
  res.json({ user: publicUser(u) });
});

app.get('/api/user/:username', auth, (req, res) => {
  const u = getUserByUsername(req.params.username);
  if (!u) return res.status(404).json({ error: 'Не найден' });
  res.json({ user: publicUser(u) });
});

app.get('/api/search', auth, (req, res) => {
  const q = (req.query.q || '').toLowerCase().trim();
  if (!q) return res.json({ users: [] });
  const users = db.users.filter(u => u.id !== req.user.id && (u.username.toLowerCase().includes(q) || u.name.toLowerCase().includes(q))).slice(0, 30).map(publicUser);
  res.json({ users });
});

app.get('/api/messages/search', auth, (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  if (!q) return res.json({ results: [] });
  const chatId = req.query.chatId || null;
  
  let msgs = db.messages.filter(m => !m.deleted && m.text.toLowerCase().includes(q));
  if (chatId) {
    if (!isMember(chatId, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
    msgs = msgs.filter(m => m.chat_id === chatId);
  } else {
    const myChats = db.chat_members.filter(cm => cm.user_id === req.user.id).map(cm => cm.chat_id);
    msgs = msgs.filter(m => myChats.includes(m.chat_id));
  }

  res.json({ results: msgs.sort((a, b) => b.created_at - a.created_at).slice(0, 100).map(r => ({ ...fullMsg(r), chatTitle: chatDisplayTitle(r.chat_id, req.user.id) })) });
});

// ---------- chats ----------
app.get('/api/chats', auth, (req, res) => {
  const myMembers = db.chat_members.filter(m => m.user_id === req.user.id);
  const chats = myMembers.map(m => getChat(m.chat_id)).filter(Boolean);
  
  const result = chats.map(c => {
    const info = chatInfo(c, req.user.id);
    const last = db.messages.filter(m => m.chat_id === c.id && !m.deleted).sort((a,b) => b.created_at - a.created_at)[0];
    info.lastMessage = last ? { id: last.id, text: last.text, senderId: last.sender_id, createdAt: last.created_at, type: last.type } : null;
    return info;
  }).sort((a, b) => (b.lastMessage?.createdAt || 0) - (a.lastMessage?.createdAt || 0));
  
  res.json({ chats: result });
});

app.post('/api/dm/:userId', auth, (req, res) => {
  const other = getUser(req.params.userId);
  if (!other) return res.status(404).json({ error: 'Не найден' });
  
  let chat = db.chats.find(c => {
    if (c.type !== 'dm') return false;
    const members = db.chat_members.filter(m => m.chat_id === c.id).map(m => m.user_id);
    return members.length === 2 && members.includes(req.user.id) && members.includes(other.id);
  });

  if (!chat) {
    const id = uid();
    chat = { id, type: 'dm', owner_id: req.user.id, created_at: Date.now() };
    db.chats.push(chat);
    db.chat_members.push({ chat_id: id, user_id: req.user.id, is_admin: 1, joined_at: Date.now(), last_read_at: 0 });
    db.chat_members.push({ chat_id: id, user_id: other.id, is_admin: 1, joined_at: Date.now(), last_read_at: 0 });
    saveDB();
  }
  res.json({ chat: chatInfo(chat, req.user.id) });
});

app.post('/api/chats', auth, (req, res) => {
  const { type, name, description } = req.body;
  if (!['group', 'channel'].includes(type)) return res.status(400).json({ error: 'Неверный тип' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Введите название' });
  const id = uid();
  const chat = { id, type, name: name.trim().slice(0, 60), description: (description || '').slice(0, 200), owner_id: req.user.id, avatar: null, created_at: Date.now() };
  db.chats.push(chat);
  db.chat_members.push({ chat_id: id, user_id: req.user.id, is_admin: 1, joined_at: Date.now(), last_read_at: 0 });
  saveDB();
  res.json({ chat: chatInfo(chat, req.user.id) });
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
  if (name !== undefined && chat.type !== 'dm') chat.name = String(name).slice(0, 60);
  if (description !== undefined) chat.description = String(description).slice(0, 200);
  if (avatar !== undefined) chat.avatar = avatar;
  saveDB();
  broadcastChatUpdate(chat.id);
  res.json({ chat: chatInfo(chat, req.user.id) });
});

app.post('/api/chats/:id/members', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (chat.type === 'dm') return res.status(400).json({ error: 'Личный чат' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  const target = getUser(req.body.userId);
  if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
  if (isMember(chat.id, target.id)) return res.status(400).json({ error: 'Уже участник' });
  db.chat_members.push({ chat_id: chat.id, user_id: target.id, is_admin: 0, joined_at: Date.now(), last_read_at: 0 });
  saveDB();
  broadcastChatUpdate(chat.id);
  res.json({ chat: chatInfo(chat, req.user.id) });
});

app.delete('/api/chats/:id/members/:userId', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  if (req.params.userId === chat.owner_id) return res.status(400).json({ error: 'Нельзя кикнуть владельца' });
  db.chat_members = db.chat_members.filter(m => !(m.chat_id === chat.id && m.user_id === req.params.userId));
  saveDB();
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
  const m = db.chat_members.find(m => m.chat_id === chat.id && m.user_id === userId);
  if (m) m.is_admin = admin ? 1 : 0;
  saveDB();
  broadcastChatUpdate(chat.id);
  res.json({ chat: chatInfo(chat, req.user.id) });
});

app.post('/api/chats/:id/leave', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  db.chat_members = db.chat_members.filter(m => !(m.chat_id === chat.id && m.user_id === req.user.id));
  
  const remaining = db.chat_members.filter(m => m.chat_id === chat.id);
  if (!remaining.length) {
    db.chats = db.chats.filter(c => c.id !== chat.id);
  } else if (chat.owner_id === req.user.id) {
    chat.owner_id = remaining[0].user_id;
    remaining[0].is_admin = 1;
  }
  saveDB();
  broadcastChatUpdate(chat.id);
  res.json({ ok: true });
});

app.delete('/api/chats/:id', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (chat.owner_id !== req.user.id) return res.status(403).json({ error: 'Только владелец' });
  broadcastToChat(chat.id, { type: 'chat_deleted', chatId: chat.id });
  db.chats = db.chats.filter(c => c.id !== chat.id);
  saveDB();
  res.json({ ok: true });
});

// ---------- unread ----------
app.post('/api/chats/:id/read', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const m = db.chat_members.find(m => m.chat_id === chat.id && m.user_id === req.user.id);
  if (m) { m.last_read_at = Date.now(); saveDB(); }
  sendToUser(req.user.id, { type: 'unread_update', chatId: chat.id, unread: 0 });
  res.json({ ok: true, lastReadAt: m?.last_read_at });
});

// ---------- messages ----------
app.get('/api/chats/:id/messages', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const rows = db.messages.filter(m => m.chat_id === chat.id && !m.deleted).sort((a,b) => a.created_at - b.created_at).slice(-200);
  res.json({ messages: rows.map(fullMsg) });
});

app.put('/api/messages/:id', auth, (req, res) => {
  const m = db.messages.find(x => x.id === req.params.id);
  if (!m || m.deleted) return res.status(404).json({ error: 'Не найдено' });
  if (m.sender_id !== req.user.id) return res.status(403).json({ error: 'Только автор' });
  if (m.type !== 'text') return res.status(400).json({ error: 'Только текст' });
  m.text = String(req.body.text || '').slice(0, 4000);
  m.edited = 1;
  db.mentions = db.mentions.filter(x => x.message_id !== m.id);
  for (const uidM of parseMentions(m.text, m.chat_id)) {
    if (uidM === req.user.id) continue;
    db.mentions.push({ message_id: m.id, user_id: uidM, chat_id: m.chat_id, created_at: Date.now() });
  }
  saveDB();
  const updated = fullMsg(m);
  broadcastToChat(m.chat_id, { type: 'message_edited', message: updated });
  res.json({ message: updated });
});

app.delete('/api/messages/:id', auth, (req, res) => {
  const m = db.messages.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: 'Не найдено' });
  const canDelete = m.sender_id === req.user.id || isAdmin(m.chat_id, req.user.id);
  if (!canDelete) return res.status(403).json({ error: 'Нет прав' });
  m.deleted = 1; m.text = '';
  db.pins = db.pins.filter(p => p.message_id !== m.id);
  db.mentions = db.mentions.filter(x => x.message_id !== m.id);
  saveDB();
  broadcastToChat(m.chat_id, { type: 'message_deleted', messageId: m.id, chatId: m.chat_id });
  res.json({ ok: true });
});

// ---------- reactions / pins / mentions ----------
app.post('/api/messages/:id/reactions', auth, (req, res) => {
  const m = db.messages.find(x => x.id === req.params.id);
  if (!m || m.deleted) return res.status(404).json({ error: 'Не найдено' });
  if (!isMember(m.chat_id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const emoji = String(req.body.emoji || '').slice(0, 8);
  if (!emoji) return res.status(400).json({ error: 'Пустая реакция' });
  
  const idx = db.reactions.findIndex(r => r.message_id === m.id && r.user_id === req.user.id && r.emoji === emoji);
  if (idx >= 0) {
    db.reactions.splice(idx, 1);
  } else {
    db.reactions = db.reactions.filter(r => !(r.message_id === m.id && r.user_id === req.user.id));
    db.reactions.push({ message_id: m.id, user_id: req.user.id, emoji, created_at: Date.now() });
  }
  saveDB();
  const updated = fullMsg(m);
  broadcastToChat(m.chat_id, { type: 'message_reaction', message: updated });
  res.json({ message: updated });
});

app.get('/api/chats/:id/pins', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isMember(chat.id, req.user.id)) return res.status(403).json({ error: 'Нет доступа' });
  const msgIds = db.pins.filter(p => p.chat_id === chat.id).map(p => p.message_id);
  const rows = db.messages.filter(m => msgIds.includes(m.id) && !m.deleted).sort((a,b) => b.created_at - a.created_at);
  res.json({ pins: rows.map(fullMsg) });
});

app.post('/api/chats/:id/pins', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  const m = db.messages.find(x => x.id === req.body.messageId && x.chat_id === chat.id);
  if (!m || m.deleted) return res.status(404).json({ error: 'Сообщение не найдено' });
  if (!db.pins.find(p => p.chat_id === chat.id && p.message_id === m.id)) {
    db.pins.push({ chat_id: chat.id, message_id: m.id, pinned_by: req.user.id, pinned_at: Date.now() });
    saveDB();
  }
  broadcastToChat(chat.id, { type: 'pin_update', chatId: chat.id });
  res.json({ ok: true });
});

app.delete('/api/chats/:id/pins/:messageId', auth, (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Не найден' });
  if (!isAdmin(chat.id, req.user.id)) return res.status(403).json({ error: 'Только админ' });
  db.pins = db.pins.filter(p => !(p.chat_id === chat.id && p.message_id === req.params.messageId));
  saveDB();
  broadcastToChat(chat.id, { type: 'pin_update', chatId: chat.id });
  res.json({ ok: true });
});

app.get('/api/mentions', auth, (req, res) => {
  const myMentions = db.mentions.filter(mn => mn.user_id === req.user.id).sort((a,b) => b.created_at - a.created_at).slice(0, 50);
  const results = myMentions.map(mn => {
    const m = db.messages.find(x => x.id === mn.message_id && !x.deleted);
    if (!m) return null;
    return { chatId: mn.chat_id, chatTitle: chatDisplayTitle(mn.chat_id, req.user.id), messageId: mn.message_id, text: m.text, type: m.type, senderId: m.sender_id, createdAt: m.created_at };
  }).filter(Boolean);
  res.json({ mentions: results });
});

// ---------- WebSocket ----------
const sockets = new Map();
function sendToUser(userId, obj) {
  const set = sockets.get(userId); if (!set) return;
  const data = JSON.stringify(obj);
  for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
}
function broadcastToChat(chatId, obj) {
  const members = db.chat_members.filter(m => m.chat_id === chatId).map(m => m.user_id);
  const data = JSON.stringify(obj);
  for (const user_id of members) {
    const set = sockets.get(user_id); if (!set) continue;
    for (const ws of set) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}
function broadcastChatUpdate(chatId) { broadcastToChat(chatId, { type: 'chat_update', chatId }); }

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
      const rm = db.messages.find(x => x.id === data.replyTo && x.chat_id === chat.id);
      if (rm) replyTo = rm.id;
    }

    const id = uid();
    const now = Date.now();
    const msg = { id, chat_id: chat.id, sender_id: user.id, text, type: msgType, file_url: file ? file.url : null, file_name: file ? file.name : null, reply_to: replyTo, created_at: now };
    db.messages.push(msg);

    const mentionIds = parseMentions(text, chat.id).filter(x => x !== user.id);
    for (const mid of mentionIds) {
      db.mentions.push({ message_id: id, user_id: mid, chat_id: chat.id, created_at: now });
    }
    saveDB();

    const members = db.chat_members.filter(m => m.chat_id === chat.id).map(m => m.user_id);
    for (const uid of members) {
      if (uid === user.id) continue;
      const myRow = db.chat_members.find(m => m.chat_id === chat.id && m.user_id === uid);
      const unread = db.messages.filter(m => m.chat_id === chat.id && !m.deleted && m.sender_id !== uid && m.created_at > (myRow?.last_read_at || 0)).length;
      sendToUser(uid, { type: 'unread_update', chatId: chat.id, unread });
    }

    const full = fullMsg(msg);
    broadcastToChat(chat.id, { type: 'new_message', message: full });

    for (const mid of mentionIds) sendToUser(mid, { type: 'mention_notify', chatId: chat.id, message: full });
    if (replyTo) {
      const orig = db.messages.find(x => x.id === replyTo);
      if (orig && orig.sender_id !== user.id) sendToUser(orig.sender_id, { type: 'reply_notify', chatId: chat.id, message: full });
    }
  }

  if (data.type === 'typing') {
    if (!isMember(data.chatId, user.id)) return;
    const members = db.chat_members.filter(m => m.chat_id === data.chatId).map(m => m.user_id);
    for (const uid of members) {
      if (uid === user.id) continue;
      sendToUser(uid, { type: 'typing', chatId: data.chatId, userId: user.id, username: user.username });
    }
  }
}

// ---------- start ----------
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Сервер: http://localhost:${PORT}`));
