'use strict';

const state = {
  token: localStorage.getItem('token'),
  user: null,
  chats: [],
  currentChatId: null,
  currentChat: null,
  messages: [],
  ws: null,
  typingTimer: null,
  typingUsers: {},
  replyTo: null,
  pins: [],
  recorder: null,
  voiceChunks: [],
  voiceStart: 0,
  voiceTimer: null,
  chatSearchTimer: null
};

const $ = id => document.getElementById(id);
const REACTION_SET = ['+1', 'heart', 'fire', 'like', 'ok', 'wow'];
const REACTION_ICONS = { '+1': '\u{1F44D}', heart: '\u2764', fire: '\u{1F525}', like: '\u{1F44C}', ok: '\u{1F44C}', wow: '\u{1F62E}' };

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
  const res = await fetch('/api' + path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Ошибка');
  return data;
}
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escWithMentions(text) {
  return esc(text).replace(/@([a-zA-Z0-9_]{3,20})/g, '<span class="mention">@$1</span>');
}
function initials(n) { return (n || '?').trim().slice(0, 2).toUpperCase(); }
function avatarEl(u, size = 'small') {
  const d = document.createElement('div');
  d.className = 'avatar ' + size;
  if (u.avatar) d.style.backgroundImage = `url(${u.avatar})`;
  else d.textContent = initials(u.name || u.username);
  return d;
}
function fmtTime(ts) {
  const d = new Date(ts);
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
}
function fmtDate(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}
function fmtDuration(sec) {
  return Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
}
function toast(m) {
  const t = $('toast'); t.textContent = m; t.classList.remove('hidden');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.add('hidden'), 3000);
}

// ---------- auth ----------
$('tabLogin').onclick = () => {
  $('tabLogin').classList.add('active'); $('tabRegister').classList.remove('active');
  $('loginForm').classList.remove('hidden'); $('registerForm').classList.add('hidden');
};
$('tabRegister').onclick = () => {
  $('tabRegister').classList.add('active'); $('tabLogin').classList.remove('active');
  $('registerForm').classList.remove('hidden'); $('loginForm').classList.add('hidden');
};
$('loginBtn').onclick = async () => {
  $('loginError').textContent = '';
  try {
    const d = await api('/login', { method: 'POST', body: JSON.stringify({ username: $('loginUsername').value.trim(), password: $('loginPassword').value }) });
    state.token = d.token; localStorage.setItem('token', d.token); state.user = d.user;
    await enterApp();
  } catch (e) { $('loginError').textContent = e.message; }
};
$('registerBtn').onclick = async () => {
  $('regError').textContent = '';
  try {
    const d = await api('/register', { method: 'POST', body: JSON.stringify({ username: $('regUsername').value.trim(), name: $('regName').value.trim(), password: $('regPassword').value }) });
    state.token = d.token; localStorage.setItem('token', d.token); state.user = d.user;
    await enterApp();
  } catch (e) { $('regError').textContent = e.message; }
};

async function enterApp() {
  $('authScreen').classList.add('hidden');
  $('app').classList.remove('hidden');
  renderMyProfile();
  connectWS();
  await loadChats();
  if (state.currentChatId) openChat(state.currentChatId);
}
function renderMyProfile() {
  const av = $('myAvatar'); av.textContent = ''; av.style.backgroundImage = '';
  if (state.user.avatar) av.style.backgroundImage = `url(${state.user.avatar})`;
  else av.textContent = initials(state.user.name);
  $('myName').textContent = state.user.name || state.user.username;
  $('myUsername').textContent = '@' + state.user.username;
}

// ---------- WS ----------
function connectWS() {
  if (state.ws) state.ws.close();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  state.ws = new WebSocket(`${proto}://${location.host}?token=${state.token}`);
  state.ws.onmessage = e => { let d; try { d = JSON.parse(e.data); } catch { return; } handleWS(d); };
  state.ws.onclose = () => { setTimeout(() => { if (state.token) connectWS(); }, 2000); };
}
function handleWS(d) {
  if (d.type === 'connected') return;
  if (d.type === 'new_message') {
    if (d.message.chatId === state.currentChatId) {
      state.messages.push(d.message); appendMessage(d.message); scrollBottom();
      if (d.message.senderId !== state.user.id) markRead(d.message.chatId);
    }
    loadChats();
  }
  if (d.type === 'reply_notify') {
    toast('Вам ответили');
    loadChats();
  }
  if (d.type === 'mention_notify') {
    toast('Вас упомянули');
    loadChats();
  }
  if (d.type === 'unread_update') {
    const c = state.chats.find(x => x.id === d.chatId);
    if (c) { c.unread = d.unread; renderChatList(); }
  }
  if (d.type === 'message_edited') {
    if (d.message.chatId === state.currentChatId) {
      const i = state.messages.findIndex(m => m.id === d.message.id);
      if (i >= 0) state.messages[i] = d.message;
      updateMessageInDOM(d.message);
    }
    loadChats();
  }
  if (d.type === 'message_deleted') {
    if (d.chatId === state.currentChatId) {
      state.messages = state.messages.filter(m => m.id !== d.messageId);
      const el = document.querySelector(`[data-msg-id="${d.messageId}"]`);
      if (el) el.remove();
      state.pins = state.pins.filter(p => p.id !== d.messageId);
      renderPinsBar();
    }
    loadChats();
  }
  if (d.type === 'message_reaction') {
    if (d.message.chatId === state.currentChatId) {
      const i = state.messages.findIndex(m => m.id === d.message.id);
      if (i >= 0) state.messages[i] = d.message;
      updateMessageInDOM(d.message);
    }
  }
  if (d.type === 'pin_update') {
    if (d.chatId === state.currentChatId) loadPins();
  }
  if (d.type === 'chat_update') { loadChats(); if (d.chatId === state.currentChatId) openChat(d.chatId, true); }
  if (d.type === 'chat_deleted') { if (d.chatId === state.currentChatId) closeChat(); loadChats(); }
  if (d.type === 'typing') {
    if (d.chatId === state.currentChatId) { state.typingUsers[d.userId] = { name: d.username, t: Date.now() }; showTyping(); }
  }
  if (d.type === 'error') toast(d.error);
}
function showTyping() {
  const now = Date.now();
  const a = Object.values(state.typingUsers).filter(u => now - u.t < 3000);
  if (!a.length) { $('typingIndicator').classList.add('hidden'); return; }
  $('typingIndicator').textContent = a.map(u => u.name).join(', ') + ' печатает...';
  $('typingIndicator').classList.remove('hidden');
  clearTimeout(showTyping._t); showTyping._t = setTimeout(showTyping, 1000);
}

