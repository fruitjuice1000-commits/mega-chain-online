const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// =========================================================
// Room Management (Max 4 Players per Room)
// =========================================================
const rooms = new Map(); // code -> room

function generateRoomCode() {
  for (let i = 0; i < 50; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-4);
}

function sanitizeName(name) {
  const s = String(name || '').trim().slice(0, 12);
  return s || 'Player';
}

function normalizeBoardSize(v) {
  if (v === '8x16' || v === '14x28') return v;
  return '12x24';
}

function normalizePieceMode(v) {
  return v === '2cell' ? '2cell' : '4cell';
}

function serializeRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    boardSize: room.boardSize,
    pieceMode: room.pieceMode,
    status: room.status, // 'lobby' | 'playing' | 'finished'
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      slot: p.slot,
      alive: p.alive,
      rank: p.rank,
      score: p.score,
      incomingGarbage: p.incomingGarbage,
    })),
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit('room_update', serializeRoom(room));
}

function checkMatchEnd(room) {
  if (room.status !== 'playing') return;
  const alive = room.players.filter((p) => p.alive);
  if (alive.length <= 1) {
    if (alive.length === 1) {
      alive[0].rank = 1;
    }
    room.status = 'finished';
    const standings = [...room.players]
      .sort((a, b) => (a.rank || 99) - (b.rank || 99))
      .map((p) => ({
        id: p.id,
        name: p.name,
        rank: p.rank || 1,
        score: p.score,
      }));
    io.to(room.code).emit('match_finished', {
      standings,
      winner: alive[0] ? { id: alive[0].id, name: alive[0].name } : null,
    });
    broadcastRoom(room);
  }
}

function eliminatePlayer(room, player) {
  if (!player || !player.alive || room.status !== 'playing') return;
  player.alive = false;
  const aliveRemaining = room.players.filter((p) => p.alive).length;
  player.rank = aliveRemaining + 1;
  io.to(room.code).emit('player_ko', {
    playerId: player.id,
    name: player.name,
    rank: player.rank,
  });
  broadcastRoom(room);
  checkMatchEnd(room);
}

