const crypto = require('crypto');
const express = require('express');

const SESSION_COOKIE = 'pm_session';
const TEMP_COOKIE = 'pm_oauth';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const TEMP_MS = 10 * 60 * 1000;
const NAME_RE = /^[\p{L}\p{N}_]{3,20}$/u;
const RESERVED = new Set(['admin', 'bot', 'premove', 'system', 'аноним']);
const GOOGLE_ISS = ['https://accounts.google.com', 'accounts.google.com'];

// Подпись HMAC: токен нельзя подделать без SESSION_SECRET
function sign(data, secret) {
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function unsign(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString());
    return data.exp && Date.now() < data.exp ? data : null;
  } catch {
    return null;
  }
}

function readCookie(req, name) {
  const part = (req.headers.cookie || '')
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
}

function registerAuth(app, io, supabase) {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PUBLIC_URL, SESSION_SECRET } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !PUBLIC_URL || !SESSION_SECRET || !supabase) {
    console.log('Вход через Google выключен: нет переменных окружения или базы');
    return;
  }

  const redirectUri = `${PUBLIC_URL}/auth/google/callback`;
  const cookieBase = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };

  async function currentUser(req) {
    const s = unsign(readCookie(req, SESSION_COOKIE), SESSION_SECRET);
    if (!s || !s.uid) return null;
    const { data } = await supabase.from('users').select('id, name').eq('id', s.uid).maybeSingle();
    return data || null;
  }

  // 1. Переход на Google. State и PKCE-verifier храним в короткой подписанной куке
  app.get('/auth/google', (req, res) => {
    const state = crypto.randomBytes(16).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    // Куда вернуть пользователя после входа, только внутри сайта
    const back = typeof req.query.back === 'string' && req.query.back.startsWith('/') && !req.query.back.startsWith('//')
      ? req.query.back
      : '/';

    res.cookie(TEMP_COOKIE, sign({ state, verifier, back, exp: Date.now() + TEMP_MS }, SESSION_SECRET), {
      ...cookieBase,
      maxAge: TEMP_MS,
    });

    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    res.redirect(url.toString());
  });

  // 2. Возврат с Google: меняем код на токен, создаём пользователя, ставим сессию
  app.get('/auth/google/callback', async (req, res) => {
    const temp = unsign(readCookie(req, TEMP_COOKIE), SESSION_SECRET);
    res.clearCookie(TEMP_COOKIE, { path: '/' });
    if (!temp || !req.query.code || req.query.state !== temp.state) {
      return res.status(400).send('Вход не выполнен. Попробуйте ещё раз.');
    }

    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: req.query.code,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: temp.verifier,
        }),
      });
      if (!tokenRes.ok) throw new Error('token ' + tokenRes.status);
      const { id_token } = await tokenRes.json();

      // Токен пришёл напрямую от Google по HTTPS, поэтому проверяем aud, iss и срок действия
      const claims = JSON.parse(Buffer.from(id_token.split('.')[1], 'base64url').toString());
      if (claims.aud !== GOOGLE_CLIENT_ID || !GOOGLE_ISS.includes(claims.iss) || claims.exp * 1000 < Date.now()) {
        throw new Error('bad id_token');
      }

      // Имя при входе не трогаем: upsert обновляет только google_id и email
      const { data: user, error } = await supabase
        .from('users')
        .upsert({ google_id: claims.sub, email: claims.email || null }, { onConflict: 'google_id' })
        .select('id')
        .single();
      if (error) throw error;

      res.cookie(SESSION_COOKIE, sign({ uid: user.id, exp: Date.now() + SESSION_MS }, SESSION_SECRET), {
        ...cookieBase,
        maxAge: SESSION_MS,
      });
      res.redirect(temp.back || '/');
    } catch (err) {
      console.error('Google OAuth:', err.message);
      res.status(500).send('Не удалось войти через Google.');
    }
  });

  app.post('/auth/logout', (req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/me', async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.json({ loggedIn: false });
    res.json({ loggedIn: true, name: user.name, needsName: !user.name });
  });

  // Имя выбирается один раз. Условие is(name, null) не даёт поменять его даже при двух параллельных запросах
  app.post('/api/name', express.json({ limit: '1kb' }), async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: 'Сначала войдите через Google' });
    if (user.name) return res.status(409).json({ error: 'Имя уже выбрано и не меняется' });

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!NAME_RE.test(name)) return res.status(400).json({ error: 'От 3 до 20 символов: буквы, цифры и _' });
    if (RESERVED.has(name.toLowerCase())) return res.status(400).json({ error: 'Это имя нельзя использовать' });

    const { data, error } = await supabase
      .from('users')
      .update({ name, name_set_at: new Date().toISOString() })
      .eq('id', user.id)
      .is('name', null)
      .select('name')
      .maybeSingle();

    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'Это имя уже занято' });
      return res.status(500).json({ error: 'Не удалось сохранить имя' });
    }
    if (!data) return res.status(409).json({ error: 'Имя уже выбрано' });
    res.json({ name: data.name });
  });

  // Сокеты: узнаём пользователя по куке при подключении
  io.use(async (socket, next) => {
    try {
      socket.data.user = await currentUser({ headers: socket.handshake.headers });
    } catch {
      socket.data.user = null;
    }
    next();
  });
}

module.exports = { registerAuth };