// ---------- chats ----------
async function loadChats() {
  try { const d = await api('/chats'); state.chats = d.chats; renderChatList(); } catch {}
}
function renderChatList() {
  const list = $('chatList'); list.innerHTML = '';
  if (!state.chats.length) {
    list.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text-sub);font-size:13px;">Нет чатов</div>';
    return;
  }
  for (const chat of state.chats) {
    const el = document.createElement('div');
    el.className = 'chat-item' + (chat.id === state.currentChatId ? ' active' : '');
    el.onclick = () => openChat(chat.id);
    el.appendChild(avatarEl(chat.type === 'dm' ? chat.members.find(m => m.id !== state.user.id) || {} : chat));
    const meta = document.createElement('div'); meta.className = 'chat-meta';
    const last = chat.lastMessage;
    const preview = last ? (last.type !== 'text' ? '[' + last.type + ']' : (last.senderId === state.user.id ? 'Вы: ' : '') + esc(last.text).slice(0, 40)) : '';
    const unreadHtml = chat.unread > 0 ? `<span class="unread-badge">${chat.unread > 99 ? '99+' : chat.unread}</span>` : '';
    meta.innerHTML = `
      <div class="chat-title-row">
        <span>${esc(chatTitle(chat))}${chat.type === 'channel' ? ' <span class="chat-badge">канал</span>' : chat.type === 'group' ? ' <span class="chat-badge">группа</span>' : ''}</span>
        <span class="chat-time">${last ? fmtDate(last.createdAt) : ''}</span>
      </div>
      <div class="chat-title-row">
        <div class="last-msg" style="flex:1;">${preview || '&nbsp;'}</div>
        ${unreadHtml}
      </div>`;
    el.appendChild(meta);
    list.appendChild(el);
  }
}
function chatTitle(chat) {
  if (chat.type === 'dm') {
    const o = chat.members.find(m => m.id !== state.user.id);
    return o ? (o.name || o.username) : 'Личный чат';
  }
  return chat.name || 'Без названия';
}

async function openChat(chatId, silent = false) {
  try {
    const d = await api('/chats/' + chatId);
    state.currentChatId = chatId; state.currentChat = d.chat;
    if (!silent) {
      $('emptyChat').classList.add('hidden');
      $('chatView').classList.remove('hidden');
      const m = await api('/chats/' + chatId + '/messages');
      state.messages = m.messages;
      markRead(chatId);
    }
    renderChatHeader(); renderMessages(); loadPins();
    if (window.innerWidth <= 768) $('app').classList.add('chat-open');
    renderChatList(); scrollBottom(); $('messageInput').focus();
  } catch (e) { toast(e.message); }
}

async function markRead(chatId) {
  try { await api('/chats/' + chatId + '/read', { method: 'POST' }); } catch {}
}

function closeChat() {
  state.currentChatId = null; state.currentChat = null; state.messages = []; state.pins = [];
  $('chatView').classList.add('hidden'); $('emptyChat').classList.remove('hidden');
  $('app').classList.remove('chat-open'); renderChatList();
  $('chatSearchBar').classList.add('hidden');
  $('chatSearchResults').classList.add('hidden');
}
function renderChatHeader() {
  const c = state.currentChat;
  const av = $('chatAvatar'); av.textContent = ''; av.style.backgroundImage = '';
  if (c.type === 'dm') {
    const o = c.members.find(m => m.id !== state.user.id) || {};
    if (o.avatar) av.style.backgroundImage = `url(${o.avatar})`; else av.textContent = initials(o.name || o.username);
  } else {
    if (c.avatar) av.style.backgroundImage = `url(${c.avatar})`; else av.textContent = initials(c.name);
  }
  $('chatName').textContent = chatTitle(c);
  let sub = '';
  if (c.type === 'dm') { const o = c.members.find(m => m.id !== state.user.id); sub = o ? '@' + o.username : ''; }
  else if (c.type === 'group') sub = c.members.length + ' участников';
  else sub = 'Канал · ' + c.members.length + ' подписчиков';
  $('chatSubtitle').textContent = sub;
}

