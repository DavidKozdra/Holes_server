jest.mock('../../utils/udpTransport', () => ({ sendToPlayer: jest.fn() }));
const udp = require('../../utils/udpTransport');
const broadcast = require('../../utils/broadcastHelpers');
const { getNeighborRooms } = require('../../utils/chunkRooms');

function setup() {
  const delivered = [];
  const rooms = new Map(
    getNeighborRooms(0, 0).map((room) => [
      room,
      new Set(['sender', 'tcp', 'udp', 'failedUdp']),
    ]),
  );
  rooms.set('chunk_99_99', new Set(['far']));
  const io = {
    sockets: { adapter: { rooms }, sockets: new Map() },
    to: (id) => ({
      emit: (event, data) => delivered.push({ id, event, data }),
    }),
  };
  broadcast.init(io);
  udp.sendToPlayer.mockReset();
  return { delivered, rooms };
}

test('overlapping rooms deliver one TCP copy and exclude the sender even if its socket disappeared', () => {
  const { delivered } = setup();
  broadcast.setUdpReady(false);
  broadcast.emitToNearbyRooms(0, 0, 'UPDATE_POS', { x: 1 }, 'sender');
  expect(delivered.map((d) => d.id)).toEqual(['tcp', 'udp', 'failedUdp']);
  expect(udp.sendToPlayer).not.toHaveBeenCalled();
});

test('mixed transports select each recipient once and fall back once on failed UDP', () => {
  const { delivered } = setup();
  broadcast.setUdpReady(true);
  udp.sendToPlayer.mockImplementation((id) => id === 'udp');
  broadcast.emitToNearbyRooms(0, 0, 'UPDATE_PLAYER', { hp: 90 }, 'sender');
  expect(udp.sendToPlayer.mock.calls.map((call) => call[0])).toEqual([
    'tcp',
    'udp',
    'failedUdp',
  ]);
  expect(delivered.map((d) => d.id)).toEqual(['tcp', 'failedUdp']);
});

test('broadcast without sender reaches the room union, including partial overlaps but excluding distant clients', () => {
  const { delivered, rooms } = setup();
  broadcast.setUdpReady(false);
  rooms.get('chunk_1_1').add('edge');
  broadcast.emitToNearbyRooms(0, 0, 'ABILITY_VISUAL', {});
  expect(delivered.map((d) => d.id)).toEqual([
    'sender',
    'tcp',
    'udp',
    'failedUdp',
    'edge',
  ]);
});
