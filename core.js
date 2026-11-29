'use strict';
/*
 * Snapmatch core — all messenger logic in one place.
 * No Node- or browser-specific APIs: the host (server.js, or the in-page demo) supplies
 *   db      plain JSON object (users, chats, messages, sessions, stories)
 *   env     { now, id, token, sha, hashPassword, verifyPassword }
 *   emit    (userId, type, payload) => void      realtime delivery
 *   onChange () => void                          called after every mutation (persist here)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SnapCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  const REACTIONS = ['👍', '❤️', '😂', '🔥', '😮', '😢'];
  const TTLS = [0, 10, 60, 3600, 86400];
  const STORY_LIFE = 24 * 3600e3;
  const STORY_BGS = 8;
  const SESSION_TTL = 30 * 24 * 3600e3;
  const MAX_TEXT = 4000;
  const MAX_IMG = 900000;      // characters of a data URL (~650 KB of image)
  const MAX_AVATAR = 40000;
  const MAX_MEMBERS = 200;
  const MAX_PINS = 5;

  const clean = s => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
  const cleanLine = s => clean(s).replace(/\s+/g, ' ');
  const isImg = (s, max) => typeof s === 'string' && s.length <= max && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(s);
  const dayOf = ts => new Date(ts).toISOString().slice(0, 10);
  const prevDay = d => dayOf(Date.parse(d + 'T00:00:00Z') - 864e5);
  const hueOf = id => (parseInt(String(id).slice(0, 6), 16) || 0) % 360;

  function createApp({ db, env, emit, onChange }) {
    for (const k of ['users', 'chats', 'messages', 'sessions', 'stories']) db[k] = db[k] || {};
    const now = () => env.now();
    const save = () => { if (onChange) onChange(); };
    const emitTo = (uids, type, payload) => { for (const uid of uids) emit(uid, type, payload); };

    /* ───────── rate limiting (in memory) ───────── */
    const buckets = new Map();
    function over(key, max, windowMs) {
      const t = now();
      const arr = (buckets.get(key) || []).filter(x => t - x < windowMs);
      buckets.set(key, arr);
      return arr.length >= max;
    }
    function hit(key) {
      const arr = buckets.get(key) || [];
      arr.push(now());
      buckets.set(key, arr);
    }

    /* ───────── presence ───────── */
    const conns = new Map();
    const isOnline = uid => (conns.get(uid) || 0) > 0;

    /* ───────── views ───────── */
    function pub(u) {
      return { id: u.id, username: u.username, name: u.name, bio: u.bio || '', color: u.color, avatar: u.avatar || null, online: isOnline(u.id), lastSeen: u.lastSeen || null };
    }
    const selfView = u => ({ ...pub(u), pins: u.pins || [] });

    function peersOf(uid) {
      const out = new Set();
      for (const c of Object.values(db.chats)) {
        if (c.type !== 'channel' && c.members.includes(uid)) for (const m of c.members) if (m !== uid) out.add(m);
      }
      return out;
    }
    function contactsOf(uid) { return peersOf(uid); }

    const isMember = (c, uid) => c.members.includes(uid);

    function unreadFor(chat, uid) {
      const list = db.messages[chat.id] || [];
      const readUpTo = chat.reads[uid] || 0;
      let n = 0;
      for (let i = list.length - 1; i >= 0 && list[i].id > readUpTo; i--) {
        if (list[i].from !== uid && !list[i].system) n++;
      }
      return n;
    }

    function lastPreview(list) {
      const m = list[list.length - 1];
      if (!m) return null;
      const p = { id: m.id, from: m.from, text: (m.text || '').slice(0, 120), ts: m.ts };
      if (m.system) p.system = true;
      if (m.photo) p.photo = true;
      if (m.once) p.once = true;
      return p;
    }

    function streakOf(chat) {
      const s = chat.streak;
      if (!s || !s.last) return 0;
      const d = dayOf(now());
      return (s.last === d || s.last === prevDay(d)) ? s.count : 0;
    }
    function touchStreak(chat, uid, ts) {
      if (chat.type !== 'private' || chat.members.length < 2) return false;
      const s = chat.streak || (chat.streak = { count: 0, last: null, days: {} });
      const d = dayOf(ts);
      s.days[uid] = d;
      const other = chat.members.find(m => m !== uid);
      if (s.days[other] !== d || s.last === d) return false;
      s.count = s.last === prevDay(d) ? s.count + 1 : 1;
      s.last = d;
      return true;
    }

    function chatView(chat, uid) {
      const list = db.messages[chat.id] || [];
      const member = isMember(chat, uid);
      const u = db.users[uid];
      const v = {
        id: chat.id, type: chat.type, title: chat.title, handle: chat.handle || null, about: chat.about || '',
        color: chat.color, owner: chat.owner, count: chat.members.length, last: lastPreview(list), lastTs: chat.lastTs,
        unread: member ? unreadFor(chat, uid) : 0, pinned: !!(u && (u.pins || []).includes(chat.id)),
        ttl: chat.ttl || 0, joined: member, canPost: member && (chat.type !== 'channel' || chat.owner === uid),
        createdAt: chat.createdAt,
      };
      if (chat.type === 'channel') {
        v.members = [];
        v.reads = { [uid]: chat.reads[uid] || 0 };
        v.ownerUser = pub(db.users[chat.owner]);
      } else {
        v.members = chat.members.map(id => pub(db.users[id]));
        v.reads = chat.reads;
      }
      if (chat.type === 'private') {
        v.peer = v.members.find(m => m.id !== uid) || v.members[0];
        v.title = v.peer.name;
        v.streak = streakOf(chat);
      }
      return v;
    }
    const emitChat = (chat, only) => { for (const uid of only || chat.members) emit(uid, 'chat', chatView(chat, uid)); };

    function outMsg(chat, m, uid) {
      const o = { id: m.id, from: m.from, text: m.text, ts: m.ts };
      if (m.system) o.system = true;
      if (m.reply) o.reply = m.reply;
      if (m.edited) o.edited = m.edited;
      if (m.expires) o.expires = m.expires;
      if (m.reactions && Object.keys(m.reactions).length) o.reactions = m.reactions;
      if (m.photo) o.photo = true;
      if (m.once) {
        o.once = true;
        o.viewed = !!(m.viewedBy && m.viewedBy[uid]);
        o.opened = !!(m.viewedBy && Object.keys(m.viewedBy).length);
      } else if (m.img) {
        o.img = m.img;
      }
      if (chat.type === 'channel') o.views = m.v ? Object.keys(m.v).length : 0;
      return o;
    }

    /* ───────── chats & messages ───────── */
    function createChat({ type, title = '', members, owner, handle = null, about = '', color }) {
      const id = env.id();
      const chat = { id, type, title, handle, about, color: color == null ? hueOf(id) : color, members, owner, createdAt: now(), lastTs: now(), reads: {}, ttl: 0, seq: 0 };
      db.chats[id] = chat;
      db.messages[id] = [];
      save();
      return chat;
    }

    function addMessage(chat, { from = null, text = '', system = false, img = null, once = false, reply = null }) {
      const list = db.messages[chat.id] || (db.messages[chat.id] = []);
      chat.seq = (chat.seq || (list.length ? list[list.length - 1].id : 0)) + 1;
      const m = { id: chat.seq, from, text, ts: now() };
      if (system) m.system = true;
      if (img) { m.img = img; m.photo = true; if (once) m.once = true; }
      if (reply) m.reply = reply;
      if (!system && chat.ttl > 0) m.expires = m.ts + chat.ttl * 1000;
      list.push(m);
      chat.lastTs = m.ts;
      if (from) chat.reads[from] = m.id;
      save();
      return m;
    }

    function deliver(chat, m) {
      for (const uid of chat.members) emit(uid, 'message', { chatId: chat.id, message: outMsg(chat, m, uid), unread: unreadFor(chat, uid) });
    }
    function systemMessage(chat, text) {
      const m = addMessage(chat, { system: true, text });
      deliver(chat, m);
      return m;
    }
    function emitUpdate(chat, m) {
      for (const uid of chat.members) emit(uid, 'message_update', { chatId: chat.id, message: outMsg(chat, m, uid) });
    }

    function getChat(id, uid, { preview = false } = {}) {
      const c = db.chats[id];
      if (!c) throw new HttpError(404, 'Чат не найден');
      if (isMember(c, uid)) return c;
      if (preview && c.type === 'channel') return c;
      throw new HttpError(404, 'Чат не найден');
    }
    function findMsg(chat, mid) {
      const m = (db.messages[chat.id] || []).find(x => x.id === Number(mid));
      if (!m) throw new HttpError(404, 'Сообщение не найдено');
      return m;
    }
    function removeChat(chat) {
      for (const uid of chat.members) emit(uid, 'chat_removed', { chatId: chat.id });
      delete db.chats[chat.id];
      delete db.messages[chat.id];
      save();
    }

    function sendMessage(chat, user, body) {
      if (!isMember(chat, user.id)) throw new HttpError(403, 'Вы не участник этого чата');
      if (chat.type === 'channel' && chat.owner !== user.id) throw new HttpError(403, 'Публиковать может только владелец канала');
      const text = clean(body.text);
      const img = body.img == null ? null : body.img;
      if (img !== null && !isImg(img, MAX_IMG)) throw new HttpError(400, 'Некорректное или слишком большое изображение');
      if (!text && !img) throw new HttpError(400, 'Пустое сообщение');
      if (text.length > MAX_TEXT) throw new HttpError(400, `Сообщение слишком длинное (максимум ${MAX_TEXT} символов)`);
      const once = !!body.once && !!img;
      if (once && chat.type === 'channel') throw new HttpError(400, 'В канале нельзя отправлять снапы');
      if (over('msg:' + user.id, 20, 10e3)) throw new HttpError(429, 'Слишком часто. Подождите немного');
      let reply = null;
      if (body.replyTo != null && body.replyTo !== '') {
        const r = (db.messages[chat.id] || []).find(x => x.id === Number(body.replyTo) && !x.system);
        if (!r) throw new HttpError(400, 'Сообщение для ответа не найдено');
        reply = { id: r.id, from: r.from, text: r.once ? '' : (r.text || '').slice(0, 100), photo: !!r.photo, once: !!r.once };
      }
      hit('msg:' + user.id);
      const first = chat.type === 'private' && (db.messages[chat.id] || []).length === 0;
      const m = addMessage(chat, { from: user.id, text, img, once, reply });
      const streakChanged = touchStreak(chat, user.id, m.ts);
      if (first) emitChat(chat);
      deliver(chat, m);
      if (streakChanged) emitChat(chat);
      return m;
    }

    /* ───────── sessions ───────── */
    function newSession(userId) {
      const token = env.token();
      db.sessions[env.sha(token)] = { userId, createdAt: now() };
      save();
      return token;
    }
    function userByToken(token) {
      if (!token) return null;
      const hash = env.sha(token);
      const s = db.sessions[hash];
      if (!s || now() - s.createdAt > SESSION_TTL) return null;
      const user = db.users[s.userId];
      return user ? { user, hash } : null;
    }
    function connect(token) {
      const a = userByToken(token);
      if (!a) return null;
      const uid = a.user.id;
      const was = isOnline(uid);
      conns.set(uid, (conns.get(uid) || 0) + 1);
      if (!was) emitTo(peersOf(uid), 'presence', { userId: uid, online: true, lastSeen: a.user.lastSeen || null });
      return { userId: uid };
    }
    function disconnect(uid) {
      const n = (conns.get(uid) || 0) - 1;
      if (n > 0) { conns.set(uid, n); return; }
      conns.delete(uid);
      const u = db.users[uid];
      if (!u) return;
      u.lastSeen = now();
      save();
      emitTo(peersOf(uid), 'presence', { userId: uid, online: false, lastSeen: u.lastSeen });
    }

    /* ───────── official channel (onboarding) ───────── */
    let officialId = null;
    function ensureOfficial() {
      let bot = Object.values(db.users).find(u => u.username === 'snapmatch');
      if (!bot) {
        bot = { id: env.id(), username: 'snapmatch', name: 'Snapmatch', bio: 'Новости и советы от команды', color: 52, avatar: null, pass: null, createdAt: now(), pins: [] };
        db.users[bot.id] = bot;
      }
      let ch = Object.values(db.chats).find(c => c.type === 'channel' && c.handle === 'snapmatch');
      if (!ch) {
        ch = createChat({ type: 'channel', title: 'Snapmatch', handle: 'snapmatch', about: 'Официальный канал: новости, советы и обновления', members: [bot.id], owner: bot.id, color: 52 });
        addMessage(ch, { from: bot.id, text: 'Добро пожаловать в Snapmatch! 💛 Здесь личные чаты, группы, каналы и истории в одном месте.' });
        addMessage(ch, { from: bot.id, text: 'Что умеет Snapmatch: 📸 снапы с одним просмотром, ⏱ исчезающие сообщения, 🔥 серии общения, реакции, ответы и истории на 24 часа.' });
        addMessage(ch, { from: bot.id, text: 'Найдите друзей через «+ → Новый чат», создайте группу или собственный канал. Хорошего общения!' });
      }
      officialId = ch.id;
    }
    function joinOfficial(user) {
      const ch = db.chats[officialId];
      if (ch && !ch.members.includes(user.id)) { ch.members.push(user.id); ch.reads[user.id] = 0; }
    }

    /* ───────── routes ───────── */
    const routes = [];
    const route = (method, pattern, handler, auth = true) =>
      routes.push({ method, auth, handler, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') });

    route('POST', '/api/register', async ctx => {
      if (over('reg:' + ctx.ip, 10, 3600e3)) throw new HttpError(429, 'Слишком много регистраций. Попробуйте позже');
      const username = String(ctx.body.username ?? '').trim();
      const password = String(ctx.body.password ?? '');
      if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) throw new HttpError(400, 'Логин: 3–24 символа, латиница, цифры и _');
      if (password.length < 6 || password.length > 128) throw new HttpError(400, 'Пароль: от 6 до 128 символов');
      const name = cleanLine(ctx.body.name) || username;
      if (name.length > 40) throw new HttpError(400, 'Имя слишком длинное (до 40 символов)');
      const pass = await env.hashPassword(password);
      if (Object.values(db.users).some(u => u.username === username.toLowerCase())) throw new HttpError(409, 'Этот логин уже занят');
      const id = env.id();
      const user = { id, username: username.toLowerCase(), name, bio: '', color: hueOf(id), avatar: null, pass, createdAt: now(), pins: [] };
      db.users[id] = user;
      hit('reg:' + ctx.ip);
      joinOfficial(user);
      const token = newSession(id);
      save();
      return { token, user: selfView(user) };
    }, false);

    let dummyHash = null;
    route('POST', '/api/login', async ctx => {
      const username = String(ctx.body.username ?? '').trim().toLowerCase();
      const password = String(ctx.body.password ?? '');
      const key = 'login:' + ctx.ip + ':' + username;
      if (over(key, 8, 10 * 60e3)) throw new HttpError(429, 'Слишком много попыток входа. Попробуйте через несколько минут');
      const user = Object.values(db.users).find(u => u.username === username);
      let ok = false;
      if (user && user.pass) {
        ok = password.length <= 128 && await env.verifyPassword(password, user.pass);
      } else {
        dummyHash = dummyHash || await env.hashPassword('dummy-password');
        await env.verifyPassword(password.slice(0, 128), dummyHash);
      }
      if (!ok) { hit(key); throw new HttpError(401, 'Неверный логин или пароль'); }
      return { token: newSession(user.id), user: selfView(user) };
    }, false);

    route('POST', '/api/logout', ctx => { delete db.sessions[ctx.tokenHash]; save(); return { ok: true }; });
    route('GET', '/api/me', ctx => ({ user: selfView(ctx.user) }));

    route('POST', '/api/me', ctx => {
      const u = ctx.user, b = ctx.body;
      if (b.name !== undefined) {
        const name = cleanLine(b.name);
        if (!name || name.length > 40) throw new HttpError(400, 'Имя: от 1 до 40 символов');
        u.name = name;
      }
      if (b.bio !== undefined) {
        const bio = clean(b.bio).replace(/\s*\n\s*/g, ' ');
        if (bio.length > 140) throw new HttpError(400, 'О себе: до 140 символов');
        u.bio = bio;
      }
      if (b.color !== undefined) {
        const c = Number(b.color);
        if (!Number.isInteger(c) || c < 0 || c > 359) throw new HttpError(400, 'Некорректный цвет');
        u.color = c;
      }
      if (b.avatar !== undefined) {
        if (b.avatar === null) u.avatar = null;
        else if (isImg(b.avatar, MAX_AVATAR)) u.avatar = b.avatar;
        else throw new HttpError(400, 'Аватар слишком большой или повреждён');
      }
      save();
      const view = pub(u);
      emitTo([u.id, ...peersOf(u.id)], 'profile', { user: view });
      return { user: selfView(u) };
    });

    route('GET', '/api/users', ctx => {
      const q = cleanLine(ctx.query.q).toLowerCase().replace(/^@/, '');
      const me = ctx.user.id;
      if (q.length < 2) {
        const haveChat = new Set();
        for (const c of Object.values(db.chats)) if (c.type === 'private' && c.members.includes(me)) c.members.forEach(m => haveChat.add(m));
        const sugg = Object.values(db.users)
          .filter(u => u.id !== me && u.pass && !haveChat.has(u.id))
          .sort((a, b) => b.createdAt - a.createdAt).slice(0, 8).map(pub);
        return { users: [], suggestions: sugg };
      }
      const found = Object.values(db.users)
        .filter(u => u.id !== me && u.pass && (u.username.includes(q) || u.name.toLowerCase().includes(q)))
        .sort((a, b) => Number(b.username.startsWith(q)) - Number(a.username.startsWith(q)))
        .slice(0, 20).map(pub);
      return { users: found, suggestions: [] };
    });

    route('GET', '/api/channels', ctx => {
      const q = cleanLine(ctx.query.q).toLowerCase().replace(/^@/, '');
      const uid = ctx.user.id;
      const list = Object.values(db.chats)
        .filter(c => c.type === 'channel' && c.handle)
        .filter(c => !q || c.handle.includes(q) || c.title.toLowerCase().includes(q) || (c.about || '').toLowerCase().includes(q))
        .sort((a, b) => b.members.length - a.members.length).slice(0, 20)
        .map(c => chatView(c, uid));
      return { channels: list };
    });

    route('GET', '/api/chats', ctx => {
      const uid = ctx.user.id;
      const chats = Object.values(db.chats)
        .filter(c => c.members.includes(uid))
        .filter(c => c.type !== 'private' || (db.messages[c.id] || []).length > 0 || c.owner === uid)
        .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))
        .map(c => chatView(c, uid));
      return { chats };
    });

    route('POST', '/api/chats', ctx => {
      const { user, body } = ctx;
      if (body.type === 'private') {
        const peer = db.users[body.userId];
        if (!peer || peer.id === user.id || !peer.pass) throw new HttpError(400, 'Некорректный пользователь');
        let chat = Object.values(db.chats).find(c => c.type === 'private' && c.members.includes(user.id) && c.members.includes(peer.id));
        if (!chat) chat = createChat({ type: 'private', members: [user.id, peer.id], owner: user.id });
        return { chat: chatView(chat, user.id) };
      }
      if (body.type === 'group') {
        const title = cleanLine(body.title);
        if (!title || title.length > 50) throw new HttpError(400, 'Название группы: от 1 до 50 символов');
        const ids = [...new Set(Array.isArray(body.members) ? body.members.map(String) : [])].filter(id => id !== user.id && db.users[id] && db.users[id].pass);
        if (ids.length < 1) throw new HttpError(400, 'Добавьте хотя бы одного участника');
        if (ids.length > MAX_MEMBERS - 1) throw new HttpError(400, `Слишком много участников (максимум ${MAX_MEMBERS})`);
        const chat = createChat({ type: 'group', title, members: [user.id, ...ids], owner: user.id });
        addMessage(chat, { system: true, text: `Группа «${title}» создана` });
        emitChat(chat);
        return { chat: chatView(chat, user.id) };
      }
      if (body.type === 'channel') {
        const title = cleanLine(body.title);
        const handle = String(body.handle ?? '').trim().replace(/^@/, '').toLowerCase();
        const about = clean(body.about).replace(/\s*\n\s*/g, ' ');
        if (!title || title.length > 50) throw new HttpError(400, 'Название канала: от 1 до 50 символов');
        if (!/^[a-z][a-z0-9_]{3,31}$/.test(handle)) throw new HttpError(400, 'Адрес канала: 4–32 символа, латиница, цифры и _, начинается с буквы');
        if (about.length > 200) throw new HttpError(400, 'Описание: до 200 символов');
        if (Object.values(db.chats).some(c => c.type === 'channel' && c.handle === handle)) throw new HttpError(409, 'Этот адрес уже занят');
        const chat = createChat({ type: 'channel', title, handle, about, members: [user.id], owner: user.id });
        return { chat: chatView(chat, user.id) };
      }
      throw new HttpError(400, 'Неизвестный тип чата');
    });

    route('GET', '/api/chats/:id', ctx => ({ chat: chatView(getChat(ctx.params.id, ctx.user.id, { preview: true }), ctx.user.id) }));

    route('POST', '/api/chats/:id/settings', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const user = ctx.user, b = ctx.body;
      const owner = chat.owner === user.id;
      if (b.ttl !== undefined) {
        const ttl = Number(b.ttl);
        if (!TTLS.includes(ttl)) throw new HttpError(400, 'Недопустимый таймер');
        if (chat.type === 'channel' && !owner) throw new HttpError(403, 'Только владелец канала меняет таймер');
        if (ttl !== (chat.ttl || 0)) {
          chat.ttl = ttl;
          const label = ttl === 0 ? 'выключено' : ttl < 60 ? `${ttl} сек` : ttl < 3600 ? `${ttl / 60} мин` : `${ttl / 3600} ч`;
          systemMessage(chat, ttl === 0 ? 'Автоудаление сообщений выключено' : `Сообщения исчезают через ${label}`);
          emitChat(chat);
        }
      }
      if (b.title !== undefined || b.about !== undefined) {
        if (chat.type === 'private') throw new HttpError(400, 'Нельзя изменить личный чат');
        if (!owner) throw new HttpError(403, 'Только владелец меняет название и описание');
        if (b.title !== undefined) {
          const title = cleanLine(b.title);
          if (!title || title.length > 50) throw new HttpError(400, 'Название: от 1 до 50 символов');
          chat.title = title;
        }
        if (b.about !== undefined) {
          const about = clean(b.about).replace(/\s*\n\s*/g, ' ');
          if (about.length > 200) throw new HttpError(400, 'Описание: до 200 символов');
          chat.about = about;
        }
        emitChat(chat);
      }
      if (b.pinned !== undefined) {
        const pins = user.pins || (user.pins = []);
        const has = pins.includes(chat.id);
        if (b.pinned && !has) {
          if (pins.length >= MAX_PINS) throw new HttpError(400, `Можно закрепить не больше ${MAX_PINS} чатов`);
          pins.push(chat.id);
        } else if (!b.pinned && has) {
          user.pins = pins.filter(id => id !== chat.id);
        }
        emitChat(chat, [user.id]);
      }
      save();
      return { chat: chatView(chat, user.id) };
    });

    route('POST', '/api/chats/:id/members', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      if (chat.type !== 'group') throw new HttpError(400, 'Участников можно добавлять только в группу');
      const add = [...new Set(Array.isArray(ctx.body.add) ? ctx.body.add.map(String) : [])]
        .filter(id => db.users[id] && db.users[id].pass && !chat.members.includes(id));
      if (!add.length) throw new HttpError(400, 'Некого добавлять');
      if (chat.members.length + add.length > MAX_MEMBERS) throw new HttpError(400, `Слишком много участников (максимум ${MAX_MEMBERS})`);
      for (const id of add) chat.members.push(id);
      save();
      emitChat(chat);
      systemMessage(chat, `${ctx.user.name} добавил(а): ${add.map(id => db.users[id].name).join(', ')}`);
      return { chat: chatView(chat, ctx.user.id) };
    });

    route('POST', '/api/chats/:id/join', ctx => {
      const chat = db.chats[ctx.params.id];
      if (!chat || chat.type !== 'channel') throw new HttpError(404, 'Канал не найден');
      if (!chat.members.includes(ctx.user.id)) {
        chat.members.push(ctx.user.id);
        const list = db.messages[chat.id] || [];
        chat.reads[ctx.user.id] = list.length ? list[list.length - 1].id : 0;
        save();
      }
      const view = chatView(chat, ctx.user.id);
      emit(ctx.user.id, 'chat', view);
      return { chat: view };
    });

    route('POST', '/api/chats/:id/leave', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const uid = ctx.user.id;
      if (chat.type === 'private') throw new HttpError(400, 'Личный чат нельзя покинуть');
      if (chat.type === 'channel' && chat.owner === uid) throw new HttpError(400, 'Владелец не может покинуть канал. Его можно удалить');
      chat.members = chat.members.filter(id => id !== uid);
      delete chat.reads[uid];
      ctx.user.pins = (ctx.user.pins || []).filter(id => id !== chat.id);
      emit(uid, 'chat_removed', { chatId: chat.id });
      if (chat.type === 'group') {
        if (!chat.members.length) {
          delete db.chats[chat.id]; delete db.messages[chat.id];
        } else {
          if (chat.owner === uid) chat.owner = chat.members[0];
          emitChat(chat);
          systemMessage(chat, `${ctx.user.name} вышел(а) из группы`);
        }
      }
      save();
      return { ok: true };
    });

    route('POST', '/api/chats/:id/delete', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      if (chat.type === 'private') throw new HttpError(400, 'Личный чат удалить нельзя');
      if (chat.owner !== ctx.user.id) throw new HttpError(403, 'Удалить может только владелец');
      if (chat.handle === 'snapmatch') throw new HttpError(403, 'Официальный канал удалить нельзя');
      removeChat(chat);
      return { ok: true };
    });

    route('GET', '/api/chats/:id/messages', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id, { preview: true });
      const t = now();
      const list = (db.messages[chat.id] || []).filter(m => !m.expires || m.expires > t);
      const limit = Math.min(Math.max(parseInt(ctx.query.limit, 10) || 40, 1), 100);
      const before = parseInt(ctx.query.before, 10);
      let end = list.length;
      if (before) { const i = list.findIndex(m => m.id >= before); if (i !== -1) end = i; }
      const start = Math.max(0, end - limit);
      return { messages: list.slice(start, end).map(m => outMsg(chat, m, ctx.user.id)), more: start > 0 };
    });

    route('POST', '/api/chats/:id/messages', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const m = sendMessage(chat, ctx.user, ctx.body);
      ctx.status = 201;
      return { message: outMsg(chat, m, ctx.user.id), unread: 0 };
    });

    route('POST', '/api/chats/:id/messages/:mid/edit', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const m = findMsg(chat, ctx.params.mid);
      if (m.system || m.from !== ctx.user.id) throw new HttpError(403, 'Можно изменять только свои сообщения');
      if (m.once) throw new HttpError(400, 'Снап изменить нельзя');
      const text = clean(ctx.body.text);
      if (!text && !m.img) throw new HttpError(400, 'Пустое сообщение');
      if (text.length > MAX_TEXT) throw new HttpError(400, `Сообщение слишком длинное (максимум ${MAX_TEXT} символов)`);
      m.text = text;
      m.edited = now();
      save();
      emitUpdate(chat, m);
      return { message: outMsg(chat, m, ctx.user.id) };
    });

    route('POST', '/api/chats/:id/messages/:mid/delete', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const m = findMsg(chat, ctx.params.mid);
      const mine = m.from === ctx.user.id;
      const admin = chat.type !== 'private' && chat.owner === ctx.user.id;
      if (m.system || (!mine && !admin)) throw new HttpError(403, 'Нельзя удалить это сообщение');
      const list = db.messages[chat.id];
      const wasLast = list[list.length - 1] === m;
      db.messages[chat.id] = list.filter(x => x !== m);
      save();
      for (const uid of chat.members) emit(uid, 'message_delete', { chatId: chat.id, id: m.id });
      if (wasLast) emitChat(chat);
      return { ok: true };
    });

    route('POST', '/api/chats/:id/messages/:mid/react', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const m = findMsg(chat, ctx.params.mid);
      if (m.system) throw new HttpError(400, 'Нельзя реагировать на служебное сообщение');
      const emoji = ctx.body.emoji;
      if (emoji != null && !REACTIONS.includes(emoji)) throw new HttpError(400, 'Недопустимая реакция');
      const uid = ctx.user.id;
      m.reactions = m.reactions || {};
      const had = Object.keys(m.reactions).find(e => m.reactions[e].includes(uid));
      if (had) {
        m.reactions[had] = m.reactions[had].filter(x => x !== uid);
        if (!m.reactions[had].length) delete m.reactions[had];
      }
      if (emoji && emoji !== had) (m.reactions[emoji] = m.reactions[emoji] || []).push(uid);
      save();
      emitUpdate(chat, m);
      return { message: outMsg(chat, m, uid) };
    });

    route('POST', '/api/chats/:id/messages/:mid/open', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const m = findMsg(chat, ctx.params.mid);
      const uid = ctx.user.id;
      if (!m.once) throw new HttpError(400, 'Это не снап');
      if (m.from === uid) throw new HttpError(400, 'Свой снап открыть нельзя');
      m.viewedBy = m.viewedBy || {};
      if (m.viewedBy[uid] || !m.img) throw new HttpError(410, 'Снап уже просмотрен');
      m.viewedBy[uid] = now();
      const img = m.img;
      if (chat.members.filter(id => id !== m.from).every(id => m.viewedBy[id])) delete m.img;
      save();
      emitUpdate(chat, m);
      return { img };
    });

    route('POST', '/api/chats/:id/read', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      const uid = ctx.user.id;
      const list = db.messages[chat.id] || [];
      const last = list.length ? list[list.length - 1].id : 0;
      const asked = Number(ctx.body.upTo);
      const upTo = Math.min(Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : last, last);
      const prev = chat.reads[uid] || 0;
      if (upTo > prev) {
        chat.reads[uid] = upTo;
        if (chat.type === 'channel') {
          const changed = [];
          for (const m of list) {
            if (m.id > prev && m.id <= upTo && m.from !== uid && !m.system) { (m.v = m.v || {})[uid] = 1; changed.push(m); }
          }
          emit(uid, 'read', { chatId: chat.id, userId: uid, upTo });
          for (const m of changed.slice(-30)) emit(chat.owner, 'message_update', { chatId: chat.id, message: outMsg(chat, m, chat.owner) });
        } else {
          emitTo(chat.members, 'read', { chatId: chat.id, userId: uid, upTo });
        }
        save();
      }
      return { ok: true };
    });

    route('POST', '/api/chats/:id/typing', ctx => {
      const chat = getChat(ctx.params.id, ctx.user.id);
      if (chat.type !== 'channel') {
        emitTo(chat.members.filter(m => m !== ctx.user.id), 'typing', { chatId: chat.id, userId: ctx.user.id, name: ctx.user.name });
      }
      return { ok: true };
    });

    /* ───────── stories ───────── */
    const storyMeta = (s, uid) => ({
      id: s.id, ts: s.ts, expires: s.expires, kind: s.kind, text: s.text || '', bg: s.bg || 0, hasImg: !!s.img,
      seen: s.userId === uid ? true : !!(s.views && s.views[uid]),
      views: s.userId === uid ? Object.keys(s.views || {}).length : undefined,
    });
    const notifyStory = uid => emitTo([uid, ...contactsOf(uid)], 'story', { userId: uid });

    route('POST', '/api/stories', ctx => {
      const { user, body } = ctx;
      const kind = body.kind === 'photo' ? 'photo' : 'text';
      const text = clean(body.text).replace(/\n{3,}/g, '\n\n');
      const bg = body.bg == null ? 0 : Number(body.bg);
      if (!Number.isInteger(bg) || bg < 0 || bg >= STORY_BGS) throw new HttpError(400, 'Некорректный фон');
      let img = null;
      if (kind === 'photo') {
        if (!isImg(body.img, MAX_IMG)) throw new HttpError(400, 'Некорректное или слишком большое изображение');
        img = body.img;
        if (text.length > 120) throw new HttpError(400, 'Подпись: до 120 символов');
      } else {
        if (!text) throw new HttpError(400, 'Напишите текст истории');
        if (text.length > 200) throw new HttpError(400, 'Текст истории: до 200 символов');
      }
      const t = now();
      if (Object.values(db.stories).filter(s => s.userId === user.id && s.expires > t).length >= 30) throw new HttpError(400, 'Слишком много активных историй');
      const s = { id: env.id(), userId: user.id, ts: t, expires: t + STORY_LIFE, kind, text, bg, img, views: {} };
      db.stories[s.id] = s;
      save();
      notifyStory(user.id);
      ctx.status = 201;
      return { story: storyMeta(s, user.id) };
    });

    route('GET', '/api/stories', ctx => {
      const uid = ctx.user.id, t = now();
      const contacts = contactsOf(uid);
      const byUser = new Map();
      for (const s of Object.values(db.stories)) {
        if (s.expires <= t) continue;
        if (s.userId !== uid && !contacts.has(s.userId)) continue;
        if (!byUser.has(s.userId)) byUser.set(s.userId, []);
        byUser.get(s.userId).push(s);
      }
      const groups = [...byUser].map(([id, arr]) => {
        arr.sort((a, b) => a.ts - b.ts);
        const stories = arr.map(s => storyMeta(s, uid));
        return { user: pub(db.users[id]), stories, unseen: stories.filter(x => !x.seen).length, latest: arr[arr.length - 1].ts };
      });
      groups.sort((a, b) => (a.user.id === uid ? -1 : b.user.id === uid ? 1 : (b.unseen > 0) - (a.unseen > 0) || b.latest - a.latest));
      return { groups };
    });

    route('GET', '/api/stories/:id', ctx => {
      const s = db.stories[ctx.params.id];
      const uid = ctx.user.id;
      if (!s || s.expires <= now() || (s.userId !== uid && !contactsOf(uid).has(s.userId))) throw new HttpError(404, 'История не найдена');
      const out = { story: { ...storyMeta(s, uid), img: s.img || null } };
      if (s.userId === uid) {
        out.viewers = Object.entries(s.views || {}).sort((a, b) => b[1] - a[1]).map(([id, ts]) => ({ user: pub(db.users[id]), ts })).filter(v => v.user.id);
      } else if (!s.views[uid]) {
        s.views[uid] = now();
        save();
      }
      return out;
    });

    route('POST', '/api/stories/:id/delete', ctx => {
      const s = db.stories[ctx.params.id];
      if (!s || s.userId !== ctx.user.id) throw new HttpError(404, 'История не найдена');
      delete db.stories[s.id];
      save();
      notifyStory(ctx.user.id);
      return { ok: true };
    });

    /* ───────── housekeeping ───────── */
    function sweep() {
      const t = now();
      let changed = false;
      for (const chat of Object.values(db.chats)) {
        const list = db.messages[chat.id];
        if (!list || !list.length) continue;
        const lastMsg = list[list.length - 1];
        const gone = list.filter(m => m.expires && m.expires <= t);
        if (!gone.length) continue;
        db.messages[chat.id] = list.filter(m => !(m.expires && m.expires <= t));
        changed = true;
        for (const m of gone) for (const uid of chat.members) emit(uid, 'message_delete', { chatId: chat.id, id: m.id });
        if (gone.includes(lastMsg)) emitChat(chat);
      }
      for (const [id, s] of Object.entries(db.stories)) {
        if (s.expires <= t - 3600e3) { delete db.stories[id]; changed = true; }
      }
      if (changed) save();
    }

    async function handle(req) {
      const ctx = { query: req.query || {}, body: req.body || {}, ip: req.ip || 'local', user: null, tokenHash: null, params: {}, status: 200 };
      try {
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.re.exec(req.path);
          if (!m) continue;
          ctx.params = m.groups || {};
          if (r.auth) {
            const a = userByToken(req.token);
            if (!a) throw new HttpError(401, 'Требуется вход');
            ctx.user = a.user;
            ctx.tokenHash = a.hash;
          }
          const body = await r.handler(ctx);
          return { status: ctx.status, body: body === undefined ? { ok: true } : body };
        }
        throw new HttpError(404, 'Не найдено');
      } catch (e) {
        if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
        if (typeof console !== 'undefined') console.error(e);
        return { status: 500, body: { error: 'Внутренняя ошибка сервера' } };
      }
    }

    ensureOfficial();

    return {
      handle, connect, disconnect, sweep,
      // exposed for tests and for seeding the in-page demo; never routed over HTTP
      internal: {
        db,
        createUser({ username, name, bio = '', color, avatar = null }) {
          const id = env.id();
          const u = { id, username: username.toLowerCase(), name, bio, color: color == null ? hueOf(id) : color, avatar, pass: 'x:x', createdAt: now(), pins: [] };
          db.users[id] = u;
          joinOfficial(u);
          save();
          return u;
        },
        sessionFor: newSession,
        officialId: () => officialId,
      },
    };
  }

  return { createApp, HttpError, REACTIONS, TTLS, STORY_BGS };
});