// ---------- messages ----------
function renderMessages() {
  const box = $('messages'); box.innerHTML = '';
  for (const m of state.messages) appendMessage(m);
}
function appendMessage(m) {
  const box = $('messages');
  const own = m.senderId === state.user.id;
  const chat = state.currentChat;
  const sender = chat?.members.find(x => x.id === m.senderId);

  const row = document.createElement('div');
  row.className = 'msg-row' + (own ? ' own' : '');
  row.dataset.msgId = m.id;

  if (!own) {
    const av = avatarEl(sender || { name: '?' }, '');
    av.style.width = '32px'; av.style.height = '32px'; av.style.fontSize = '13px';
    row.appendChild(av);
  }

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  if (!own && chat && chat.type !== 'dm') {
    const s = document.createElement('div'); s.className = 'msg-sender';
    s.textContent = sender ? (sender.name || sender.username) : '—';
    bubble.appendChild(s);
  }

  if (m.replyTo) {
    const r = document.createElement('div'); r.className = 'reply-quote';
    r.innerHTML = `<span class="reply-text">${esc(m.replyTo.text || '[...]')}</span>`;
    bubble.appendChild(r);
  }

  if (m.type === 'text') {
    const t = document.createElement('div'); t.className = 'msg-text';
    t.innerHTML = escWithMentions(m.text) + (m.edited ? ' <span class="msg-edited">(изм.)</span>' : '');
    bubble.appendChild(t);
  } else if (m.type === 'image' && m.file) {
    const img = document.createElement('img'); img.src = m.file.url; img.className = 'msg-image';
    bubble.appendChild(img);
  } else if (m.type === 'file' && m.file) {
    const a = document.createElement('a'); a.className = 'msg-file';
    a.href = m.file.url; a.download = m.file.name; a.target = '_blank';
    a.textContent = 'Файл: ' + m.file.name;
    bubble.appendChild(a);
  } else if (m.type === 'voice' && m.file) {
    const v = document.createElement('div'); v.className = 'msg-voice';
    const audio = document.createElement('audio'); audio.controls = true; audio.src = m.file.url;
    v.appendChild(audio);
    bubble.appendChild(v);
  }

  const rBox = document.createElement('div'); rBox.className = 'reactions';
  bubble.appendChild(rBox);

  const meta = document.createElement('div'); meta.className = 'msg-meta';
  meta.textContent = fmtTime(m.createdAt);
  bubble.appendChild(meta);

  const actions = document.createElement('div'); actions.className = 'msg-actions';

  const replyBtn = document.createElement('button');
  replyBtn.className = 'msg-action-btn'; replyBtn.textContent = 'Ответ';
  replyBtn.onclick = () => setReply(m);
  actions.appendChild(replyBtn);

  const reactBtn = document.createElement('button');
  reactBtn.className = 'msg-action-btn'; reactBtn.textContent = 'Реакция';
  reactBtn.onclick = () => openReactionPicker(m);
  actions.appendChild(reactBtn);

  if (own && m.type === 'text') {
    const edit = document.createElement('button');
    edit.className = 'msg-action-btn'; edit.textContent = 'Изм.';
    edit.onclick = () => editMessage(m);
    actions.appendChild(edit);
  }
  if (own || chat?.isAdmin) {
    const del = document.createElement('button');
    del.className = 'msg-action-btn danger'; del.textContent = 'Удал.';
    del.onclick = () => deleteMessage(m);
    actions.appendChild(del);
    const pin = document.createElement('button');
    pin.className = 'msg-action-btn'; pin.textContent = 'Закреп';
    pin.onclick = () => pinMessage(m);
    actions.appendChild(pin);
  }

  if (actions.children.length) row.appendChild(actions);
  row.appendChild(bubble);
  box.appendChild(row);
  renderReactions(row, m);
}
function renderReactions(row, m) {
  const box = row.querySelector('.reactions'); if (!box) return;
  box.innerHTML = '';
  const map = m.reactions || {};
  let any = false;
  for (const [emoji, users] of Object.entries(map)) {
    if (!users.length) continue;
    any = true;
    const chip = document.createElement('button');
    chip.className = 'reaction-chip' + (users.includes(state.user.id) ? ' mine' : '');
    chip.innerHTML = `${REACTION_ICONS[emoji] || emoji} <span>${users.length}</span>`;
    chip.title = users.join(', ');
    chip.onclick = () => toggleReaction(m, emoji);
    box.appendChild(chip);
  }
  if (!any) box.remove();
}
function updateMessageInDOM(m) {
  const row = document.querySelector(`[data-msg-id="${m.id}"]`);
  if (!row) return;
  const bubble = row.querySelector('.msg-bubble');
  const textEl = bubble.querySelector('.msg-text');
  if (textEl) textEl.innerHTML = escWithMentions(m.text) + (m.edited ? ' <span class="msg-edited">(изм.)</span>' : '');
  let rBox = bubble.querySelector('.reactions');
  if (!rBox) { rBox = document.createElement('div'); rBox.className = 'reactions'; bubble.insertBefore(rBox, bubble.querySelector('.msg-meta')); }
  renderReactions(row, m);
}
function scrollBottom() { const b = $('messages'); b.scrollTop = b.scrollHeight; }

