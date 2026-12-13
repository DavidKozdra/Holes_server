const fs = require('fs');
const path = require('path');
const fsp = fs.promises;
const { writeSnapshot } = require('./snapshotWriter');

// Separate instances let integration tests exercise real I/O in temporary dirs.
function createPersistence(dataDir = path.join(__dirname, '..', 'data')) {
  const SAVE_PATH = path.join(dataDir, 'world.json');
  const BACKUP_PATH = path.join(dataDir, 'world.backup.json');
  const WORLDS_DIR = path.join(dataDir, 'worlds');

  // Async save queue to avoid blocking the event loop with full JSON writes
  let pendingPayload = null;
  let flushScheduled = false;
  let isFlushing = false;
  let waiters = [];
  let generation = 0;

  function ensureDir() {
    const dir = path.dirname(SAVE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  async function writePayload(payload, version) {
    await fsp.mkdir(dataDir, { recursive: true });
    const tmpPath = `${SAVE_PATH}.tmp`;
    try {
      await writeSnapshot(tmpPath, payload, () => version === generation);
      if (version !== generation) return false;
      // These are small metadata operations. Keep reset and commit indivisible on
      // the event loop, and rotate by rename instead of copying the whole world.
      try {
        fs.renameSync(SAVE_PATH, BACKUP_PATH);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      fs.renameSync(tmpPath, SAVE_PATH);
      return true;
    } finally {
      await fsp.unlink(tmpPath).catch(() => {});
    }
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    setImmediate(async () => {
      flushScheduled = false;
      if (isFlushing || !pendingPayload) return;
      isFlushing = true;
      const payload = pendingPayload;
      pendingPayload = null;
      const currentWaiters = waiters;
      waiters = [];
      const version = generation;

      try {
        const saved = await writePayload(payload, version);
        for (const { resolve } of currentWaiters) resolve(saved);
      } catch (e) {
        if (version !== generation) {
          for (const { resolve } of currentWaiters) resolve(false);
        } else {
          console.error('Error saving world state (async queue):', e);
          for (const { reject } of currentWaiters) reject(e);
        }
      } finally {
        isFlushing = false;
        if (pendingPayload) scheduleFlush();
      }
    });
  }

  function enqueueSave(payload) {
    // Keep only the latest payload; persistence is snapshot-based
    pendingPayload = payload;
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
      scheduleFlush();
    });
  }

  function clearState() {
    generation++;
    pendingPayload = null;
    for (const { resolve } of waiters) resolve(false);
    waiters = [];
    try {
      // Remove main world snapshot
      if (fs.existsSync(SAVE_PATH)) {
        fs.unlinkSync(SAVE_PATH);
      }
      if (fs.existsSync(BACKUP_PATH)) fs.unlinkSync(BACKUP_PATH);

      // Remove any saved world variants
      if (fs.existsSync(WORLDS_DIR)) {
        fs.rmSync(WORLDS_DIR, { recursive: true, force: true });
      }

      // Recreate data directory so future saves succeed
      ensureDir();
      return true;
    } catch (e) {
      console.error('Error clearing world state:', e);
      return false;
    }
  }

  function serializeServerMap(serverMap) {
    const chunksOut = {};
    const keys = Object.keys(serverMap.chunks || {});
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const chunk = serverMap.chunks[key];
      if (!chunk) continue;
      chunksOut[key] = {
        cx: chunk.cx,
        cy: chunk.cy,
        data: chunk.data,
        iron_data: chunk.iron_data,
        objects: chunk.objects,
        projectiles: chunk.projectiles,
        soundObjs: chunk.soundObjs,
      };
    }
    return {
      chunks: chunksOut,
      brains: serverMap.brains || [],
      seed: serverMap.seed || null,
    };
  }

  function serializePlayersSnapshot(players) {
    const out = {};
    const ids = Object.keys(players || {});
    for (let i = 0; i < ids.length; i++) {
      const p = players[ids[i]];
      if (!p || !p.name) continue;
      out[p.name] = {
        name: p.name,
        pos: p.pos || { x: 0, y: 0 },
        race: p.race || null,
        color: p.color || 0,
        statBlock: p.statBlock || null,
        invBlock: p.invBlock
          ? {
              items: p.invBlock.items || {},
              hotbar: p.invBlock.hotbar || ['', '', '', '', ''],
              selectedHotBar:
                typeof p.invBlock.selectedHotBar === 'number'
                  ? p.invBlock.selectedHotBar
                  : 0,
              equiped: p.invBlock.equiped || {
                head: '',
                neck: '',
                chest: '',
                legs: '',
                feet: '',
              },
            }
          : null,
        teamId: p.teamId || null,
        passwordHash: p.passwordHash || null,
      };
    }
    return out;
  }

  function saveState({
    players,
    serverMap,
    chatMessages,
    teams,
    playersSnapshot,
  }) {
    const payload = {
      savedAt: Date.now(),
      playersSnapshot: playersSnapshot || serializePlayersSnapshot(players),
      serverMap: serializeServerMap(serverMap),
      chatMessages: chatMessages || [],
      teams: teams || {},
    };
    // Fire-and-forget compatibility: callers still get a truthy value, while we enqueue async write
    enqueueSave(payload).catch(() => {});
    return true;
  }

  function loadState() {
    // Try primary save file first, fall back to backup if corrupted
    for (const filePath of [SAVE_PATH, BACKUP_PATH]) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const raw = fs.readFileSync(filePath, 'utf-8');
        const payload = JSON.parse(raw);
        if (filePath === BACKUP_PATH) {
          console.warn(
            '[Persistence] Primary save was missing/corrupt — loaded from backup',
          );
        }
        return payload;
      } catch (e) {
        console.error(
          `[Persistence] Error loading ${path.basename(filePath)}:`,
          e.message,
        );
      }
    }
    return null;
  }

  return { saveState, loadState, clearState, enqueueSave };
}

module.exports = { ...createPersistence(), createPersistence };
