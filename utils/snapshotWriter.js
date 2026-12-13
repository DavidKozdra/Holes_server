const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { setImmediate: yieldToEventLoop } = require('timers/promises');
const { performance } = require('perf_hooks');

// Split large collections into independently serialized records. Preserve the
// existing JSON format so old saves, backup recovery, and bootstrap still work.
function* objectParts(value, fields = {}, defaultWriter) {
  yield '{';
  let separator = '';
  for (const key of Object.keys(value)) {
    const field = value[key];
    const writer = Object.hasOwn(fields, key) ? fields[key] : defaultWriter;
    if (
      writer &&
      field &&
      typeof field === 'object' &&
      typeof field.toJSON !== 'function'
    ) {
      yield separator + JSON.stringify(key) + ':';
      yield* writer(field);
    } else {
      // Wrapping the entry preserves JSON.stringify's undefined/function rules.
      const entry = JSON.stringify({ [key]: field }).slice(1, -1);
      if (!entry) continue;
      yield separator + entry;
    }
    separator = ',';
  }
  yield '}';
}

function* arrayParts(value) {
  // Gameplay can splice entity/projectile arrays while the writer yields.
  // Freeze membership so those edits cannot skip or repeat later records.
  const records = value.slice();
  yield '[';
  for (let i = 0; i < records.length; i++) {
    yield (i ? ',' : '') + (JSON.stringify(records[i]) ?? 'null');
  }
  yield ']';
}

function* snapshotParts(payload) {
  yield* objectParts(payload, {
    serverMap: (map) =>
      objectParts(map, {
        chunks: (chunks) =>
          objectParts(chunks, {}, (chunk) =>
            objectParts(chunk, {
              objects: arrayParts,
              projectiles: arrayParts,
              soundObjs: arrayParts,
            }),
          ),
        brains: arrayParts,
      }),
    players: objectParts,
    playersSnapshot: objectParts,
    teams: objectParts,
    chatMessages: arrayParts,
  });
}

async function writeSnapshot(filename, payload, isCurrent = () => true) {
  async function* batches() {
    let parts = [];
    let length = 0;
    let batchStarted = performance.now();
    for (const part of snapshotParts(payload)) {
      if (!isCurrent()) throw new Error('Snapshot cancelled by world reset');
      parts.push(part);
      length += part.length;
      // Never stringify the entire world or buffer it as one large string.
      // Explicitly yield even when the file stream has spare buffer capacity.
      if (length >= 64 * 1024 || performance.now() - batchStarted >= 4) {
        yield parts.join('');
        parts = [];
        length = 0;
        await yieldToEventLoop();
        batchStarted = performance.now();
      }
    }
    if (parts.length) yield parts.join('');
  }
  await pipeline(Readable.from(batches()), fs.createWriteStream(filename));
}

module.exports = { writeSnapshot };
