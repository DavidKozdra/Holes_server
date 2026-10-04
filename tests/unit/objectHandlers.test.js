const { register } = require('../../handlers/objectHandlers');
const { spawnItemBag } = require('../../utils/itemBags');

jest.mock('../../utils/itemBags', () => ({
  sanitizeItems: items => items,
  spawnItemBag: jest.fn(),
  mergeAllChunkBags: jest.fn(),
}));

function setup() {
  const handlers = {};
  const enemy = { objName: 'Hostile Gnome', brainID: 42, z: 2, pos: { x: 100, y: 100 }, rot: 0, hp: 120 };
  const chunks = {
    '0,0': { cx: 0, cy: 0, objects: [enemy], projectiles: [], soundObjs: [] },
    '1,0': { cx: 1, cy: 0, objects: [], projectiles: [], soundObjs: [] },
  };
  const serverMap = { chunks, brains: [{ id: 42, target: null }], getChunk: (x, y) => chunks[x + ',' + y] };
  const socket = { on: (event, fn) => handlers[event] = fn, broadcast: { emit: jest.fn() } };
  const io = { emit: jest.fn(), to: () => ({ emit: jest.fn() }) };
  const broadcast = { emitToAll: jest.fn() };
  register(socket, { io, broadcast, getServerMap: () => serverMap });
  return { handlers, enemy, chunks, serverMap, socket, io, broadcast };
}

beforeEach(() => jest.clearAllMocks());

test('enemy movement broadcasts position and facing without overwriting health', () => {
  const { handlers, enemy, socket } = setup();
  const update = { cx: 0, cy: 0, objName: enemy.objName, brainID: 42, z: 2,
    pos: { x: 250, y: 100 }, rot: Math.PI / 2, update_name: 'pos', update_value: { x: 250, y: 100 } };
  handlers.update_obj(update);
  expect(enemy.pos).toEqual({ x: 250, y: 100 });
  expect(enemy.rot).toBe(Math.PI / 2);
  expect(enemy.hp).toBe(120);
  expect(socket.broadcast.emit).toHaveBeenCalledWith('UPDATE_OBJ', update);
});

test('observer damage targets the enemy by brain ID without rewinding its position', () => {
  const { handlers, enemy, socket, chunks } = setup();
  enemy.pos = { x: 250, y: 100 };
  enemy.rot = 1;
  const other = { ...enemy, brainID: 43, pos: { x: 100, y: 100 } };
  chunks['0,0'].objects.push(other);
  const update = { cx: 0, cy: 0, objName: enemy.objName, brainID: 42, z: 2,
    pos: { x: 100, y: 100 }, rot: 0, update_name: 'hp', update_value: 100 };
  handlers.update_obj(update);
  expect(enemy.hp).toBe(100);
  expect(other.hp).toBe(120);
  expect(enemy.pos).toEqual({ x: 250, y: 100 });
  expect(enemy.rot).toBe(1);
  expect(socket.broadcast.emit).toHaveBeenCalledWith('UPDATE_OBJ', update);
});

test('invalid movement cannot replace the enemy position', () => {
  const { handlers, enemy, socket } = setup();
  handlers.update_obj({ cx: 0, cy: 0, brainID: 42, z: 2, update_name: 'pos', update_value: { x: NaN, y: 100 } });
  expect(enemy.pos).toEqual({ x: 100, y: 100 });
  expect(socket.broadcast.emit).not.toHaveBeenCalled();
});

test('chunk migration keeps the brain registered and does not drop death loot', () => {
  const { handlers, enemy, chunks, serverMap, broadcast } = setup();
  handlers.delete_obj({ cx: 0, cy: 0, objName: enemy.objName, brainID: 42, z: 2,
    pos: { x: 1605, y: 100 }, migration: true, cost: [['Tech', 1]] });
  handlers.new_object({ cx: 1, cy: 0, obj: { ...enemy, pos: { x: 1605, y: 100 } } });
  expect(chunks['0,0'].objects).toHaveLength(0);
  expect(chunks['1,0'].objects).toHaveLength(1);
  expect(serverMap.brains).toHaveLength(1);
  expect(spawnItemBag).not.toHaveBeenCalled();
  handlers.wander_request({ id: 42, pos: { x: 1605, y: 100 } });
  expect(broadcast.emitToAll).toHaveBeenCalledWith('WANDER_TARGET', expect.objectContaining({ id: 42 }));
});

test('actual enemy death removes the brain and generates loot', () => {
  const { handlers, enemy, chunks, serverMap } = setup();
  handlers.delete_obj({ cx: 0, cy: 0, objName: enemy.objName, brainID: 42, z: 2,
    pos: enemy.pos, cost: [['Tech', 1]] });
  expect(chunks['0,0'].objects).toHaveLength(0);
  expect(serverMap.brains).toHaveLength(0);
  expect(spawnItemBag).toHaveBeenCalledTimes(1);
});
