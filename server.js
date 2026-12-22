const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const ChessLib = require('chess.js');

// Поддержка обоих вариантов экспорта chess.js
const Chess = ChessLib.Chess || ChessLib;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Render стоит за прокси: без этого req.ip будет адресом прокси, а не игрока
app.set('trust proxy', 1);

/* ---------- Supabase ---------- */

// Без ключей (например, локально) сервер работает как раньше, просто без базы
let supabase = null;
const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
  try {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    console.log('Supabase подключён');
  } catch (err) {
    console.error('Supabase не подключён:', err.message);
  }
} else {
  console.log('SUPABASE_URL / SUPABASE_SERVICE_KEY не заданы — партии не сохраняются');
}

/** Сохранить партию; возвращает id записи или null */
async function insertGame(row) {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.from('games').insert(row).select('id').single();
    if (error) throw error;
    return data.id;
  } catch (err) {
    console.error('Не удалось сохранить партию:', err.message);
    return null;
  }
}

/** Никнейм: буквы, цифры, пробел, _ . - ; не длиннее 20 символов */
function cleanName(value) {
  if (typeof value !== 'string') return 'Аноним';
  const name = value.replace(/[^\p{L}\p{N} _.\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 20).trim();
  return name || 'Аноним';
}

function resultCode(winner) {
  if (winner === 'w') return '1-0';
  if (winner === 'b') return '0-1';
  return '1/2-1/2';
}

/** Как закончилась позиция по правилам (null — партия ещё идёт) */
function boardOutcome(chess) {
  if (chess.in_checkmate()) return { reason: 'checkmate', winner: chess.turn() === 'w' ? 'b' : 'w' };
  if (chess.in_stalemate()) return { reason: 'stalemate', winner: null };
  if (chess.game_over()) return { reason: 'draw', winner: null };
  return null;
}

/** Строка для таблицы games */
function gameRow(chess, { white, black, control, reason, winner }) {
  const result = resultCode(winner);
  chess.header(
    'Event', 'Premove',
    'Date', new Date().toISOString().slice(0, 10).replace(/-/g, '.'),
    'White', white,
    'Black', black,
    'Result', result,
    'TimeControl', control,
    'Termination', reason,
  );
  return { white_name: white, black_name: black, result, time_control: control, pgn: chess.pgn() };
}

/* ---------- Статика ---------- */

// Раздаём только папку public
app.use(express.static(path.join(__dirname, 'public')));

// Статика библиотек из node_modules: отдаём только нужные пакеты, а не всю папку
const LIBS = {
  '/libs/chessground': path.join(__dirname, 'node_modules', 'chessground'),
  '/libs/chess.js': path.join(__dirname, 'node_modules', 'chess.js'),
  '/libs/stockfish': path.join(__dirname, 'node_modules', 'stockfish', 'bin'),
};
for (const [url, dir] of Object.entries(LIBS)) {
  app.use(url, express.static(dir, { maxAge: '7d' }));
}

// Ограничения на входные данные
const ROOM_RE = /^[a-z0-9]{1,16}$/i;
const PID_RE = /^[a-z0-9]{8,64}$/i;
const SQUARE_RE = /^[a-h][1-8]$/;
const PROMO = new Set(['q', 'r', 'b', 'n']);

// Через сколько миллисекунд удалять пустую комнату
const CLEANUP_MS = 2 * 60 * 1000;

/**
 * Контроли времени.
 * initial — минуты на игрока (null = без времени), inc — инкремент в секундах.
 */
const CONTROLS = [
  { key: '1+0', label: '1+0', group: 'Пуля', initial: 1, inc: 0 },
  { key: '1+1', label: '1+1', group: 'Пуля', initial: 1, inc: 1 },
  { key: '3+0', label: '3+0', group: 'Блиц', initial: 3, inc: 0 },
  { key: '3+2', label: '3+2', group: 'Блиц', initial: 3, inc: 2 },
  { key: '5+0', label: '5+0', group: 'Блиц', initial: 5, inc: 0 },
  { key: '10+0', label: '10+0', group: 'Рапид', initial: 10, inc: 0 },
  { key: '15+10', label: '15+10', group: 'Рапид', initial: 15, inc: 10 },
  { key: 'none', label: 'Без времени', group: 'Без времени', initial: null, inc: 0 },
];
const CONTROL_BY_KEY = new Map(CONTROLS.map((c) => [c.key, c]));
const CONTROLS_PUBLIC = CONTROLS.map(({ key, label, group }) => ({ key, label, group }));
const DEFAULT_CONTROL = '5+0';

// Сколько открытых вызовов показывать в лобби
const LOBBY_LIMIT = 30;

/**
 * Комнаты в памяти:
 * roomId -> {
 *   chess: Chess,                       — единственный источник правды о позиции
 *   seats: { w, b },                    — { pid, sid, name } или null
 *   control: объект из CONTROLS,
 *   clock: { w, b },                    — остаток времени (мс) на момент lastTick
 *   lastTick: number,                   — момент последнего хода (мс)
 *   started: boolean,                   — сделан ли хотя бы один ход
 *   result: { reason, winner } | null,  — итог партии (время, сдача, соглашение)
 *   votes: Map<color, controlKey>,      — голоса за реванш
 *   drawOffer: 'w' | 'b' | null,        — кто предложил ничью
 *   gameId, saveState,                  — запись партии в базе
 *   createdAt,
 *   flagTimer, cleanupTimer
 * }
 */
const rooms = new Map();

function hasClock(room) {
  return Boolean(room.control && room.control.initial !== null);
}

function isOver(room) {
  return Boolean(room.result) || room.chess.game_over();
}

function isRunning(room) {
  return hasClock(room) && room.started && !isOver(room);
}

/** Текущий остаток времени стороны с учётом идущих часов */
function liveRemaining(room, side, now) {
  let value = room.clock[side];
  if (isRunning(room) && room.chess.turn() === side) {
    value -= now - room.lastTick;
  }
  return Math.max(0, value);
}

function clearFlag(room) {
  if (room.flagTimer) {
    clearTimeout(room.flagTimer);
    room.flagTimer = null;
  }
}

/** Сбросить партию: новая позиция, время по контролю, голоса и предложения очищаются */
function resetGame(room) {
  clearFlag(room);
  room.chess = new Chess();
  room.started = false;
  room.result = null;
  room.votes = new Map();
  room.drawOffer = null;
  room.gameId = null;
  room.saveState = null; // null | 'pending' | 'saved' | 'failed' | 'off'
  const ms = hasClock(room) ? room.control.initial * 60 * 1000 : 0;
  room.clock = { w: ms, b: ms };
  room.lastTick = 0;
}

function createRoom() {
  const room = {
    chess: null,
    seats: { w: null, b: null },
    control: CONTROL_BY_KEY.get(DEFAULT_CONTROL),
    clock: { w: 0, b: 0 },
    lastTick: 0,
    started: false,
    result: null,
    votes: new Map(),
    drawOffer: null,
    gameId: null,
    saveState: null,
    createdAt: Date.now(),
    flagTimer: null,
    cleanupTimer: null,
  };
  resetGame(room);
  return room;
}

/** Получить комнату или создать новую; отменяем запланированное удаление */
function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = createRoom();
    rooms.set(roomId, room);
  }
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  return room;
}

