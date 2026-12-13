const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPersistence } = require('../../utils/persistence');
let dir, persistence;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holes-stream-save-'));
  persistence = createPersistence(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function world(count = 80) {
  const chunks = {};
  for (let i = 0; i < count; i++)
    chunks[`${i},0`] = {
      cx: i,
      cy: 0,
      data: Array(2500).fill(i / 100),
      iron_data: Array(2500).fill(0),
      objects: [],
      projectiles: [],
      soundObjs: [],
    };
  return {
    serverMap: { seed: 42, chunks, brains: [] },
    playersSnapshot: {
      Alice: { race: 0, invBlock: { items: { Gem: { amount: 3 } } } },
    },
    teams: {},
    chatMessages: [],
  };
}

test('real queue round-trips terrain, players, sparse arrays, and normal JSON omission rules', async () => {
  const payload = world();
  payload.players = { a: { name: 'Alice' } };
  payload.serverMap.getGlobals = () => {};
  payload.serverMap.brains = [{ id: 1, target: null }, undefined];
  payload.chatMessages = [{ message: 'quotes " and unicode 土' }, null];
  payload.ignored = undefined;
  payload.teams.red = { color: { r: 255, g: 0, b: 0 } };
  await expect(persistence.enqueueSave(payload)).resolves.toBe(true);
  expect(persistence.loadState()).toEqual(JSON.parse(JSON.stringify(payload)));
  expect(fs.existsSync(path.join(dir, 'world.json.tmp'))).toBe(false);
});

test('backup rotation and corrupt-primary recovery retain the previous complete snapshot', async () => {
  await persistence.enqueueSave({ version: 1 });
  await persistence.enqueueSave({ version: 2 });
  expect(persistence.loadState().version).toBe(2);
  fs.writeFileSync(path.join(dir, 'world.json'), '{broken');
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(persistence.loadState().version).toBe(1);
  } finally {
    error.mockRestore();
    warn.mockRestore();
  }
});

test('saves requested during a flush resolve only after their own payload is committed', async () => {
  const first = world();
  let second;
  first.serverMap.chunks['0,0'].toJSON = function () {
    second = persistence
      .enqueueSave({ version: 2 })
      .then((ok) => ({ ok, version: persistence.loadState().version }));
    const { toJSON, ...data } = this;
    return data;
  };
  await persistence.enqueueSave(first);
  await expect(second).resolves.toEqual({ ok: true, version: 2 });
});

test('same-turn requests coalesce to the latest complete payload', async () => {
  const saves = [1, 2, 3].map((version) =>
    persistence.enqueueSave({ version }),
  );
  expect(await Promise.all(saves)).toEqual([true, true, true]);
  expect(persistence.loadState()).toEqual({ version: 3 });
  expect(fs.existsSync(path.join(dir, 'world.backup.json'))).toBe(false);
});

test('serialization errors preserve the primary save and allow a later save to succeed', async () => {
  await persistence.enqueueSave({ version: 1 });
  const bad = {};
  bad.circular = bad;
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(persistence.enqueueSave(bad)).rejects.toThrow();
  } finally {
    error.mockRestore();
  }
  expect(persistence.loadState()).toEqual({ version: 1 });
  await persistence.enqueueSave({ version: 3 });
  expect(persistence.loadState()).toEqual({ version: 3 });
});

test('reset cancels an in-flight snapshot and prevents old backups resurrecting the world', async () => {
  await persistence.enqueueSave({ version: 'old' });
  const payload = world();
  let reset = false;
  payload.serverMap.chunks['0,0'].toJSON = function () {
    setImmediate(() => {
      reset = persistence.clearState();
    });
    const { toJSON, ...data } = this;
    return data;
  };
  await expect(persistence.enqueueSave(payload)).resolves.toBe(false);
  expect(reset).toBe(true);
  expect(persistence.loadState()).toBeNull();
  await persistence.enqueueSave({ version: 'new' });
  expect(persistence.loadState()).toEqual({ version: 'new' });
});

test('entity array edits during streaming do not skip or repeat saved members', async () => {
  const payload = world(1);
  const objects = Array.from({ length: 1000 }, (_, id) => ({
    id,
    description: 'x'.repeat(100),
  }));
  payload.serverMap.chunks['0,0'].objects = objects;
  objects[0].toJSON = function () {
    setImmediate(() => {
      objects.splice(1, 1);
      objects.push({ id: 1000 });
    });
    return { id: this.id, description: this.description };
  };
  await persistence.enqueueSave(payload);
  expect(
    persistence
      .loadState()
      .serverMap.chunks['0,0'].objects.map((obj) => obj.id),
  ).toEqual(Array.from({ length: 1000 }, (_, id) => id));
});

test('gameplay callbacks run while a large save is being serialized', async () => {
  const payload = world(500);
  let turns = 0,
    saving = true;
  const tick = () => {
    if (saving) {
      turns++;
      setImmediate(tick);
    }
  };
  setImmediate(tick);
  try {
    await persistence.enqueueSave(payload);
  } finally {
    saving = false;
  }
  expect(turns).toBeGreaterThan(20);
  expect(Object.keys(persistence.loadState().serverMap.chunks)).toHaveLength(
    500,
  );
});