function setReply(m) {
  state.replyTo = m;
  const bar = $('replyBar');
  bar.classList.remove('hidden');
  bar.querySelector('.reply-preview').innerHTML = `<b>${esc((m.text || '[' + m.type + ']').slice(0, 80))}</b>`;
  $('messageInput').focus();
}
function clearReply() {
  state.replyTo = null;
  $('replyBar').classList.add('hidden');
}
$('replyCancel').onclick = clearReply;

async function sendMessage() {
  const input = $('messageInput');
  const text = input.value.trim();
  if (!text || !state.currentChatId) return;
  input.value = '';
  state.ws.send(JSON.stringify({
    type: 'send_message',
    chatId: state.currentChatId,
    text,
    msgType: 'text',
    replyTo: state.replyTo ? state.replyTo.id : null
  }));
  clearReply();
}
$('sendBtn').onclick = sendMessage;
$('messageInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  if (e.key === 'Escape') clearReply();
});
$('messageInput').addEventListener('input', () => {
  if (!state.currentChatId) return;
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => {
    if (state.ws?.readyState === 1) state.ws.send(JSON.stringify({ type: 'typing', chatId: state.currentChatId }));
  }, 200);
});

async function editMessage(m) {
  const t = prompt('Изменить:', m.text);
  if (t === null || t.trim() === m.text) return;
  try { await api('/messages/' + m.id, { method: 'PUT', body: JSON.stringify({ text: t.trim() }) }); }
  catch (e) { toast(e.message); }
}
async function deleteMessage(m) {
  if (!confirm('Удалить сообщение?')) return;
  try { await api('/messages/' + m.id, { method: 'DELETE' }); } catch (e) { toast(e.message); }
}
async function toggleReaction(m, emoji) {
  try { await api('/messages/' + m.id + '/reactions', { method: 'POST', body: JSON.stringify({ emoji }) }); }
  catch (e) { toast(e.message); }
}
function openReactionPicker(m) {
  openModal(`
    <h3>Реакция</h3>
    <div class="reaction-picker">
      ${REACTION_SET.map(e => `<button class="reaction-pick" data-e="${e}">${REACTION_ICONS[e]}<span>${e}</span></button>`).join('')}
    </div>
    <div class="modal-actions">
      <button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Отмена</button>
    </div>
  `);
  $('modalContent').querySelectorAll('.reaction-pick').forEach(b => {
    b.onclick = async () => { closeModal(); await toggleReaction(m, b.dataset.e); };
  });
}

// ---------- pins ----------
async function loadPins() {
  if (!state.currentChatId) return;
  try { const d = await api('/chats/' + state.currentChatId + '/pins'); state.pins = d.pins; renderPinsBar(); }
  catch {}
}
function renderPinsBar() {
  const bar = $('pinsBar');
  if (!state.pins.length) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  const last = state.pins[0];
  bar.innerHTML = `<span class="pin-icon">&#128204;</span><span class="pin-text">${esc((last.text || '[' + last.type + ']').slice(0, 80))}</span><button class="pin-more" id="pinMore">${state.pins.length > 1 ? '+' + (state.pins.length - 1) : ''}</button>`;
  bar.querySelector('#pinMore').onclick = () => openPinsList();
}
function openPinsList() {
  const html = state.pins.map(p => {
    const sender = state.currentChat?.members.find(u => u.id === p.senderId);
    return `<div class="pin-item" data-id="${p.id}">
      <div class="pin-item-head"><b>${esc(sender?.name || sender?.username || '—')}</b> · ${fmtDate(p.createdAt)}</div>
      <div class="pin-item-text">${esc(p.text || '[' + p.type + ']')}</div>
      ${state.currentChat?.isAdmin ? `<button class="btn btn-danger" style="margin-top:6px;padding:6px 10px;font-size:12px;flex:0 0 auto;" data-unpin="${p.id}">Открепить</button>` : ''}
    </div>`;
  }).join('');
  openModal(`<h3>Закреплённые</h3>${html || '<p>Нет закреплённых</p>'}<div class="modal-actions"><button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Закрыть</button></div>`);
  $('modalContent').querySelectorAll('[data-unpin]').forEach(b => {
    b.onclick = async () => {
      try { await api(`/chats/${state.currentChatId}/pins/${b.dataset.unpin}`, { method: 'DELETE' }); closeModal(); }
      catch (e) { toast(e.message); }
    };
  });
}
async function pinMessage(m) {
  try { await api(`/chats/${state.currentChatId}/pins`, { method: 'POST', body: JSON.stringify({ messageId: m.id }) }); toast('Закреплено'); }
  catch (e) { toast(e.message); }
}

// ---------- upload ----------
$('attachBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = async () => {
  const f = $('fileInput').files[0];
  if (!f || !state.currentChatId) return;
  const fd = new FormData(); fd.append('file', f);
  try {
    const res = await fetch('/api/upload', { method: 'POST', headers: { 'Authorization': 'Bearer ' + state.token }, body: fd });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    const isImg = /^image\//.test(f.type);
    state.ws.send(JSON.stringify({
      type: 'send_message', chatId: state.currentChatId, text: '',
      msgType: isImg ? 'image' : 'file', file: d,
      replyTo: state.replyTo ? state.replyTo.id : null
    }));
    clearReply();
  } catch (e) { toast(e.message); }
  $('fileInput').value = '';
};