/** Снимок состояния для клиентов */
function snapshot(room) {
  const now = Date.now();
  const verbose = room.chess.history({ verbose: true });
  const last = verbose[verbose.length - 1];

  let reason = null;
  let winner = null;
  if (room.result) {
    reason = room.result.reason;
    winner = room.result.winner;
  } else if (room.chess.in_checkmate()) {
    reason = 'checkmate';
    winner = room.chess.turn() === 'w' ? 'b' : 'w';
  } else if (room.chess.in_stalemate()) {
    reason = 'stalemate';
  } else if (room.chess.in_draw()) {
    reason = 'draw';
  }

  return {
    fen: room.chess.fen(),
    history: room.chess.history(),
    lastMove: last ? { from: last.from, to: last.to } : null,
    clock: {
      w: liveRemaining(room, 'w', now),
      b: liveRemaining(room, 'b', now),
      running: isRunning(room) ? room.chess.turn() : null,
      enabled: hasClock(room),
      at: now,
    },
    control: room.control.key,
    status: { over: isOver(room), reason, winner },
    votes: { w: room.votes.has('w'), b: room.votes.has('b') },
    drawOffer: room.drawOffer,
    gameId: room.gameId,
    saveState: room.saveState,
  };
}

/** Открытые вызовы: один игрок в сети, второе место свободно, партия не окончена */
function lobbyList() {
  const list = [];
  for (const [id, room] of rooms) {
    const { w, b } = room.seats;
    if (Boolean(w) === Boolean(b) || isOver(room)) continue;
    const host = w || b;
    // Хозяин отключился или сейчас играет с ботом — вызов не показываем
    if (!host.sid || io.sockets.sockets.get(host.sid)?.data.away) continue;
    list.push({
      room: id,
      name: host.name,
      color: w ? 'w' : 'b',
      control: room.control.key,
      createdAt: room.createdAt,
    });
  }
  return list.sort((a, b) => b.createdAt - a.createdAt).slice(0, LOBBY_LIMIT);
}

