'use strict';

/**
 * RoomManager - Manages live game states.
 * Simplified for Kahoot-only mode.
 */
const crypto = require('crypto');

const MAX_ROOMS = 100;
const ROOM_LOBBY_TTL_MS = 30 * 60 * 1000; // 30 minutes idle lobby (SOC-06)
const ROOM_ACTIVE_INACTIVITY_TTL_MS = 20 * 60 * 1000; // 20 minutes active inactivity (SOC-06)
const ROOM_ENDED_TTL_MS = 5 * 60 * 1000; // 5 minutes ended cleanup (SOC-07)

class RoomManager {
  constructor() {
    this.rooms = new Map();
    // SOC-09: O(1) reverse index socketId -> { roomCode, userId }
    this.socketIndex = new Map();
  }

  touchActivity(room) {
    if (room) room.lastActivityAt = Date.now();
  }

  getSocketMapping(socketId) {
    if (!socketId) return null;
    return this.socketIndex.get(String(socketId)) || null;
  }

  unregisterSocket(socketId) {
    if (!socketId) return null;
    const key = String(socketId);
    const mapping = this.socketIndex.get(key) || null;
    this.socketIndex.delete(key);
    return mapping;
  }

  async createRoom(roomCode, hostId) {
    if (this.rooms.size >= MAX_ROOMS) {
      throw new Error("Maksimal xonalar soni chegarasiga yetildi (100). Yangi xona ochishdan oldin mavjud xonalar tugashini kuting.");
    }

    const instanceId = crypto.randomUUID();
    const now = Date.now();
    const idleTimer = setTimeout(() => {
      const current = this.rooms.get(roomCode);
      if (current && current.instanceId === instanceId && current.status === 'lobby') {
        this.deleteRoom(roomCode);
      }
    }, ROOM_LOBBY_TTL_MS);
    if (idleTimer.unref) idleTimer.unref();

    const room = {
      roomCode,
      instanceId, // SOC-12: Unique generation UUID prevents stale timer collisions
      mode: 'kahoot',
      hostId,
      status: 'lobby',
      questions: [],
      currentIndex: -1, // SOC-03: Unified 0-based index (-1 before first question)
      roundSeq: 0,
      players: new Map(),
      roundParticipantIds: new Set(), // SOC-04: Round-level participant snapshot
      answeredCount: 0, // SOC-10: Incremental answer counter
      transitionedToLeaderboard: false,
      currentQuestionPayload: null,
      phaseDeadlineAt: null,
      readTimer: null,
      actionTimer: null,
      cooldownTimer: null,
      leaderboardTimer: null,
      idleTimer,
      endTimer: null,
      kahootAnswers: new Map(),
      leaderboardAcks: new Set(),
      createdAt: now,
      lastActivityAt: now,
      endedAt: null,
    };
    
    this.rooms.set(roomCode, room);
    return room;
  }

  async getRoom(roomCode) {
    return this.rooms.get(roomCode) || null;
  }

  getActiveRoomByHost(hostId) {
    if (hostId === undefined || hostId === null) return null;
    const target = String(hostId);
    for (const room of this.rooms.values()) {
      if (String(room.hostId) === target && room.status !== 'ended') {
        return room;
      }
    }
    return null;
  }

  async addPlayer(roomCode, userId, displayName, socketId) {
    const room = await this.getRoom(roomCode);
    if (!room) throw new Error("Room not found");
    
    if (!room.players.has(userId)) {
      room.players.set(userId, { 
        userId, 
        displayName, 
        socketId, 
        score: 0,
        disconnected: false,
        disconnectTimer: null
      });
    } else {
      const player = room.players.get(userId);
      if (player.socketId && String(player.socketId) !== String(socketId)) {
        this.socketIndex.delete(String(player.socketId));
      }
      if (player.disconnectTimer) {
        clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
      }
      player.disconnected = false;
      player.socketId = socketId;
      player.displayName = displayName;
    }

    if (socketId) {
      this.socketIndex.set(String(socketId), { roomCode, userId });
    }
    this.touchActivity(room);
    
    return room;
  }

  async removePlayer(roomCode, userId) {
    const room = await this.getRoom(roomCode);
    if (room) {
      const player = room.players.get(userId);
      if (player?.socketId) {
        this.socketIndex.delete(String(player.socketId));
      }
      if (player?.disconnectTimer) {
        clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
      }
      room.players.delete(userId);
      this.touchActivity(room);

      // SOC-08: Migrate host ONLY to a connected player (fallback only if all are temporarily flapping)
      if (String(room.hostId) === String(userId) && room.players.size > 0) {
        const playersArr = Array.from(room.players.values());
        const nextConnected = playersArr.find((p) => !p.disconnected) || playersArr[0];
        if (nextConnected) {
          room.hostId = nextConnected.userId;
        }
      }

      if (room.players.size === 0) {
        await this.deleteRoom(roomCode);
        return null;
      }
    }
    return room;
  }

