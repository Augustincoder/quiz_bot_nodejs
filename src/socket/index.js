'use strict';

const { Server } = require("socket.io");
const { z } = require("zod");
const { socketAuthMiddleware } = require("./auth");
const roomManager = require("./roomManager");
const { isPostgresAvailable, query: pgQuery } = require("../lib/postgres");
const { advanceQuestion, showLeaderboard } = require('./gameLoop');
const logger = require('../core/logger');

let io;

const RoomCodeStringSchema = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,32}$/);
const RoomCodePayloadSchema = z.object({
  roomCode: RoomCodeStringSchema,
}).passthrough();
const RoomJoinPayloadSchema = z.object({
  roomCode: RoomCodeStringSchema,
  displayName: z.string().max(100).optional(),
}).passthrough();
const AnswerSubmitPayloadSchema = z.object({
  roomCode: RoomCodeStringSchema,
  answerIndex: z.coerce.number().int().min(0).max(10),
}).passthrough();

function isValidRoomCode(code) {
  return RoomCodeStringSchema.safeParse(code).success;
}

/**
 * Creates a sliding-window per-socket event rate limiter (max 15 events / 5s).
 */
function createSocketRateLimiter(maxEvents = 15, windowMs = 5000) {
  const timestamps = [];
  return function allowSocketEvent(now = Date.now()) {
    const cutoff = now - windowMs;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= maxEvents) {
      return false;
    }
    timestamps.push(now);
    return true;
  };
}