let lastLobby = '[]';
function broadcastLobby() {
  const list = lobbyList();
  const json = JSON.stringify(list);
  if (json === lastLobby) return;
  lastLobby = json;
  io.emit('lobby', list);
}

/** Сохранить оконченную онлайн-партию (один раз, только если играли двое) */
function saveRoomGame(roomId) {
  const room = rooms.get(roomId);
  if (!room || room.saveState || !isOver(room)) return;
  const { w, b } = room.seats;
  if (!w || !b || room.chess.history().length === 0) return;

  if (!supabase) {
    room.saveState = 'off';
    return;
  }

  const outcome = room.result || boardOutcome(room.chess);
  const chess = room.chess; // после реванша здесь будет уже другой объект
  room.saveState = 'pending';

  insertGame(gameRow(chess, {
    white: w.name,
    black: b.name,
    control: room.control.key,
    reason: outcome.reason,
    winner: outcome.winner,
  })).then((id) => {
    if (room.chess !== chess) return; // уже началась новая партия
    room.gameId = id;
    room.saveState = id ? 'saved' : 'failed';
    broadcastState(roomId);
  });
}

/** Планируем «время вышло» для стороны, которая сейчас думает */
function scheduleFlag(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  clearFlag(room);
  if (!isRunning(room)) return;

  const side = room.chess.turn();
  const remaining = Math.max(0, room.clock[side]);
  room.flagTimer = setTimeout(() => {
    room.flagTimer = null;
    if (!isRunning(room) || room.chess.turn() !== side) return;
    room.clock[side] = 0;
    finish(roomId, { reason: 'timeout', winner: side === 'w' ? 'b' : 'w' });
  }, remaining);
}

/** Завершить партию по результату (время, сдача, соглашение о ничьей) */
function finish(roomId, result) {
  const room = rooms.get(roomId);
  if (!room) return;
  room.result = result;
  room.drawOffer = null;
  clearFlag(room);
  saveRoomGame(roomId);
  broadcastState(roomId);
}

function broadcastState(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  io.to(roomId).emit('state', snapshot(room));
  broadcastLobby();
}

/** Рассылаем всем в комнате, занято ли место белых и чёрных и подключён ли игрок */
function broadcastPresence(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  const info = (seat) => ({
    taken: Boolean(seat),
    online: Boolean(seat && seat.sid),
    name: seat ? seat.name : null,
  });
  io.to(roomId).emit('presence', { w: info(room.seats.w), b: info(room.seats.b) });
  broadcastLobby();
}

/** Отправить конкретному сокету полное состояние вместе с его цветом */
function sendJoined(socket, room) {
  socket.emit('joined', {
    color: socket.data.color,
    controls: CONTROLS_PUBLIC,
    ...snapshot(room),
  });
}

