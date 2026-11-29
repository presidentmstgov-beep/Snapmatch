/* Snapmatch demo host: runs the real core.js inside the page and replaces fetch / EventSource.
   Other "people" are bots that read, type, reply and open snaps. Nothing leaves the page. */
(function () {
  'use strict';
  const Core = window.SnapCore;
  const realFetch = window.fetch ? window.fetch.bind(window) : null;
  const db = {};
  let skew = 0, counter = 0, humanId = null, seeded = false;
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const rnd = a => a[Math.floor(Math.random() * a.length)];

  const env = {
    now: () => Date.now() + skew,
    id: () => { counter++; return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0') + counter.toString(16).padStart(8, '0'); },
    token: () => 'demo-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2),
    sha: s => { let a = 5381, b = 52711; for (const ch of s) { a = ((a * 33) ^ ch.charCodeAt(0)) >>> 0; b = ((b * 31) + ch.charCodeAt(0)) >>> 0; } return a.toString(16) + b.toString(16) + s.length; },
    hashPassword: async p => 'x:' + p,
    verifyPassword: async (p, s) => s === 'x:' + p,
  };

  const socks = new Map();
  const bots = {};
  const byKey = {};
  const claimed = new Map();

  function emit(uid, type, payload) {
    const set = socks.get(uid);
    if (set) for (const s of set) s._fire(type, payload);
    if (type === 'message' && bots[uid]) botHears(bots[uid], payload);
  }
  const app = Core.createApp({ db, env, emit, onChange() {} });
  setInterval(() => app.sweep(), 3000);

  const as = (bot, method, path, body) => app.handle({ method, path, body: body || {}, token: bot.token, ip: 'bot:' + bot.key });
  async function at(ts, fn) { skew = ts - Date.now(); try { return await fn(); } finally { skew = 0; } }
  const DAY = 864e5;
  const sod = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  const T = (dayOff, frac) => { const s = sod(), now = Date.now(); return dayOff === 0 ? s + (now - s) * frac : s + dayOff * DAY + DAY * frac; };

  /* ───── картинки для демо ───── */
  function makeImg(w, h, c1, c2, title, sub) {
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const g = cv.getContext('2d');
    const gr = g.createLinearGradient(0, 0, w, h);
    gr.addColorStop(0, c1); gr.addColorStop(1, c2);
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.globalAlpha = .28; g.fillStyle = '#fff';
    g.beginPath(); g.arc(w * .82, h * .22, w * .26, 0, 7); g.fill();
    g.beginPath(); g.arc(w * .12, h * .88, w * .34, 0, 7); g.fill();
    g.globalAlpha = 1; g.fillStyle = '#111'; g.textAlign = 'center';
    g.font = '800 ' + Math.round(w * .12) + 'px Manrope, system-ui, sans-serif';
    g.fillText(title, w / 2, h * .5);
    if (sub) { g.font = '600 ' + Math.round(w * .05) + 'px Manrope, system-ui, sans-serif'; g.fillText(sub, w / 2, h * .5 + w * .1); }
    return cv.toDataURL('image/jpeg', .8);
  }

  /* ───── люди ───── */
  const BOTS = [
    { key: 'alice', username: 'alice', name: 'Алиса Громова', bio: 'Дизайнер. Люблю жёлтый', color: 335, online: true },
    { key: 'max', username: 'max', name: 'Макс Орлов', bio: 'Пишу про технологии', color: 205, online: true },
    { key: 'karina', username: 'karina', name: 'Карина', bio: 'Фото и путешествия', color: 150, online: false, seen: 140 },
    { key: 'dasha', username: 'dasha_k', name: 'Даша Козлова', bio: '', color: 20, online: false, seen: 600 },
    { key: 'dima', username: 'dima', name: 'Дима', bio: 'Играю на гитаре', color: 265, online: true },
  ];

  const ready = (async function init() {
    for (const b of BOTS) {
      const u = app.internal.createUser({ username: b.username, name: b.name, bio: b.bio, color: b.color });
      const bot = { key: b.key, user: u, token: app.internal.sessionFor(u.id) };
      bots[u.id] = bot; byKey[b.key] = bot;
      if (b.online) app.connect(bot.token); else u.lastSeen = Date.now() - b.seen * 60000;
    }
    const fakeViews = (chat, ids) => {
      for (const m of db.messages[chat.id]) {
        if (m.system) continue;
        const n = 80 + Math.floor(Math.random() * 160);
        m.v = {}; for (let i = 0; i < n; i++) m.v['x' + i] = 1;
      }
      for (const id of ids) { chat.members.push(id); chat.reads[id] = 0; }
    };

    const { max, karina, alice, dima, dasha } = byKey;
    let r = await as(max, 'POST', '/api/chats', { type: 'channel', title: 'Жёлтые новости', handle: 'yellow_news', about: 'Обновления Snapmatch и всё жёлтое' });
    const yellow = r.body.chat;
    await at(T(-1, .2), () => as(max, 'POST', `/api/chats/${yellow.id}/messages`, { text: 'Snapmatch обновился: теперь есть истории, снапы и серии 🔥' }));
    await at(T(-1, .45), () => as(max, 'POST', `/api/chats/${yellow.id}/messages`, { text: 'Закат из окна редакции. Присылайте свои снапы!', img: makeImg(640, 800, '#ffb347', '#ff5e7e', 'Закат', 'из окна редакции') }));
    await at(T(0, .3), () => as(max, 'POST', `/api/chats/${yellow.id}/messages`, { text: 'Совет дня: нажмите на сообщение, чтобы поставить реакцию или ответить.' }));
    fakeViews(db.chats[yellow.id], [alice.user.id, karina.user.id, dima.user.id, dasha.user.id]);

    r = await as(karina, 'POST', '/api/chats', { type: 'channel', title: 'Дизайн каждый день', handle: 'design_daily', about: 'Идеи, палитры и вдохновение' });
    const design = r.body.chat;
    await at(T(-2, .5), () => as(karina, 'POST', `/api/chats/${design.id}/messages`, { text: 'Палитра недели: лимонный, графит и немного белого.' }));
    await at(T(-1, .6), () => as(karina, 'POST', `/api/chats/${design.id}/messages`, { text: 'Стекло в интерфейсе: размытие, блик по краю и мягкая тень.' }));
    fakeViews(db.chats[design.id], [dima.user.id, dasha.user.id, alice.user.id]);
    db.__ch = { yellow: yellow.id, design: design.id };
  })();

  /* ───── заполнение аккаунта пользователя ───── */
  async function seed(me) {
    if (seeded) return;
    seeded = true;
    const human = { key: 'me', user: db.users[me.id], token: app.internal.sessionFor(me.id) };
    const { alice, max, karina } = byKey;
    const say = (bot, chatId, ts, body) => at(ts, () => as(bot, 'POST', `/api/chats/${chatId}/messages`, typeof body === 'string' ? { text: body } : body));

    await as(human, 'POST', `/api/chats/${db.__ch.yellow}/join`);

    // личный чат с Алисой: серия 2 дня, непрочитанный снап
    const pc = (await as(alice, 'POST', '/api/chats', { type: 'private', userId: me.id })).body.chat;
    await say(alice, pc.id, T(-1, .55), 'Привет! Видела новый Snapmatch?');
    await say(human, pc.id, T(-1, .56), 'Да, только зашёл. Выглядит классно');
    await say(alice, pc.id, T(-1, .57), 'Жёлтый — мой любимый 💛');
    await say(human, pc.id, T(0, .2), 'Доброе утро! Как идёт дизайн?');
    await say(alice, pc.id, T(0, .21), 'Отлично, рисую новые иконки');
    await say(alice, pc.id, T(0, .8), { text: 'Смотри, что я сняла по дороге', img: makeImg(640, 800, '#7ad7ff', '#5b7bff', 'Привет!', 'снап от Алисы'), once: true });
    await say(alice, pc.id, T(0, .82), 'Нажми на снап: он исчезнет после просмотра 👀');

    // группа
    const gc = (await at(T(-1, .3), () => as(alice, 'POST', '/api/chats', { type: 'group', title: 'Команда Snapmatch', members: [me.id, max.user.id, karina.user.id] }))).body.chat;
    await say(max, gc.id, T(-1, .31), 'Всем привет! Кто делает релиз?');
    const a1 = await say(alice, gc.id, T(-1, .32), 'Я займусь дизайном 🎨');
    await say(human, gc.id, T(-1, .33), 'А я тестирую');
    const k1 = await say(karina, gc.id, T(-1, .34), 'Тогда я пишу тексты');
    await at(T(-1, .35), () => as(human, 'POST', `/api/chats/${gc.id}/messages/${a1.body.message.id}/react`, { emoji: '❤️' }));
    await at(T(-1, .36), () => as(max, 'POST', `/api/chats/${gc.id}/messages/${k1.body.message.id}/react`, { emoji: '👍' }));
    await say(max, gc.id, T(0, .7), 'Кто сегодня проверяет мобильную версию? 📱');

    // старый личный чат
    const kc = (await as(karina, 'POST', '/api/chats', { type: 'private', userId: me.id })).body.chat;
    await say(karina, kc.id, T(-3, .5), 'Привет! Скинь фотки со вчерашнего?');
    await say(human, kc.id, T(-3, .52), 'Скину вечером');

    // истории
    await at(T(0, .1), () => as(karina, 'POST', '/api/stories', { kind: 'text', text: 'Утро в горах ⛰', bg: 4 }));
    await at(T(0, .5), () => as(alice, 'POST', '/api/stories', { kind: 'text', text: 'Сегодня рисую иконки ✏️', bg: 0 }));
    await at(T(0, .6), () => as(max, 'POST', '/api/stories', { kind: 'photo', img: makeImg(640, 960, '#d9b3ff', '#8b5cf6', 'Новая', 'заставка'), text: 'Сделал заставку для канала', bg: 0 }));

    // с этого момента боты слышат реальные сообщения пользователя (заготовки выше их не трогают)
    humanId = me.id;

    // живые события после входа
    setTimeout(() => as(max, 'POST', `/api/chats/${gc.id}/typing`), 7000);
    setTimeout(() => as(max, 'POST', `/api/chats/${gc.id}/messages`, { text: 'Кстати, серии 🔥 считаются по дням общения' }), 9500);
    setTimeout(() => as(max, 'POST', `/api/chats/${db.__ch.yellow}/messages`, { text: 'Только что: в Snapmatch появились закреплённые чаты 📌' }), 22000);
  }

  /* ───── боты отвечают ───── */
  function replyFor(text, m) {
    if (m.once) return rnd(['Получила твой снап! 😄', 'Открыла 👀 класс!', 'Ха-ха, отличный кадр']);
    if (m.photo) return rnd(['Классное фото!', 'Выглядит супер 🔥', 'Мне нравится, как свет лёг']);
    const t = (text || '').toLowerCase();
    if (/привет|здравствуй|хай|hello|\bhi\b/.test(t)) return 'Привет! Это демо Snapmatch, пиши что угодно 👋';
    if (/как дела|как ты/.test(t)) return 'Всё отлично, отвечаю быстрее настоящих людей 😄';
    if (/спасибо|thanks/.test(t)) return 'Всегда пожалуйста!';
    if (/\?\s*$/.test(t)) return rnd(['Хороший вопрос. Давай обсудим вечером?', 'Думаю, да. А ты как считаешь?', 'Пока не уверена, нужно проверить.']);
    return rnd(['Понял тебя 👍', 'Ха-ха, согласна', 'Круто! Расскажи подробнее', 'Записала, вернусь с ответом', 'Интересная мысль']);
  }
  let firstReply = true;
  function botHears(bot, { chatId, message }) {
    if (!humanId || message.from !== humanId || message.system) return;
    const key = chatId + ':' + message.id;
    if (!claimed.has(key)) {
      const chat = db.chats[chatId];
      const others = chat.members.filter(id => id !== humanId && bots[id]);
      claimed.set(key, rnd(others));
    }
    if (claimed.get(key) !== bot.user.id) return;
    const base = `/api/chats/${chatId}`;
    setTimeout(() => as(bot, 'POST', base + '/read'), 700);
    if (message.once) setTimeout(() => as(bot, 'POST', `${base}/messages/${message.id}/open`), 1900);
    if (Math.random() < .35 && !message.once) setTimeout(() => as(bot, 'POST', `${base}/messages/${message.id}/react`, { emoji: rnd(['❤️', '😂', '🔥']) }), 1500);
    setTimeout(() => as(bot, 'POST', base + '/typing'), 1300);
    setTimeout(() => {
      let text = replyFor(message.text, message);
      if (firstReply) { firstReply = false; text += '\n\nЭто демо: отвечает бот, а все данные живут только на этой странице.'; }
      as(bot, 'POST', base + '/messages', { text, replyTo: /\?\s*$/.test(message.text || '') ? message.id : undefined });
    }, 3200);
  }

  /* ───── подмена сети ───── */
  const wrap = out => ({ ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => JSON.parse(JSON.stringify(out.body)) });
  window.fetch = async function (input, opts) {
    const o = opts || {};
    const url = new URL(typeof input === 'string' ? input : input.url, 'http://demo.local');
    if (!url.pathname.startsWith('/api/')) {
      if (realFetch) return realFetch(input, opts);
      throw new Error('network disabled in demo');
    }
    await ready;
    await delay(40);
    const method = (o.method || 'GET').toUpperCase();
    const token = (/^Bearer (.+)$/.exec((o.headers && o.headers.Authorization) || '') || [])[1];
    const body = o.body ? JSON.parse(o.body) : {};
    const req = { method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, token, ip: 'demo' };
    let out;
    if (method === 'POST' && url.pathname === '/api/login') {
      const uname = String(body.username || '').trim().toLowerCase();
      const exists = Object.values(db.users).some(u => u.username === uname);
      if (!exists && !seeded) out = await app.handle({ ...req, path: '/api/register', body: { ...body, name: body.name || body.username } });
      else out = await app.handle(req);
    } else {
      out = await app.handle(req);
    }
    if (out.status === 200 && (url.pathname === '/api/register' || url.pathname === '/api/login') && !seeded) await seed(out.body.user);
    return wrap(out);
  };

  class FakeEventSource {
    constructor(url) {
      this.url = url; this.readyState = 0; this._l = {};
      this.token = new URL(url, 'http://x').searchParams.get('token');
      setTimeout(() => {
        if (this.readyState === 2) return;
        const c = app.connect(this.token);
        if (!c) { this.readyState = 2; this._fire('error', {}); return; }
        this.uid = c.userId; this.readyState = 1;
        if (!socks.has(c.userId)) socks.set(c.userId, new Set());
        socks.get(c.userId).add(this);
        this._fire('open', {});
      }, 120);
    }
    addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); }
    close() {
      if (this.readyState === 2) return;
      const had = this.uid;
      this.readyState = 2;
      if (had) { const s = socks.get(had); if (s) s.delete(this); app.disconnect(had); }
    }
    _fire(t, d) { for (const f of this._l[t] || []) f({ data: JSON.stringify(d) }); }
  }
  FakeEventSource.CONNECTING = 0; FakeEventSource.OPEN = 1; FakeEventSource.CLOSED = 2;
  window.EventSource = FakeEventSource;
})();