  async deleteRoom(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room) {
      if (room.readTimer) clearTimeout(room.readTimer);
      if (room.actionTimer) clearTimeout(room.actionTimer);
      if (room.cooldownTimer) clearTimeout(room.cooldownTimer);
      if (room.leaderboardTimer) clearTimeout(room.leaderboardTimer);
      if (room.idleTimer) clearTimeout(room.idleTimer);
      if (room.endTimer) clearTimeout(room.endTimer);
      if (room.players) {
        for (const player of room.players.values()) {
          if (player?.socketId) {
            this.socketIndex.delete(String(player.socketId));
          }
          if (player?.disconnectTimer) {
            clearTimeout(player.disconnectTimer);
            player.disconnectTimer = null;
          }
        }
      }
      this.rooms.delete(roomCode);
    }
  }

  /**
   * Builds a full reconnect snapshot for `room:state` without leaking correctAnswer (SOC-02).
   */
  buildReconnectSnapshot(room, userId) {
    if (!room) return null;
    const uid = userId !== undefined && userId !== null ? String(userId) : null;
    const inActiveRound = room.status === 'reading' || room.status === 'action';
    return {
      roomCode: room.roomCode,
      instanceId: room.instanceId,
      mode: room.mode || 'kahoot',
      hostId: room.hostId,
      status: room.status,
      currentIndex: room.currentIndex,
      totalQuestions: Array.isArray(room.questions) ? room.questions.length : 0,
      players: this.serializePlayers(room),
      phaseDeadlineAt: room.phaseDeadlineAt || null,
      hasAnswered: Boolean(uid && room.kahootAnswers && room.kahootAnswers.has(uid)),
      ...(inActiveRound && room.currentQuestionPayload
        ? { currentQuestion: room.currentQuestionPayload }
        : {}),
      ...(room.status === 'leaderboard'
        ? { correctAnswer: room.currentAnswer, explanation: room.currentExplanation }
        : {}),
    };
  }

  /**
   * Safe serialization of players for Socket.IO emits without circular refs or timer leaks
   */
  serializePlayers(room) {
    if (!room || !room.players) return [];
    return Array.from(room.players.values()).map(p => {
      const uid = String(p.userId || p.id);
      const hasAnswered = Boolean(room.kahootAnswers && room.kahootAnswers.has(uid));
      return {
        userId: p.userId || p.id,
        id: p.id || p.userId,
        displayName: p.displayName || p.name || 'Player',
        name: p.name || p.displayName || 'Player',
        score: p.score || 0,
        streak: p.streak || 0,
        isReady: !!p.isReady,
        answered: hasAnswered || !!p.answered,
        connected: !p.disconnected,
        disconnected: !!p.disconnected,
      };
    });
  }

  /**
   * Unified room lifecycle cleanup (SOC-06, SOC-07):
   * - Ended rooms: delete immediately if no endedAt (legacy/test), else after 5m ROOM_ENDED_TTL_MS
   * - Lobby rooms: delete after 30m idle or 5m with 0 players
   * - Active rooms: delete ONLY after 20m inactivity (never by createdAt during an active game!)
   */
  cleanupDeadRooms(now = Date.now()) {
    for (const [roomCode, room] of this.rooms.entries()) {
      const age = now - (room.createdAt || 0);
      const idleMs = now - (room.lastActivityAt || room.createdAt || 0);
      const isEnded = room.status === 'ended';
      const noPlayers = !room.players || room.players.size === 0;

      if (isEnded) {
        if (!room.endedAt || (now - room.endedAt) >= ROOM_ENDED_TTL_MS) {
          this.deleteRoom(roomCode);
        }
      } else if (room.status === 'lobby') {
        if (idleMs > ROOM_LOBBY_TTL_MS || (noPlayers && age > 5 * 60 * 1000)) {
          this.deleteRoom(roomCode);
        }
      } else if (idleMs > ROOM_ACTIVE_INACTIVITY_TTL_MS) {
        this.deleteRoom(roomCode);
      }
    }
  }
}

const defaultRoomManager = new RoomManager();
defaultRoomManager.serializePlayers = defaultRoomManager.serializePlayers.bind(defaultRoomManager);
module.exports = defaultRoomManager;
module.exports.RoomManager = RoomManager;