/** Обновить цвет и состояние всем сокетам комнаты (нужно после смены сторон) */
function refreshRoomSockets(roomId, room) {
  const sids = io.sockets.adapter.rooms.get(roomId);
  if (!sids) return;
  for (const sid of sids) {
    const s = io.sockets.sockets.get(sid);
    if (s) sendJoined(s, room);
  }
}

/** Планируем удаление комнаты, если в ней никого не осталось */
function scheduleCleanup(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
  room.cleanupTimer = setTimeout(() => {
    const size = io.sockets.adapter.rooms.get(roomId)?.size || 0;
    if (size === 0) {
      clearFlag(room);
      rooms.delete(roomId);
      broadcastLobby();
    }
  }, CLEANUP_MS);
}

/** Покинуть текущую комнату сокета; место остаётся закреплённым за pid */
function leaveCurrentRoom(socket) {
  const roomId = socket.data.room;
  if (!roomId) return;

  const room = rooms.get(roomId);
  if (room && socket.data.color) {
    const seat = room.seats[socket.data.color];
    // Освобождаем только свой sid, чтобы не затереть другой открытый сокет
    if (seat && seat.sid === socket.id) seat.sid = null;
  }

  socket.leave(roomId);
  socket.data.room = null;
  socket.data.color = null;

  if (room) {
    broadcastPresence(roomId);
    scheduleCleanup(roomId);
  }
}
const { registerAuth } = require('./auth');
registerAuth(app, io, supabase);

