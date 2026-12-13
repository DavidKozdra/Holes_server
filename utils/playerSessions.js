const { getSavedPlayers, savePlayerSnapshot } = require('./playerUtils');
const { socketChunkRooms } = require('./chunkRooms');
const udp = require('./udpTransport');

// Player IDs belong to Socket.IO connections. Older clients could register a
// null/stale ID, leaving an entry that disconnect(socket.id) never removed.
function pruneDisconnectedPlayers(io, players) {
  const sockets = io?.sockets?.sockets;
  if (!sockets || typeof sockets.has !== 'function') return [];
  const removed = [];
  for (const [id, player] of Object.entries(players)) {
    if (sockets.has(id)) continue;
    if (player?.name) {
      const saved = getSavedPlayers()[player.name] || {};
      // Preserve saved inventory/stats when an old partial network update had
      // removed those fields from the orphaned live record.
      savePlayerSnapshot({
        ...saved, ...player,
        race: player.race ?? saved.race ?? player.statBlock?.race,
        invBlock: player.invBlock ?? saved.invBlock,
        statBlock: player.statBlock ? {
          ...saved.statBlock, ...player.statBlock,
          stats: { ...saved.statBlock?.stats, ...player.statBlock.stats },
        } : saved.statBlock,
        movesSlots: player.movesSlots ?? player.invBlock?.movesSlots ?? saved.invBlock?.movesSlots,
        passwordHash: player.passwordHash ?? saved.passwordHash,
      });
    }
    delete players[id];
    socketChunkRooms.delete(id);
    udp.removeChannel(id);
    io.emit('REMOVE_PLAYER', id);
    removed.push(id);
  }
  return removed;
}

module.exports = { pruneDisconnectedPlayers };
