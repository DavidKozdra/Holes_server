#!/usr/bin/env node
// Reset world data: moves the save files into data/resets/<timestamp>/ so the
// next server start begins fresh. Nothing is deleted.
//
// Usage: npm run reset-world [-- --force] [-- --data-dir <path>]
//   --force       skip the "is the server running?" check
//   --data-dir    data directory (default: Holes_server/data)
//
// Stop the server first: a running server keeps the world in memory and
// writes it straight back to disk on its next save.

const fs = require('fs');
const path = require('path');
const net = require('net');

const args = process.argv.slice(2);
const force = args.includes('--force');
const dirIdx = args.indexOf('--data-dir');
const dataDir = dirIdx !== -1 && args[dirIdx + 1]
  ? path.resolve(args[dirIdx + 1])
  : path.join(__dirname, '..', 'data');
const port = Number(process.env.PORT) || 3000;

// Everything persistence.js reads or writes (backup is a load fallback).
const TARGETS = [
  'world.json',
  'world.json.gz',
  'world.backup.json',
  'world.backup.json.gz',
  'worlds',
];

function isPortInUse(p) {
  return new Promise((resolve) => {
    const sock = net.connect({ port: p, host: '127.0.0.1' });
    sock.setTimeout(1000);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
    sock.once('error', () => resolve(false));
  });
}

async function main() {
  if (!force && await isPortInUse(port)) {
    console.error(`Something is listening on port ${port} — the server looks like it is running.`);
    console.error('Stop it first (Ctrl+C or `pm2 stop holes-server`), or pass --force.');
    process.exit(1);
  }

  const present = TARGETS.filter((name) => fs.existsSync(path.join(dataDir, name)));
  if (present.length === 0) {
    console.log(`No world data found in ${dataDir} — already fresh.`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveDir = path.join(dataDir, 'resets', stamp);
  fs.mkdirSync(archiveDir, { recursive: true });

  for (const name of present) {
    fs.renameSync(path.join(dataDir, name), path.join(archiveDir, name));
    console.log(`  moved ${name}`);
  }

  console.log(`World reset. Old data archived in ${archiveDir}`);
  console.log('To restore, move those files back into the data directory.');
}

main().catch((e) => {
  console.error('Reset failed:', e);
  process.exit(1);
});
