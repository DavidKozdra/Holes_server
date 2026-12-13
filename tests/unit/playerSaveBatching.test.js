jest.mock('../../utils/persistence', () => ({
  enqueueSave: jest.fn().mockResolvedValue(true),
}));
const { enqueueSave } = require('../../utils/persistence');
const {
  savePlayerSnapshot,
  setSavedPlayers,
} = require('../../utils/playerUtils');
const { PLAYER_SAVE_DEBOUNCE_MS } = require('../../utils/gameConfig');
beforeEach(() => {
  jest.useFakeTimers();
  setSavedPlayers({});
  enqueueSave.mockClear();
});
afterEach(() => {
  setSavedPlayers({});
  jest.useRealTimers();
});

test('staggered players share one save and continuous activity does not postpone it indefinitely', () => {
  savePlayerSnapshot({ name: 'Alice', pos: { x: 1, y: 2 } });
  jest.advanceTimersByTime(PLAYER_SAVE_DEBOUNCE_MS / 2);
  savePlayerSnapshot({ name: 'Bob', pos: { x: 3, y: 4 } });
  savePlayerSnapshot({ name: 'Alice', pos: { x: 5, y: 6 } });
  jest.advanceTimersByTime(PLAYER_SAVE_DEBOUNCE_MS / 2);
  expect(enqueueSave).toHaveBeenCalledTimes(1);
  expect(enqueueSave.mock.calls[0][0].playersSnapshot.Alice.pos).toEqual({
    x: 5,
    y: 6,
  });
  expect(enqueueSave.mock.calls[0][0].playersSnapshot.Bob.pos).toEqual({
    x: 3,
    y: 4,
  });
  jest.advanceTimersByTime(PLAYER_SAVE_DEBOUNCE_MS);
  expect(enqueueSave).toHaveBeenCalledTimes(1);
});