io.on('connection', (socket) => {
  let currentRoomCode = null;

  function leaveCurrentRoom() {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    socket.leave(currentRoomCode);
    currentRoomCode = null;
    if (!room) return;

    const idx = room.players.findIndex((p) => p.id === socket.id);
    if (idx === -1) return;
    const leaving = room.players[idx];

    if (room.status === 'playing' && leaving.alive) {
      eliminatePlayer(room, leaving);
    }

    room.players.splice(idx, 1);

    if (room.players.length === 0) {
      rooms.delete(room.code);
      return;
    }

    // Reassign slots in lobby
    if (room.status === 'lobby') {
      room.players.forEach((p, i) => {
        p.slot = i;
      });
    }

    // Transfer host if needed
    if (room.hostId === socket.id) {
      room.hostId = room.players[0].id;
    }
    broadcastRoom(room);
  }

  // Create room
  socket.on('create_room', ({ name, boardSize, pieceMode } = {}, cb) => {
    leaveCurrentRoom();
    const code = generateRoomCode();
    const size = normalizeBoardSize(boardSize);
    const pMode = normalizePieceMode(pieceMode);
    const room = {
      code,
      hostId: socket.id,
      boardSize: size,
      pieceMode: pMode,
      status: 'lobby',
      players: [
        {
          id: socket.id,
          name: sanitizeName(name),
          slot: 0,
          alive: true,
          rank: null,
          score: 0,
          incomingGarbage: 0,
        },
      ],
    };
    rooms.set(code, room);
    currentRoomCode = code;
    socket.join(code);
    if (typeof cb === 'function') cb({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  // Join room
  socket.on('join_room', ({ code, name } = {}, cb) => {
    const cleanCode = String(code || '').trim();
    const room = rooms.get(cleanCode);
    if (!room) {
      if (typeof cb === 'function') cb({ ok: false, error: 'ルームが見つかりません。コードを確認してください。' });
      return;
    }
    if (room.status === 'playing') {
      if (typeof cb === 'function') cb({ ok: false, error: 'このルームは対戦中です。終了後に参加できます。' });
      return;
    }
    if (room.players.length >= 4) {
      if (typeof cb === 'function') cb({ ok: false, error: 'ルームが満員です（最大4人）。' });
      return;
    }

    leaveCurrentRoom();
    const player = {
      id: socket.id,
      name: sanitizeName(name),
      slot: room.players.length,
      alive: true,
      rank: null,
      score: 0,
      incomingGarbage: 0,
    };
    room.players.push(player);
    currentRoomCode = cleanCode;
    socket.join(cleanCode);
    if (typeof cb === 'function') cb({ ok: true, room: serializeRoom(room) });
    broadcastRoom(room);
  });

  // Host updates board size in lobby
  socket.on('set_board_size', ({ boardSize } = {}) => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.hostId !== socket.id || room.status === 'playing') return;
    room.boardSize = normalizeBoardSize(boardSize);
    broadcastRoom(room);
  });

  // Host updates piece mode (4cell / 2cell) in lobby
  socket.on('set_piece_mode', ({ pieceMode } = {}) => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.hostId !== socket.id || room.status === 'playing') return;
    room.pieceMode = normalizePieceMode(pieceMode);
    broadcastRoom(room);
  });

  // Host starts match (2..4 players)
  socket.on('start_match', (_payload, cb) => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.hostId !== socket.id) {
      if (typeof cb === 'function') cb({ ok: false, error: 'ホストのみ開始できます。' });
      return;
    }
    if (room.players.length < 2) {
      if (typeof cb === 'function') cb({ ok: false, error: '2人以上揃うと開始できます。' });
      return;
    }

    room.status = 'playing';
    room.players.forEach((p, idx) => {
      p.slot = idx;
      p.alive = true;
      p.rank = null;
      p.score = 0;
      p.incomingGarbage = 0;
    });

    const seed = Math.floor(Math.random() * 1e9);
    io.to(room.code).emit('match_started', {
      room: serializeRoom(room),
      boardSize: room.boardSize,
      pieceMode: room.pieceMode,
      seed,
    });
    if (typeof cb === 'function') cb({ ok: true });
  });

  // Return to lobby for rematch
  socket.on('return_lobby', () => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.hostId !== socket.id) return;
    room.status = 'lobby';
    room.players.forEach((p, idx) => {
      p.slot = idx;
      p.alive = true;
      p.rank = null;
      p.score = 0;
      p.incomingGarbage = 0;
    });
    broadcastRoom(room);
  });

  // Board snapshot relay (lightweight grid + score + incoming)
  socket.on('board_state', (snapshot) => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.status !== 'playing') return;
    const player = room.players.find((p) => p.id === socket.id);
    if (!player) return;
    if (typeof snapshot?.score === 'number') player.score = snapshot.score;
    if (typeof snapshot?.incomingGarbage === 'number') player.incomingGarbage = snapshot.incomingGarbage;

    socket.to(room.code).emit('peer_board', {
      playerId: socket.id,
      snapshot,
    });
  });

  // Garbage attack: split equally among all OTHER alive players (remainder discarded!)
  socket.on('send_garbage', ({ amount, chain, hasMega } = {}) => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.status !== 'playing') return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (!sender || !sender.alive) return;

    const total = Math.max(0, Math.floor(Number(amount) || 0));
    if (total <= 0) return;

    const aliveTargets = room.players.filter((p) => p.id !== socket.id && p.alive);
    if (aliveTargets.length === 0) return;

    // 均等割り・余りは消滅
    const perTarget = Math.floor(total / aliveTargets.length);
    if (perTarget <= 0) return;

    for (const target of aliveTargets) {
      io.to(target.id).emit('receive_garbage', {
        fromId: sender.id,
        fromName: sender.name,
        amount: perTarget,
        chain: Number(chain) || 1,
        hasMega: Boolean(hasMega),
      });
    }

    io.to(room.code).emit('garbage_event', {
      fromId: sender.id,
      fromName: sender.name,
      total,
      perTarget,
      targetCount: aliveTargets.length,
      chain: Number(chain) || 1,
      hasMega: Boolean(hasMega),
    });
  });

  // Player K.O.
  socket.on('player_ko', () => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room) return;
    const player = room.players.find((p) => p.id === socket.id);
    eliminatePlayer(room, player);
  });

  socket.on('leave_room', () => {
    leaveCurrentRoom();
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`MEGA CHAIN Online Server listening on http://localhost:${PORT}`);
});