// ---------- voice ----------
$('voiceBtn').onclick = async () => {
  if (state.recorder && state.recorder.state === 'recording') {
    stopRecording();
    return;
  }
  startRecording();
};
async function startRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(stream);
    state.recorder = rec;
    state.voiceChunks = [];
    rec.ondataavailable = e => { if (e.data.size > 0) state.voiceChunks.push(e.data); };
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(state.voiceChunks, { type: 'audio/webm' });
      const duration = (Date.now() - state.voiceStart) / 1000;
      if (duration < 1) { toast('Слишком коротко'); return; }
      await sendVoiceBlob(blob);
    };
    rec.start();
    state.voiceStart = Date.now();
    $('voicePreview').classList.remove('hidden');
    $('voiceTimer').textContent = '0:00';
    state.voiceTimer = setInterval(() => {
      const sec = (Date.now() - state.voiceStart) / 1000;
      $('voiceTimer').textContent = fmtDuration(sec);
    }, 250);
  } catch (e) { toast('Нет доступа к микрофону'); }
}
function stopRecording() {
  if (state.recorder && state.recorder.state === 'recording') {
    state.recorder.stop();
  }
  clearInterval(state.voiceTimer);
  $('voicePreview').classList.add('hidden');
}
$('voiceCancel').onclick = () => {
  if (state.recorder && state.recorder.state === 'recording') {
    state.recorder.onstop = null;
    state.recorder.stop();
    try { state.recorder.stream.getTracks().forEach(t => t.stop()); } catch {}
  }
  clearInterval(state.voiceTimer);
  $('voicePreview').classList.add('hidden');
};
$('voiceSend').onclick = () => stopRecording();
async function sendVoiceBlob(blob) {
  const fd = new FormData();
  fd.append('file', blob, 'voice-' + Date.now() + '.webm');
  try {
    const res = await fetch('/api/upload', { method: 'POST', headers: { 'Authorization': 'Bearer ' + state.token }, body: fd });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    state.ws.send(JSON.stringify({
      type: 'send_message', chatId: state.currentChatId, text: '',
      msgType: 'voice', file: d,
      replyTo: state.replyTo ? state.replyTo.id : null
    }));
    clearReply();
  } catch (e) { toast(e.message); }
}

// ---------- global search ----------
$('globalSearchBtn').onclick = () => {
  openModal(`
    <h3>Поиск по сообщениям</h3>
    <div class="modal-form">
      <input id="gSearchInput" placeholder="Введите текст...">
    </div>
    <div id="gSearchResults" style="max-height:340px;overflow-y:auto;"></div>
    <div class="modal-actions"><button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Закрыть</button></div>
  `);
  let t;
  $('gSearchInput').oninput = e => {
    clearTimeout(t);
    const q = e.target.value.trim();
    if (!q) { $('gSearchResults').innerHTML = ''; return; }
    t = setTimeout(async () => {
      try {
        const d = await api('/messages/search?q=' + encodeURIComponent(q));
        const box = $('gSearchResults'); box.innerHTML = '';
        if (!d.results.length) { box.innerHTML = '<div style="padding:10px;color:var(--text-sub);font-size:13px;">Не найдено</div>'; return; }
        for (const r of d.results) {
          const row = document.createElement('div'); row.className = 'chat-search-result';
          row.innerHTML = `<div class="meta">${esc(r.chatTitle)} · ${fmtDate(r.createdAt)}</div><div>${escWithMentions(r.text.slice(0, 200))}</div>`;
          row.onclick = () => { closeModal(); openChat(r.chatId).then(() => {
            const el = document.querySelector(`[data-msg-id="${r.id}"]`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }); };
          box.appendChild(row);
        }
      } catch (e) { toast(e.message); }
    }, 300);
  };
};

// ---------- search in chat ----------
$('chatSearchBtn').onclick = () => {
  $('chatSearchBar').classList.toggle('hidden');
  if (!$('chatSearchBar').classList.contains('hidden')) $('chatSearchInput').focus();
};
$('chatSearchClose').onclick = () => {
  $('chatSearchBar').classList.add('hidden');
  $('chatSearchResults').classList.add('hidden');
  $('chatSearchInput').value = '';
};
$('chatSearchInput').oninput = e => {
  clearTimeout(state.chatSearchTimer);
  const q = e.target.value.trim();
  if (!q) { $('chatSearchResults').classList.add('hidden'); $('chatSearchResults').innerHTML = ''; return; }
  state.chatSearchTimer = setTimeout(async () => {
    try {
      const d = await api('/messages/search?q=' + encodeURIComponent(q) + '&chatId=' + encodeURIComponent(state.currentChatId));
      const box = $('chatSearchResults'); box.innerHTML = '';
      if (!d.results.length) { box.innerHTML = '<div style="padding:10px 16px;color:var(--text-sub);font-size:13px;">Не найдено</div>'; }
      for (const r of d.results) {
        const row = document.createElement('div'); row.className = 'chat-search-result';
        row.innerHTML = `<div class="meta">${fmtDate(r.createdAt)}</div><div>${escWithMentions(r.text.slice(0, 200))}</div>`;
        row.onclick = () => {
          const el = document.querySelector(`[data-msg-id="${r.id}"]`);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          $('chatSearchResults').classList.add('hidden');
        };
        box.appendChild(row);
      }
      box.classList.remove('hidden');
    } catch (e) { toast(e.message); }
  }, 300);
};

// ---------- mentions ----------
$('mentionsBtn').onclick = async () => {
  try {
    const d = await api('/mentions');
    const html = d.mentions.length ? d.mentions.map(m => `
      <div class="mention-item" data-chat="${m.chatId}" data-msg="${m.messageId}">
        <div class="chat">${esc(m.chatTitle)}</div>
        <div class="text">${escWithMentions((m.text || '[' + m.type + ']').slice(0, 160))}</div>
        <div class="time">${fmtDate(m.createdAt)}</div>
      </div>`).join('') : '<p style="color:var(--text-sub);font-size:13px;">Пока нет упоминаний</p>';
    openModal(`<h3>Упоминания</h3>${html}<div class="modal-actions"><button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Закрыть</button></div>`);
    $('modalContent').querySelectorAll('.mention-item').forEach(el => {
      el.onclick = () => { closeModal(); openChat(el.dataset.chat).then(() => {
        const n = document.querySelector(`[data-msg-id="${el.dataset.msg}"]`);
        if (n) n.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }); };
    });
  } catch (e) { toast(e.message); }
};

// ---------- search users ----------
let searchTimer = null;
$('searchInput').addEventListener('input', e => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);
  if (!q) { $('searchResults').classList.add('hidden'); return; }
  searchTimer = setTimeout(async () => {
    try {
      const d = await api('/search?q=' + encodeURIComponent(q));
      const box = $('searchResults'); box.innerHTML = '';
      if (!d.users.length) box.innerHTML = '<div style="padding:12px 16px;color:var(--text-sub);font-size:13px;">Не найдено</div>';
      for (const u of d.users) {
        const el = document.createElement('div'); el.className = 'search-result-item';
        el.appendChild(avatarEl(u));
        const info = document.createElement('div'); info.className = 'info';
        info.innerHTML = `<div class="name">${esc(u.name || u.username)}</div><div class="username">@${esc(u.username)}</div>`;
        el.appendChild(info);
        el.onclick = () => { $('searchResults').classList.add('hidden'); $('searchInput').value = ''; showUserProfile(u.username); };
        box.appendChild(el);
      }
      box.classList.remove('hidden');
    } catch {}
  }, 300);
});