function initSocket(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: process.env.FRONTEND_URL || (process.env.NODE_ENV === 'production' ? false : "*"),
      methods: ["GET", "POST"]
    }
  });

  io.use(socketAuthMiddleware);

  io.on("connection", (socket) => {
    const userId = String(socket.user?.id);
    const displayName = socket.user?.first_name || socket.user?.id || "Player";
    const allowEvent = createSocketRateLimiter(15, 5000);
    
    console.log(`🔌 Socket connected: ${socket.id} (User: ${userId})`);

    // --- Room Management ---
    socket.on("room:create", async (rawPayload = {}) => {
      try {
        if (!allowEvent()) {
          return socket.emit("room:error", { code: 429, message: "Juda ko'p so'rov yuborildi. Biroz kuting." });
        }
        const parsed = RoomCodePayloadSchema.safeParse(rawPayload);
        if (!parsed.success) {
          return socket.emit("room:error", { code: 400, message: "Noto'g'ri xona kodi (Invalid room code)" });
        }
        const { roomCode } = parsed.data;
        const activeHostRoom = roomManager.getActiveRoomByHost(userId);
        if (activeHostRoom) {
          return socket.emit("room:error", { code: 429, message: "Sizda allaqachon faol xona mavjud" });
        }
        let room = await roomManager.getRoom(roomCode);
        if (room) {
          return socket.emit("room:error", { code: 409, message: "Bu xona kodi allaqachon mavjud" });
        }
        room = await roomManager.createRoom(roomCode, userId, 'kahoot');
        // SOC-01: Explicitly register host as a joined player in the room
        await roomManager.addPlayer(roomCode, userId, displayName, socket.id);
        socket.join(roomCode);
        console.log(`[room:create] Kahoot Room ${roomCode} created by ${userId}.`);
        socket.emit("room:created", {
          roomCode,
          instanceId: room?.instanceId,
          mode: room?.mode || 'kahoot',
          hostId: room?.hostId || userId,
        });
      } catch (error) {
        socket.emit("room:error", { code: 500, message: error.message });
      }
    });

    socket.on("room:join", async (rawPayload = {}) => {
      if (!allowEvent()) {
        return socket.emit("room:error", { code: 429, message: "Juda ko'p so'rov yuborildi. Biroz kuting." });
      }
      const parsed = RoomJoinPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        return socket.emit("room:error", { code: 400, message: "Noto'g'ri xona kodi (Invalid room code)" });
      }
      const { roomCode, displayName: reqDisplayName } = parsed.data;
      const idToJoin = userId;
      const cleanName = (reqDisplayName && typeof reqDisplayName === 'string')
        ? reqDisplayName.trim().substring(0, 30)
        : displayName;
      
      try {
        const room = await roomManager.getRoom(roomCode);
        if (!room) return socket.emit("room:error", { code: 404, message: "Room not found" });

        const existingPlayer = room.players.get(idToJoin);
        const wasReconnecting = existingPlayer && existingPlayer.disconnected;

        await roomManager.addPlayer(roomCode, idToJoin, cleanName, socket.id);
        socket.join(roomCode);

        // SOC-02: Send full reconnect snapshot without leaking correctAnswer
        socket.emit("room:state", roomManager.buildReconnectSnapshot(room, idToJoin));

        if (wasReconnecting) {
          io.to(roomCode).emit("room:player_reconnected", {
            userId: idToJoin,
            players: roomManager.serializePlayers(room)
          });
        } else {
          io.to(roomCode).emit("room:player_joined", {
            players: roomManager.serializePlayers(room)
          });
        }
      } catch (error) {
        socket.emit("room:error", { code: 500, message: error.message });
      }
    });

    socket.on("room:start", async (rawPayload = {}) => {
      try {
        if (!allowEvent()) {
          return socket.emit("room:error", { code: 429, message: "Juda ko'p so'rov yuborildi. Biroz kuting." });
        }
        const parsed = RoomCodePayloadSchema.safeParse(rawPayload);
        if (!parsed.success) {
          return socket.emit("room:error", { code: 400, message: "Noto'g'ri xona kodi (Invalid room code)" });
        }
        const { roomCode } = parsed.data;
        const room = await roomManager.getRoom(roomCode);
        if (!room) return socket.emit("room:error", { code: 404, message: "Room not found" });

        if (room.hostId && String(room.hostId) !== userId) {
          return socket.emit("room:error", { code: 403, message: "Faqat xona egasi o'yinni boshlay oladi" });
        }

        if (room.status !== 'lobby') {
          return socket.emit("room:error", { code: 400, message: "O'yin allaqachon boshlangan yoki tugatilgan" });
        }

        room.status = 'starting';
        if (room.idleTimer) {
          clearTimeout(room.idleTimer);
          room.idleTimer = null;
        }

        let questions = [];

        if (isPostgresAvailable()) {
          try {
            // PERF-009: Bounded ID sampling instead of ORDER BY RANDOM() full table sort
            const idRes = await pgQuery('SELECT id FROM kahoot_questions LIMIT 5000');
            const ids = (idRes.rows || []).map((r) => r.id).filter((id) => id !== undefined && id !== null);
            if (ids.length > 0) {
              for (let i = ids.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                const tmp = ids[i];
                ids[i] = ids[j];
                ids[j] = tmp;
              }
              const sampledIds = ids.slice(0, 30);
              const pgRes = await pgQuery('SELECT * FROM kahoot_questions WHERE id = ANY($1::bigint[])', [sampledIds]);
              questions = pgRes.rows || [];
            }
          } catch (pgErr) {
            logger.warn('kahoot_questions Postgres query error:', { error: pgErr.message });
          }
        }

        if (!questions || questions.length === 0) {
          room.status = 'lobby';
          return socket.emit("room:error", { code: 404, message: "Kahoot uchun savollar topilmadi" });
        }
        
        const flatQuestions = questions.flatMap(row => {
          let opts = row.options;
          if (typeof opts === 'string') {
            try { opts = JSON.parse(opts); } catch { opts = []; }
          }
          if (Array.isArray(row.questions)) {
            return row.questions.map(q => ({ ...q, topic: row.title || row.topic || 'Umumiy' }));
          }
          return [{
            ...row,
            title: row.title || row.question || '',
            question: row.title || row.question || '',
            options: opts || [],
            correct_index: row.correct_index ?? 0,
            time_limit: row.time_limit || 30
          }];
        });

        if (!flatQuestions.length) {
          room.status = 'lobby';
          return socket.emit("room:error", { code: 404, message: "Kahoot uchun yaroqli savollar topilmadi" });
        }

        room.questions = flatQuestions;
        room.currentIndex = -1; // SOC-03: 0-based (-1 before first advanceQuestion -> index 0)
        room.lastActivityAt = Date.now();
        
        console.log(`[room:start] Room ${roomCode}: Loaded ${room.questions.length} Kahoot questions.`);
        advanceQuestion(roomCode);
      } catch (error) {
        socket.emit("room:error", { code: 500, message: error.message });
      }
    });

    // --- Kahoot Game Logic ---
    socket.on("kahoot:answer_submit", async (rawPayload = {}) => {
        if (!allowEvent()) {
          return socket.emit("room:error", { code: 429, message: "Juda ko'p so'rov yuborildi. Biroz kuting." });
        }
        const parsed = AnswerSubmitPayloadSchema.safeParse(rawPayload);
        if (!parsed.success) return;
        const { roomCode, answerIndex: parsedIdx } = parsed.data;
        // Synchronous lookup from in-memory Map (Bug 39 fix: zero async tick delay)
        const room = roomManager.rooms?.get(roomCode);
        if (!room || room.status !== 'action') return;
        if (!room.players.has(userId)) return;

        // Atomic synchronous guard against double-submit (Bug 39 fix)
        if (room.kahootAnswers.has(userId)) return;
        room.kahootAnswers.set(userId, parsedIdx);
        room.answeredCount = (room.answeredCount || 0) + 1;
        room.lastActivityAt = Date.now();

        if (String(parsedIdx) === String(room.currentAnswer)) {
            const player = room.players.get(userId);
            if (player) player.score += 10;
        }

        // SOC-04 & SOC-10: Incremental check against round-level participant snapshot
        const targetCount = (room.roundParticipantIds && room.roundParticipantIds.size > 0)
          ? room.roundParticipantIds.size
          : Math.max(1, room.players.size);
        if (room.answeredCount >= targetCount) {
            showLeaderboard(roomCode, room);
        }
    });
    
    socket.on("game:leaderboard_ack", async (rawPayload = {}) => {
      if (!allowEvent()) {
        return socket.emit("room:error", { code: 429, message: "Juda ko'p so'rov yuborildi. Biroz kuting." });
      }
      const parsed = RoomCodePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) return;
      const { roomCode } = parsed.data;
      const room = await roomManager.getRoom(roomCode);
      if (!room || room.status !== 'leaderboard') return;
      
      // Use authenticated socket userId instead of untrusted client payload ackId
      room.leaderboardAcks = room.leaderboardAcks || new Set();
      room.leaderboardAcks.add(userId);
      
      const activePlayersCount = Array.from(room.players.values()).filter(p => !p.disconnected).length;
      const targetCount = activePlayersCount > 0 ? activePlayersCount : room.players.size;

      if (room.leaderboardAcks.size >= targetCount && room.status === 'leaderboard') {
         room.status = 'advancing'; // SOC-05: prevent double advance
         if (room.leaderboardTimer) {
           clearTimeout(room.leaderboardTimer);
           room.leaderboardTimer = null;
         }
         advanceQuestion(roomCode);
      }
    });

    socket.on("disconnect", async () => {
      console.log(`🔴 Socket disconnected: ${socket.id} (User: ${userId})`);
      // SOC-09: O(1) reverse lookup instead of scanning every room
      const mapping = roomManager.unregisterSocket(socket.id);
      if (!mapping) return;
      const room = roomManager.rooms.get(mapping.roomCode);
      if (!room) return;
      const player = room.players.get(mapping.userId);
      if (!player || player.socketId !== socket.id) return;

      const expectedInstanceId = room.instanceId;
      player.disconnected = true;
      player.disconnectedAt = Date.now();
      if (player.disconnectTimer) {
        clearTimeout(player.disconnectTimer);
      }

      // 10-second grace period for network flap / socket reconnection
      player.disconnectTimer = setTimeout(async () => {
        const currentRoom = await roomManager.getRoom(mapping.roomCode);
        if (!currentRoom || currentRoom.instanceId !== expectedInstanceId) return;
        const p = currentRoom.players.get(mapping.userId);
        if (p && p.disconnected) {
          console.log(`⏱️ Grace period expired for User ${mapping.userId} in Room ${mapping.roomCode}. Removing player.`);
          const oldHostId = currentRoom.hostId;
          await roomManager.removePlayer(mapping.roomCode, mapping.userId);
          const updatedRoom = await roomManager.getRoom(mapping.roomCode);
          if (updatedRoom && updatedRoom.hostId !== oldHostId) {
            io.to(mapping.roomCode).emit("room:host_changed", {
              hostId: updatedRoom.hostId,
            });
          }
          io.to(mapping.roomCode).emit("room:player_left", {
            players: updatedRoom ? roomManager.serializePlayers(updatedRoom) : []
          });
        }
      }, 10000);
      if (player.disconnectTimer.unref) player.disconnectTimer.unref();

      io.to(mapping.roomCode).emit("room:player_disconnected", {
        userId: mapping.userId,
        players: roomManager.serializePlayers(room)
      });
    });
  });

  return io;
}

function getIo() {
  if (!io) throw new Error("Socket.io not initialized!");
  return io;
}

module.exports = { initSocket, getIo, createSocketRateLimiter };


