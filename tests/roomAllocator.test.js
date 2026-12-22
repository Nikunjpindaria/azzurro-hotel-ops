import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HotelState } from '../src/state/hotelState.js';
import { inferRoomMeta } from '../src/domain/constants.js';
import { findBestRoom, mustMoveStayingGuest } from '../src/domain/roomAllocator.js';

function createFreshState() {
  const state = new HotelState();
  const rooms = [];
  for (let floor = 1; floor <= 4; floor++) {
    for (let num = 1; num <= 5; num++) {
      const room = floor * 100 + num;
      const meta = inferRoomMeta(room);
      rooms.push({
        room,
        floor: meta.floor,
        type: meta.type,
        occupied_by: null,
        clean: true,
        cleaner_inside: false,
      });
    }
  }
  state.syncRooms(rooms, '06:00');
  return state;
}

describe('roomAllocator', () => {
  it('preserves floor 1 and family rooms when assigning a standard single guest', () => {
    const state = createFreshState();
    const single = { booking_id: 'B1', room_type: 'single', step_free: false, status: 'confirmed' };
    const pick = findBestRoom(single, state, { requireClean: true });
    assert.equal(pick.room.type, 'single');
    assert.notEqual(pick.room.floor, 1);
  });

  it('places step_free guests strictly on floor 1 and allows room upgrade when singles full', () => {
    const state = createFreshState();
    state.rooms.get(101).occupied_by = 'X1';
    state.rooms.get(102).occupied_by = 'X2';
    const b = { booking_id: 'B2', room_type: 'single', step_free: true, status: 'arrived' };
    const pick = findBestRoom(b, state, { requireClean: true });
    assert.equal(pick.room.floor, 1);
    assert.equal(pick.room.type, 'double'); // upgraded from single to double, never downgraded!
  });

  it('never downgrades a family booking into a double or single', () => {
    const state = createFreshState();
    for (const r of [105, 205, 305, 405]) {
      state.rooms.get(r).occupied_by = `OCC_${r}`;
    }
    const fam = { booking_id: 'B3', room_type: 'family', step_free: false, status: 'arrived' };
    const pick = findBestRoom(fam, state, { requireClean: true });
    assert.equal(pick, null);
  });

  it('allows pre-arrival swap when a waiting guest needs a reserved room', () => {
    const state = createFreshState();
    state.bookings.set('FUTURE', {
      booking_id: 'FUTURE',
      room_type: 'family',
      status: 'confirmed',
      room: 105,
    });
    for (const r of [205, 305, 405]) state.rooms.get(r).occupied_by = `OCC_${r}`;
    const waiting = { booking_id: 'WAIT', room_type: 'family', step_free: true, status: 'arrived' };

    assert.equal(findBestRoom(waiting, state, { requireClean: true, allowPreAssignedSwap: false }), null);
    const swap = findBestRoom(waiting, state, { requireClean: true, allowPreAssignedSwap: true });
    assert.equal(swap.room.room, 105);
    assert.equal(swap.swappedFromBooking.booking_id, 'FUTURE');
  });

  it('does not move staying guests without a good reason', () => {
    const state = createFreshState();
    const staying = {
      booking_id: 'S1',
      room_type: 'single',
      step_free: false,
      status: 'checked_in',
      room: 201,
      comment: 'Quiet room please',
    };
    assert.equal(mustMoveStayingGuest(staying, state).mustMove, false);

    // Block floor 2 -> MUST move!
    state.blockedFloors.set(2, { reason: 'water leak' });
    assert.equal(mustMoveStayingGuest(staying, state).mustMove, true);
  });
});