// ---------- modal ----------
function openModal(html) { $('modalContent').innerHTML = html; $('modalOverlay').classList.remove('hidden'); }
function closeModal() { $('modalOverlay').classList.add('hidden'); $('modalContent').innerHTML = ''; }
$('modalOverlay').onclick = e => { if (e.target === $('modalOverlay')) closeModal(); };

async function showUserProfile(username) {
  try {
    const d = await api('/user/' + username);
    const u = d.user;
    const isMe = u.id === state.user.id;
    openModal(`
      <div class="modal-profile">
        <div class="avatar large" style="${u.avatar ? `background-image:url(${u.avatar})` : ''}">${u.avatar ? '' : initials(u.name || u.username)}</div>
        <h3>${esc(u.name || u.username)}</h3>
        <div class="profile-username">@${esc(u.username)}</div>
        ${u.bio ? `<div class="profile-bio">${esc(u.bio)}</div>` : ''}
        <div class="modal-actions">
          ${!isMe
            ? `<button class="btn btn-primary" id="openDmBtn">Написать</button>`
            : `<button class="btn btn-secondary" id="editProfileBtn">Редактировать</button>`}
          <button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Закрыть</button>
        </div>
      </div>`);
    if (isMe) $('editProfileBtn').onclick = () => openEditProfile();
    else $('openDmBtn').onclick = async () => {
      closeModal();
      try { const r = await api('/dm/' + u.id, { method: 'POST' }); await loadChats(); openChat(r.chat.id); }
      catch (e) { toast(e.message); }
    };
  } catch (e) { toast(e.message); }
}
$('myProfileBtn').onclick = () => showUserProfile(state.user.username);
$('settingsBtn').onclick = () => {
  openModal(`
    <h3>Настройки</h3>
    <div class="menu-list">
      <button class="menu-item" id="mEditProfile">Редактировать профиль</button>
      <button class="menu-item" id="mMyProfile">Мой профиль</button>
      <button class="menu-item danger" id="mLogout">Выйти</button>
    </div>`);
  $('mEditProfile').onclick = () => openEditProfile();
  $('mMyProfile').onclick = () => { closeModal(); showUserProfile(state.user.username); };
  $('mLogout').onclick = () => {
    localStorage.removeItem('token'); state.token = null;
    if (state.ws) state.ws.close(); location.reload();
  };
};
function openEditProfile() {
  openModal(`
    <h3>Редактировать профиль</h3>
    <div class="modal-form">
      <div style="display:flex;align-items:center;gap:12px;">
        <div class="avatar large" id="editAvatar" style="${state.user.avatar ? `background-image:url(${state.user.avatar})` : ''}">${state.user.avatar ? '' : initials(state.user.name)}</div>
        <button class="btn btn-secondary" id="pickAvatar" style="flex:0 0 auto;padding:10px 16px;">Загрузить</button>
        <input type="file" id="avatarInput" accept="image/*" hidden>
      </div>
      <input id="editName" value="${esc(state.user.name)}" maxlength="60">
      <textarea id="editBio" maxlength="200">${esc(state.user.bio || '')}</textarea>
      <div class="modal-actions">
        <button class="btn btn-primary" id="saveProfile">Сохранить</button>
        <button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Отмена</button>
      </div>
    </div>`);
  let newAvatar = state.user.avatar;
  $('pickAvatar').onclick = () => $('avatarInput').click();
  $('avatarInput').onchange = async () => {
    const f = $('avatarInput').files[0]; if (!f) return;
    const fd = new FormData(); fd.append('file', f);
    const res = await fetch('/api/upload', { method: 'POST', headers: { 'Authorization': 'Bearer ' + state.token }, body: fd });
    const d = await res.json();
    if (res.ok) { newAvatar = d.url; const av = $('editAvatar'); av.style.backgroundImage = `url(${d.url})`; av.textContent = ''; }
  };
  $('saveProfile').onclick = async () => {
    try {
      const d = await api('/me', { method: 'PUT', body: JSON.stringify({
        name: $('editName').value.trim() || state.user.username,
        bio: $('editBio').value.trim(),
        avatar: newAvatar
      }) });
      state.user = d.user; renderMyProfile(); closeModal(); toast('Профиль обновлён'); loadChats();
    } catch (e) { toast(e.message); }
  };
}