io.on('connection', (socket) => {
  socket.emit('hello', { controls: CONTROLS_PUBLIC });
  socket.emit('lobby', lobbyList());

  // Ушёл в лобби или в просмотр партии
  socket.on('leaveRoom', () => leaveCurrentRoom(socket));

  // Играет с ботом: место в комнате остаётся, но вызов скрыт из лобби
  socket.on('setAway', () => {
    socket.data.away = true;
    broadcastLobby();
  });

  // Смена ника во время пребывания в комнате
  
  socket.on('setName', (value) => {
    if (socket.data.user) return; // имя аккаунта менять нельзя
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const seat = room && socket.data.color ? room.seats[socket.data.color] : null;
    if (!seat) return;
    seat.name = cleanName(value);
    broadcastPresence(roomId);
  });

  // Вход в комнату: { room, pid, name, control }
  socket.on('joinRoom', (payload) => {
    const roomId = payload && payload.room;
    const pid = payload && payload.pid;

    if (typeof roomId !== 'string' || !ROOM_RE.test(roomId) ||
        typeof pid !== 'string' || !PID_RE.test(pid)) {
      return socket.emit('errorMsg', 'Некорректная ссылка на комнату');
    }

    leaveCurrentRoom(socket);
    const isNew = !rooms.has(roomId);
    const room = getRoom(roomId);

    // Контроль из лобби применяется только при создании комнаты
    const wanted = typeof payload.control === 'string' && CONTROL_BY_KEY.get(payload.control);
    if (isNew && wanted) {
      room.control = wanted;
      resetGame(room);
    }

    // Распределение цветов:
    // 1) тот же pid возвращает свой цвет (перезагрузка страницы);
    // 2) первый зашедший — белые, второй — чёрные;
    // 3) остальные — зрители (color = null)
    let color = null;
    if (room.seats.w && room.seats.w.pid === pid) color = 'w';
    else if (room.seats.b && room.seats.b.pid === pid) color = 'b';
    else if (!room.seats.w) color = 'w';
    else if (!room.seats.b) color = 'b';

    if (color) {
      if (!room.seats[color]) room.seats[color] = { pid, sid: null, name: 'Аноним' };
      room.seats[color].sid = socket.id;
    (socket.data.user && socket.data.user.name) || cleanName(payload.name)
    }

    socket.data.room = roomId;
    socket.data.away = false;
    socket.data.color = color;
    socket.join(roomId);

    sendJoined(socket, room);
    broadcastPresence(roomId);
  });

  // Выбор контроля времени до первого хода
  socket.on('setControl', (key) => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || !socket.data.color) return;

    const ctl = typeof key === 'string' ? CONTROL_BY_KEY.get(key) : null;
    if (!ctl) return;

    // Менять контроль можно только до первого хода и пока партия не окончена
    if (room.started || isOver(room) || room.chess.history().length > 0) {
      return socket.emit('state', snapshot(room));
    }

    room.control = ctl;
    resetGame(room);
    broadcastState(roomId);
  });

  // Ход: { from, to, promotion }
  socket.on('move', (payload) => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || !payload || typeof payload !== 'object') return;

    const color = socket.data.color;

    // Наблюдатель не ходит; ходить может только тот, чья сейчас очередь; партия должна идти
    if (!color || isOver(room) || room.chess.turn() !== color) {
      return socket.emit('state', snapshot(room));
    }

    const { from, to, promotion } = payload;
    if (typeof from !== 'string' || typeof to !== 'string' ||
        !SQUARE_RE.test(from) || !SQUARE_RE.test(to) ||
        (promotion !== undefined && !PROMO.has(promotion))) {
      return socket.emit('state', snapshot(room));
    }

    const now = Date.now();

    // Списываем время за раздумье; если его не осталось, фиксируем поражение
    if (isRunning(room)) {
      room.clock[color] -= now - room.lastTick;
      if (room.clock[color] <= 0) {
        room.clock[color] = 0;
        return finish(roomId, { reason: 'timeout', winner: color === 'w' ? 'b' : 'w' });
      }
    }

    // chess.js проверяет легальность хода; при ошибке вернёт null
    const move = room.chess.move({ from, to, promotion: promotion || 'q' });
    if (!move) {
      return socket.emit('state', snapshot(room));
    }

    // Ход снимает предложение ничьи
    room.drawOffer = null;

    if (hasClock(room)) {
      room.started = true;
      room.clock[color] += room.control.inc * 1000; // инкремент после хода
      room.lastTick = now;
    }

    scheduleFlag(roomId);
    saveRoomGame(roomId); // мат, пат или ничья по правилам
    broadcastState(roomId);
  });

  // Сдача: партия сразу заканчивается победой соперника
  socket.on('resign', () => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const color = socket.data.color;
    if (!room || !color || isOver(room)) return;
    finish(roomId, { reason: 'resign', winner: color === 'w' ? 'b' : 'w' });
  });

  // Предложение ничьи
  socket.on('offerDraw', () => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const color = socket.data.color;
    if (!room || !color || isOver(room)) return;
    room.drawOffer = color;
    broadcastState(roomId);
  });

  // Отмена собственного предложения ничьи
  socket.on('cancelDraw', () => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const color = socket.data.color;
    if (!room || !color || room.drawOffer !== color) return;
    room.drawOffer = null;
    broadcastState(roomId);
  });

  // Соглашение о ничьей принимает только соперник предложившего
  socket.on('acceptDraw', () => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const color = socket.data.color;
    if (!room || !color || isOver(room)) return;
    if (!room.drawOffer || room.drawOffer === color) return;
    finish(roomId, { reason: 'agreement', winner: null });
  });

  // Отклонение предложения ничьи
  socket.on('declineDraw', () => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const color = socket.data.color;
    if (!room || !color || !room.drawOffer || room.drawOffer === color) return;
    room.drawOffer = null;
    broadcastState(roomId);
  });

  // Реванш: голосуем за новую партию (с выбранным контролем)
  socket.on('rematch', (key) => {
    const roomId = socket.data.room;
    const room = roomId ? rooms.get(roomId) : null;
    const color = socket.data.color;
    if (!room || !color || !isOver(room)) return;

    const ctl = (typeof key === 'string' && CONTROL_BY_KEY.get(key)) || room.control;
    room.votes.set(color, ctl.key);

    // Нужны голоса всех занятых мест (минимум один)
    const needed = Math.max(1, (room.seats.w ? 1 : 0) + (room.seats.b ? 1 : 0));
    if (room.votes.size < needed) {
      return broadcastState(roomId);
    }

    // Все согласны: меняем стороны местами и начинаем заново
    const [w, b] = [room.seats.b, room.seats.w];
    room.seats.w = w;
    room.seats.b = b;
    room.control = CONTROL_BY_KEY.get(ctl.key);
    resetGame(room);

    for (const c of ['w', 'b']) {
      const seat = room.seats[c];
      if (seat && seat.sid) {
        const s = io.sockets.sockets.get(seat.sid);
        if (s) s.data.color = c;
      }
    }

    refreshRoomSockets(roomId, room);
    broadcastPresence(roomId);
  });

  socket.on('disconnect', () => leaveCurrentRoom(socket));
});
app.get('/health', (req, res) => res.status(200).send('OK'));

