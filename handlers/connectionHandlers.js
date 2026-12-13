const { hashPassword, verifyPassword } = require('../utils/auth');
const { MAX_PLAYERS, BAD_WORD_REGEX, SERVER_WELCOME_NEW, SERVER_WELCOME_RETURNING } = require('../utils/gameConfig');
const { chunkCoordsFromPos, isValidPos, moveSocketToChunkRoom, socketChunkRooms } = require('../utils/chunkRooms');
const { sanitizePlayerForClient, ensureCompleteStats, snapshotPlayersForBroadcast, savePlayerSnapshot, deletePlayerSnapshotByName, getSavedPlayers, queueWorldSave } = require('../utils/playerUtils');
const { PERMA_DEATH_ENABLED, BASE_STATS } = require('../utils/gameConfig');
const { logger } = require('../utils/logger');
const udp = require('../utils/udpTransport');
const { pruneDisconnectedPlayers } = require('../utils/playerSessions');

let kills_deaths = {};
const KILLS_DEATHS_MAX_ENTRIES = 500;

function getKillsDeaths() { return kills_deaths; }
function setKillsDeaths(kd) { kills_deaths = kd; }

function register(socket, ctx) {
  const { io, players, teams, udpReady, countdown, timerEndAt, TIMER_DISABLED } = ctx;
  const broadcast = ctx.broadcast;
  const savedPlayersByName = getSavedPlayers();
  let isReturningPlayer = false;

  // Private, authenticated load response. Never broadcast inventory or credentials.
  const playerLoadSnapshot = (player) => ({
    hasOldItems: isReturningPlayer,
    name: player.name, race: player.race, color: player.color,
    pos: player.pos, statBlock: player.statBlock, invBlock: player.invBlock,
    teamId: player.teamId, maxDirtInv: player.maxDirtInv,
    movesSlots: player.movesSlots,
  });

  // ── Socket-level rate limiting ──
  const RATE_LIMIT_EXEMPT = new Set([
    'app_ping', 'new_player', 'player_reconnected', 'player_leave',
    'disconnect', 'set_password', 'get_chunk', 'request_my_items',
    'get_teams', 'get_portals', 'save_player_state',
  ]);
  const socketRateLimit = { count: 0, lastReset: Date.now(), MAX_PER_SEC: 200, warned: false };
  socket.use((packet, next) => {
    const eventName = packet[0];
    if (RATE_LIMIT_EXEMPT.has(eventName)) return next();
    const now = Date.now();
    if (now - socketRateLimit.lastReset > 1000) {
      socketRateLimit.count = 0;
      socketRateLimit.lastReset = now;
      socketRateLimit.warned = false;
    }
    socketRateLimit.count++;
    if (socketRateLimit.count > socketRateLimit.MAX_PER_SEC) {
      if (!socketRateLimit.warned) {
        console.warn(`[RateLimit] Socket ${socket.id} exceeded ${socketRateLimit.MAX_PER_SEC} events/sec`);
        socketRateLimit.warned = true;
      }
      return;
    }
    next();
  });

  // Enforce max players
  pruneDisconnectedPlayers(io, players);
  const currentPlayers = Object.keys(players).length;
  if (currentPlayers >= MAX_PLAYERS) {
    io.to(socket.id).emit('SERVER_FULL', {
      message: 'Server is full. Please try again later.',
      current: currentPlayers,
      max: MAX_PLAYERS,
    });
    setTimeout(() => socket.disconnect(true), 100);
    return false; // signal: don't register further handlers
  }

  console.log('New connection: ' + socket.id);
  try { logger.info('Client connected', { id: socket.id }); } catch {}
  io.to(socket.id).emit('YOUR_ID', { id: socket.id });
  io.to(socket.id).emit('OLD_DATA', { players: snapshotPlayersForBroadcast(players) });

  if (udpReady) {
    io.to(socket.id).emit('UDP_TOKEN', { token: udp.generateUdpToken(socket.id) });
  }

  if (TIMER_DISABLED) {
    io.to(socket.id).emit('sync_time', { disabled: true });
  } else {
    const minutes = Math.floor(countdown / 60);
    const seconds = countdown % 60;
    io.to(socket.id).emit('sync_time', { minutes, seconds, totalSeconds: countdown, endsAt: timerEndAt });
  }

  // ── App-level heartbeat ──
  socket.on('app_ping', (data) => {
    socket.emit('app_pong', data);
    if (data && data.t) {
      console.log(`[Heartbeat] Ping from ${socket.id}, latency: ${Date.now() - data.t}ms`);
    }
  });

  // ── new_player ──
  socket.on('new_player', (data = {}, ack) => {
    const reply = (payload) => { if (typeof ack === 'function') ack(payload); };
    pruneDisconnectedPlayers(io, players);
    const nowPlayers = Object.keys(players).length;
    if (nowPlayers >= MAX_PLAYERS) {
      io.to(socket.id).emit('SERVER_FULL', {
        message: 'Server is full. Please try again later.',
        current: nowPlayers, max: MAX_PLAYERS,
      });
      setTimeout(() => socket.disconnect(true), 100);
      reply({ ok: false, code: 'FULL' });
      return;
    }

    if (!data.name || typeof data.name !== 'string') {
      reply({ ok: false, code: 'INVALID_NAME', message: 'Name is required.' });
      return;
    }

    const originalName = data.name.trim();
    let name = originalName;
    if (BAD_WORD_REGEX.test(name)) {
      name = 'Player' + Math.random().toString(16).slice(2, 6);
    }

    const liveConflict = Object.values(players).some((player) => player && player.name === name);
    if (liveConflict) {
      reply({ ok: false, code: 'NAME_IN_USE', message: 'That name is already in use.' });
      return;
    }

    const incomingPassword = typeof data.password === 'string' ? data.password : '';
    delete data.password;

    data.name = name;
    data.kills = 0;
    data.deaths = 0;
    data.holding = data.holding || { w: false, a: false, s: false, d: false };

    const snap = savedPlayersByName[name];
    const snapHasPassword = !!snap?.passwordHash;
    let passwordHashToPersist = snap?.passwordHash || null;

    if (snapHasPassword) {
      if (!incomingPassword) {
        reply({ ok: false, code: 'PASSWORD_REQUIRED', message: 'Password required for this player.' });
        return;
      }
      if (!verifyPassword(incomingPassword, snap.passwordHash)) {
        reply({ ok: false, code: 'BAD_PASSWORD', message: 'Incorrect password.' });
        return;
      }
    } else if (incomingPassword) {
      passwordHashToPersist = hashPassword(incomingPassword);
    }

    if (snap) {
      console.log(`[Spawn] Restoring saved data for "${name}" into server player object`);
      // Race 0 was stored as null by older versions; recover it from the stats.
      const namedRace = BASE_STATS.findIndex(base => base.name === snap.statBlock?.stats?.name);
      const savedRace = [snap.race, snap.statBlock?.race, namedRace]
        .find(race => Number.isInteger(race) && BASE_STATS[race]);
      data.race = savedRace ?? data.race;
      data.color = snap.color ?? data.color;
      data.invBlock = snap.invBlock ? JSON.parse(JSON.stringify(snap.invBlock)) : null;
      const moves = snap.movesSlots ?? snap.invBlock?.movesSlots;
      if (Array.isArray(moves)) data.movesSlots = moves.slice(0, 10);
      if (snap.statBlock) {
        data.statBlock = JSON.parse(JSON.stringify(snap.statBlock));
        data.statBlock.race = data.race;
        data.statBlock.stats = ensureCompleteStats(data.statBlock.stats || {}, data.race, data.statBlock.level);
        if (!Number.isFinite(data.statBlock.xpNeeded) || data.statBlock.xpNeeded <= 0) {
          const levels = Math.max(0, (data.statBlock.level || 1) - 1);
          data.statBlock.xpNeeded = 10 + 10 * levels + 2 * levels * levels;
        }
      }
      if (snap.pos && snap.pos.x != null && snap.pos.y != null) {
        data.pos = { x: snap.pos.x, y: snap.pos.y };
      }
      if (snap.teamId) {
        data.teamId = snap.teamId;
        if (teams[snap.teamId] && teams[snap.teamId].color) {
          data.color = teams[snap.teamId].color;
        }
      }
      if (Number.isFinite(snap.maxDirtInv)) {
        data.maxDirtInv = snap.maxDirtInv;
      }
    }

    data.passwordHash = passwordHashToPersist || null;
    data.id = socket.id;
    if (!Number.isFinite(data.maxDirtInv)) data.maxDirtInv = 600;
    players[data.id] = data;

    const spawnCoords = chunkCoordsFromPos(data.pos);
    if (spawnCoords) moveSocketToChunkRoom(socket, spawnCoords);

    const broadcastPlayer = sanitizePlayerForClient(data);
    socket.broadcast.emit('NEW_PLAYER', broadcastPlayer);
    io.emit('TEAMS_UPDATE', { teams });

    try { logger.info('Player joined', { id: data.id, name: data.name }); } catch {}

    const isReturning = !!snap;
    isReturningPlayer = isReturning;
    io.emit('NEW_CHAT_MESSAGE', {
      message: `${isReturning ? SERVER_WELCOME_RETURNING : SERVER_WELCOME_NEW} ${data.name}`,
      x: 0, y: 0, user: 'SERVER',
    });

    reply({ ok: true, id: socket.id, isReturning, hasPassword: !!passwordHashToPersist,
      playerSnapshot: playerLoadSnapshot(data) });
  });

  // ── request_my_items ──
  socket.on('request_my_items', () => {
    const player = players[socket.id];
    if (!player) return;
    // Compatibility with older clients: read the already restored live state.
    // Replaying a saved snapshot here used to roll back intervening updates.
    io.to(socket.id).emit('receive_my_items', playerLoadSnapshot(player));
  });

  // ── set_password ──
  socket.on('set_password', (data = {}, ack) => {
    const reply = (payload) => { if (typeof ack === 'function') ack(payload); };
    const p = players[socket.id];
    if (!p || !p.name) {
      reply({ ok: false, message: 'Player not logged in.' });
      return;
    }

    const newPass = typeof data.password === 'string' ? data.password : '';
    let hashed = null;
    if (newPass) {
      hashed = hashPassword(newPass);
      if (!hashed) {
        reply({ ok: false, message: 'Unable to set password.' });
        return;
      }
    }

    p.passwordHash = hashed;
    const existingSnap = savedPlayersByName[p.name] || {};
    savedPlayersByName[p.name] = {
      ...existingSnap,
      name: p.name,
      passwordHash: hashed,
    };
    const { schedulePlayerSnapshotPersist } = require('../utils/playerUtils');
    schedulePlayerSnapshotPersist(p.name);

    reply({ ok: true, hasPassword: !!hashed });
  });

  // ── player_reconnected ──
  socket.on('player_reconnected', (data) => {
    if (!data || !data.player) return;
    const incoming = { ...data.player, id: socket.id };
    if (!isValidPos(incoming.pos)) {
      incoming.pos = players[incoming.id]?.pos || { x: 0, y: 0 };
    }

    // Retrieve existing server-side player or saved snapshot to preserve authoritative data
    const oldPlayer = (data.oldID && players[data.oldID]) ? players[data.oldID] : null;
    const savedSnap = incoming.name ? savedPlayersByName[incoming.name] : null;

    if (data.oldID && data.oldID !== incoming.id) {
      delete players[data.oldID];
      socketChunkRooms.delete(data.oldID);
    }

    // Build a sanitized player object — only trust safe fields from the client
    const sanitized = {
      id: incoming.id,
      name: incoming.name,
      pos: incoming.pos,
      race: incoming.race ?? oldPlayer?.race ?? savedSnap?.race ?? null,
      color: incoming.color ?? oldPlayer?.color ?? 0,
      holding: incoming.holding || { w: false, a: false, s: false, d: false },
      // Server-authoritative fields — never trust from client
      kills: 0,
      deaths: 0,
      statBlock: oldPlayer?.statBlock ?? (savedSnap?.statBlock ? JSON.parse(JSON.stringify(savedSnap.statBlock)) : incoming.statBlock ?? null),
      invBlock: oldPlayer?.invBlock ?? (savedSnap?.invBlock ? JSON.parse(JSON.stringify(savedSnap.invBlock)) : null),
      passwordHash: oldPlayer?.passwordHash ?? savedSnap?.passwordHash ?? null,
      teamId: oldPlayer?.teamId ?? savedSnap?.teamId ?? null,
      maxDirtInv: oldPlayer?.maxDirtInv ?? (Number.isFinite(savedSnap?.maxDirtInv) ? savedSnap.maxDirtInv : 600),
      isDead: oldPlayer?.isDead ?? false,
    };

    // Saved snapshots (or the client) may carry a statBlock without stats; rebuild them
    if (sanitized.statBlock) {
      sanitized.statBlock = { ...sanitized.statBlock };
      sanitized.statBlock.stats = ensureCompleteStats(sanitized.statBlock.stats || {}, sanitized.race, sanitized.statBlock.level);
    }

    players[incoming.id] = sanitized;

    if (kills_deaths[data.oldID] != undefined) {
      players[incoming.id].kills = kills_deaths[data.oldID].kills;
      players[incoming.id].deaths = kills_deaths[data.oldID].deaths;
      delete kills_deaths[data.oldID];
    }

    const coords = chunkCoordsFromPos(players[incoming.id].pos);
    moveSocketToChunkRoom(socket, coords);

    socket.broadcast.emit('NEW_PLAYER', sanitizePlayerForClient(players[incoming.id]));
    socket.broadcast.emit('PLAYERS_CHECK', { ids: Object.keys(players) });
    io.emit('TEAMS_UPDATE', { teams });
  });

  // ── player_leave ──
  socket.on('player_leave', (data) => {
    try { logger.info('Player leaving', { id: socket.id, playerName: data.playerName }); } catch {}
    console.log(`[LEAVE] Player "${data.playerName}" (${socket.id}) is leaving`);

    if (players[socket.id] != undefined) {
      const p = players[socket.id];
      if (p && p.name) {
        const ok = savePlayerSnapshot(p);
        console.log(ok ? `[SAVE] ✓ Snapshot saved for "${p.name}"` : `[SAVE] ✗ Snapshot failed for "${p.name}"`);
      }
      players[socket.id] = [];
      delete players[socket.id];
    }

    io.emit('PLAYERS_CHECK', { ids: Object.keys(players) });
  });

  // ── disconnect ──
  socket.on('disconnect', (reason) => {
    try { logger.info('Client disconnected', { id: socket.id, reason }); } catch {}
    console.log(socket.id + ' disconnected (reason: ' + reason + ')');

    // Capture player name before deletion so the goodbye message is correct
    const disconnectedPlayer = players[socket.id];
    const playerName = (disconnectedPlayer && disconnectedPlayer.name) ? disconnectedPlayer.name : 'a player';

    if (disconnectedPlayer != undefined) {
      console.log(
        '{\n   id: ' + disconnectedPlayer.id +
        '\n   name: ' + disconnectedPlayer.name +
        '\n   kills: ' + disconnectedPlayer.kills +
        '\n   deaths: ' + disconnectedPlayer.deaths + '\n}',
      );
      kills_deaths[socket.id] = {
        kills: disconnectedPlayer.kills,
        deaths: disconnectedPlayer.deaths,
      };

      // Evict oldest entries to prevent unbounded memory growth
      const kdKeys = Object.keys(kills_deaths);
      if (kdKeys.length > KILLS_DEATHS_MAX_ENTRIES) {
        const excess = kdKeys.length - KILLS_DEATHS_MAX_ENTRIES;
        for (let i = 0; i < excess; i++) {
          delete kills_deaths[kdKeys[i]];
        }
      }

      if (disconnectedPlayer.name) {
        const ok = savePlayerSnapshot(disconnectedPlayer);
        console.log(ok ? `[SAVE] ✓ Snapshot saved for "${disconnectedPlayer.name}"` : `[SAVE] ✗ Snapshot failed for "${disconnectedPlayer.name}"`);
      }
    }

    delete players[socket.id];
    socketChunkRooms.delete(socket.id);
    udp.removeChannel(socket.id);

    io.emit('REMOVE_PLAYER', socket.id);
    io.emit('NEW_CHAT_MESSAGE', {
      message: `Goodbye ${playerName}`,
      x: 0, y: 0,
      user: playerName
    });
  });

  return true; // signal: handlers registered
}

module.exports = { register, getKillsDeaths, setKillsDeaths };