// ---------- new chat ----------
$('newChatBtn').onclick = () => {
  openModal(`
    <h3>Новый чат</h3>
    <div class="menu-list">
      <button class="menu-item" id="newGroup">Создать группу</button>
      <button class="menu-item" id="newChannel">Создать канал</button>
      <button class="menu-item" id="findUser">Найти пользователя</button>
    </div>`);
  $('newGroup').onclick = () => openCreateChat('group');
  $('newChannel').onclick = () => openCreateChat('channel');
  $('findUser').onclick = () => { closeModal(); $('searchInput').focus(); };
};
function openCreateChat(type) {
  openModal(`
    <h3>${type === 'group' ? 'Новая группа' : 'Новый канал'}</h3>
    <div class="modal-form">
      <input id="newChatName" maxlength="60" placeholder="Название">
      <textarea id="newChatDesc" maxlength="200" placeholder="Описание"></textarea>
      <div class="modal-actions">
        <button class="btn btn-primary" id="createChatBtn">Создать</button>
        <button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Отмена</button>
      </div>
    </div>`);
  $('createChatBtn').onclick = async () => {
    const name = $('newChatName').value.trim();
    if (!name) return toast('Введите название');
    try {
      const d = await api('/chats', { method: 'POST', body: JSON.stringify({ type, name, description: $('newChatDesc').value.trim() }) });
      closeModal(); await loadChats(); openChat(d.chat.id);
    } catch (e) { toast(e.message); }
  };
}

// ---------- chat menu ----------
$('chatMenuBtn').onclick = () => {
  const c = state.currentChat; if (!c) return;
  const items = ['<button class="menu-item" id="cmInfo">Информация о чате</button>'];
  if (c.type !== 'dm' && c.isAdmin) {
    items.push('<button class="menu-item" id="cmEdit">Редактировать чат</button>');
    items.push('<button class="menu-item" id="cmAddMember">Добавить участника</button>');
  }
  if (c.type !== 'dm') items.push('<button class="menu-item danger" id="cmLeave">Покинуть чат</button>');
  if (c.isOwner && c.type !== 'dm') items.push('<button class="menu-item danger" id="cmDelete">Удалить чат</button>');
  openModal(`<h3>${esc(chatTitle(c))}</h3><div class="menu-list">${items.join('')}</div>`);
  if ($('cmInfo')) $('cmInfo').onclick = () => { closeModal(); showChatInfo(); };
  if ($('cmEdit')) $('cmEdit').onclick = () => { closeModal(); openEditChat(); };
  if ($('cmAddMember')) $('cmAddMember').onclick = () => { closeModal(); openAddMember(); };
  if ($('cmLeave')) $('cmLeave').onclick = async () => {
    if (!confirm('Покинуть?')) return;
    try { await api('/chats/' + c.id + '/leave', { method: 'POST' }); closeModal(); closeChat(); loadChats(); }
    catch (e) { toast(e.message); }
  };
  if ($('cmDelete')) $('cmDelete').onclick = async () => {
    if (!confirm('Удалить чат?')) return;
    try { await api('/chats/' + c.id, { method: 'DELETE' }); closeModal(); closeChat(); loadChats(); }
    catch (e) { toast(e.message); }
  };
};
$('chatInfoBtn').onclick = () => { if (state.currentChatId) showChatInfo(); };