/* ---------- API партий ---------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_COLUMNS = 'id, white_name, black_name, result, time_control, created_at';
const BOT_NAMES = { novice: 'Бот (Новичок)', amateur: 'Бот (Любитель)', master: 'Бот (Мастер)' };

function requireDb(req, res, next) {
  if (supabase) return next();
  res.status(503).json({ error: 'База партий не подключена' });
}

// 15 свежих партий
app.get('/api/games', requireDb, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('games')
      .select(LIST_COLUMNS)
      .order('created_at', { ascending: false })
      .limit(15);
    if (error) throw error;
    res.json({ games: data });
  } catch (err) {
    console.error('Не удалось получить список партий:', err.message);
    res.status(502).json({ error: 'База временно недоступна' });
  }
});

// Одна партия для разбора
app.get('/api/games/:id', requireDb, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Партия не найдена' });
  try {
    const { data, error } = await supabase
      .from('games')
      .select(`${LIST_COLUMNS}, pgn`)
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Партия не найдена' });

    const chess = new Chess();
    if (!chess.load_pgn(data.pgn || '')) return res.status(422).json({ error: 'Запись партии повреждена' });
    const { pgn, ...game } = data;
    res.json({ game: { ...game, moves: chess.history(), reason: chess.header().Termination || null } });
  } catch (err) {
    console.error('Не удалось получить партию:', err.message);
    res.status(502).json({ error: 'База временно недоступна' });
  }
});

// Не больше 10 сохранений партий с ботом в минуту с одного адреса
const botSaves = new Map();
setInterval(() => botSaves.clear(), 60 * 1000).unref();

// Партия с ботом идёт в браузере, поэтому клиент присылает ходы, а сервер их перепроверяет
app.post('/api/games', requireDb, express.json({ limit: '16kb' }), async (req, res) => {
  const count = (botSaves.get(req.ip) || 0) + 1;
  botSaves.set(req.ip, count);
  if (count > 10) return res.status(429).json({ error: 'Слишком много запросов' });

  const { moves, name, level, reason } = req.body || {};
  if (!Array.isArray(moves) || moves.length === 0 || moves.length > 1000 ||
      !Object.prototype.hasOwnProperty.call(BOT_NAMES, level)) {
    return res.status(400).json({ error: 'Некорректные данные партии' });
  }

  const chess = new Chess();
  for (const san of moves) {
    if (typeof san !== 'string' || san.length > 10 || !chess.move(san)) {
      return res.status(400).json({ error: 'Недопустимый ход в партии' });
    }
  }

  let outcome = boardOutcome(chess);
  if (!outcome && reason === 'resign') outcome = { reason: 'resign', winner: 'b' }; // игрок всегда белыми
  if (!outcome && reason === 'agreement') outcome = { reason: 'agreement', winner: null };
  if (!outcome) return res.status(400).json({ error: 'Партия не окончена' });

  const id = await insertGame(gameRow(chess, {
    white: cleanName(name),
    black: BOT_NAMES[level],
    control: 'none',
    ...outcome,
  }));
  if (!id) return res.status(502).json({ error: 'Не удалось сохранить партию' });
  res.status(201).json({ id });
});
const { registerAuth } = require('./auth');
registerAuth(app, io, supabase);
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Premove запущен: http://localhost:${PORT}`);
});