function showChatInfo() {
  const c = state.currentChat; if (!c) return;
  if (c.type === 'dm') {
    const o = c.members.find(m => m.id !== state.user.id);
    if (o) return showUserProfile(o.username);
  }
  const rows = c.members.map(m => `
    <div class="member-row">
      <div class="avatar small" style="${m.avatar ? `background-image:url(${m.avatar})` : ''}">${m.avatar ? '' : initials(m.name || m.username)}</div>
      <div class="info"><div class="name">${esc(m.name || m.username)}</div><div class="username">@${esc(m.username)}</div></div>
      ${c.admins.includes(m.id) ? '<span class="admin-badge">админ</span>' : ''}
      ${c.isOwner && m.id !== c.ownerId ? `
        <div class="member-actions">
          <button data-action="toggle-admin" data-uid="${m.id}" data-admin="${c.admins.includes(m.id)}">${c.admins.includes(m.id) ? 'Снять' : 'Админ'}</button>
          <button data-action="kick" data-uid="${m.id}">Кик</button>
        </div>` : ''}
    </div>`).join('');
  openModal(`
    <h3>${esc(c.name)}</h3>
    ${c.description ? `<p style="color:var(--text-sub);font-size:14px;margin-bottom:16px;">${esc(c.description)}</p>` : ''}
    <div style="font-size:13px;color:var(--text-sub);margin-bottom:8px;">Участники (${c.members.length})</div>
    <div>${rows}</div>`);
  $('modalContent').querySelectorAll('[data-action]').forEach(b => {
    b.onclick = async () => {
      try {
        if (b.dataset.action === 'kick') {
          if (!confirm('Кикнуть?')) return;
          await api(`/chats/${c.id}/members/${b.dataset.uid}`, { method: 'DELETE' });
        } else {
          await api(`/chats/${c.id}/admins`, { method: 'POST', body: JSON.stringify({ userId: b.dataset.uid, admin: b.dataset.admin !== 'true' }) });
        }
        const d = await api('/chats/' + c.id);
        state.currentChat = d.chat; renderChatHeader(); closeModal(); showChatInfo(); loadChats();
      } catch (e) { toast(e.message); }
    };
  });
}
function openEditChat() {
  const c = state.currentChat;
  openModal(`
    <h3>Редактировать чат</h3>
    <div class="modal-form">
      <div style="display:flex;align-items:center;gap:12px;">
        <div class="avatar large" id="chatEditAvatar" style="${c.avatar ? `background-image:url(${c.avatar})` : ''}">${c.avatar ? '' : initials(c.name)}</div>
        <button class="btn btn-secondary" id="pickChatAvatar" style="flex:0 0 auto;padding:10px 16px;">Загрузить</button>
        <input type="file" id="chatAvatarInput" accept="image/*" hidden>
      </div>
      <input id="editChatName" value="${esc(c.name || '')}" maxlength="60">
      <textarea id="editChatDesc" maxlength="200">${esc(c.description || '')}</textarea>
      <div class="modal-actions">
        <button class="btn btn-primary" id="saveChatBtn">Сохранить</button>
        <button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Отмена</button>
      </div>
    </div>`);
  let newAvatar = c.avatar;
  $('pickChatAvatar').onclick = () => $('chatAvatarInput').click();
  $('chatAvatarInput').onchange = async () => {
    const f = $('chatAvatarInput').files[0]; if (!f) return;
    const fd = new FormData(); fd.append('file', f);
    const res = await fetch('/api/upload', { method: 'POST', headers: { 'Authorization': 'Bearer ' + state.token }, body: fd });
    const d = await res.json();
    if (res.ok) { newAvatar = d.url; const av = $('chatEditAvatar'); av.style.backgroundImage = `url(${d.url})`; av.textContent = ''; }
  };
  $('saveChatBtn').onclick = async () => {
    try {
      await api('/chats/' + c.id, { method: 'PUT', body: JSON.stringify({
        name: $('editChatName').value.trim(),
        description: $('editChatDesc').value.trim(),
        avatar: newAvatar
      }) });
      closeModal(); await loadChats(); openChat(c.id, false);
    } catch (e) { toast(e.message); }
  };
}
function openAddMember() {
  const c = state.currentChat;
  openModal(`
    <h3>Добавить участника</h3>
    <div class="modal-form">
      <input id="addMemberSearch" placeholder="Юзернейм или имя">
      <div id="addMemberResults" style="max-height:250px;overflow-y:auto;"></div>
      <div class="modal-actions"><button class="btn btn-secondary" onclick="document.getElementById('modalOverlay').click()">Закрыть</button></div>
    </div>`);
  let t;
  $('addMemberSearch').oninput = e => {
    clearTimeout(t);
    const q = e.target.value.trim();
    if (!q) { $('addMemberResults').innerHTML = ''; return; }
    t = setTimeout(async () => {
      const d = await api('/search?q=' + encodeURIComponent(q));
      const box = $('addMemberResults'); box.innerHTML = '';
      const filtered = d.users.filter(u => !c.members.includes(u.id));
      if (!filtered.length) { box.innerHTML = '<div style="padding:10px;color:var(--text-sub);font-size:13px;">Нет</div>'; return; }
      for (const u of filtered) {
        const row = document.createElement('div'); row.className = 'member-row';
        row.innerHTML = `
          <div class="avatar small" style="${u.avatar ? `background-image:url(${u.avatar})` : ''}">${u.avatar ? '' : initials(u.name || u.username)}</div>
          <div class="info"><div class="name">${esc(u.name || u.username)}</div><div class="username">@${esc(u.username)}</div></div>
          <button class="btn btn-primary" style="flex:0 0 auto;padding:6px 12px;font-size:12px;">Добавить</button>`;
        row.querySelector('button').onclick = async () => {
          try { await api(`/chats/${c.id}/members`, { method: 'POST', body: JSON.stringify({ userId: u.id }) }); toast('Добавлен'); row.remove(); }
          catch (e) { toast(e.message); }
        };
        box.appendChild(row);
      }
    }, 250);
  };
}

$('backBtn').onclick = () => closeChat();

(async function init() {
  if (!state.token) return;
  try { const d = await api('/me'); state.user = d.user; await enterApp(); }
  catch { localStorage.removeItem('token'); state.token = null; }
})();