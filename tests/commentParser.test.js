import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseBookingConstraints } from '../src/domain/commentParser.js';

describe('commentParser', () => {
  it('enforces floor 1 for step_free and mobility comments', () => {
    const c1 = parseBookingConstraints({ room_type: 'single', step_free: true });
    assert.equal(c1.stepFree, true);
    assert.deepEqual(c1.requiredFloors, [1]);

    const c2 = parseBookingConstraints({
      room_type: 'double',
      comment: 'Guest uses a wheelchair and needs no stairs.',
    });
    assert.equal(c2.stepFree, true);
    assert.deepEqual(c2.requiredFloors, [1]);
  });

  it('handles floor requirements and negations properly', () => {
    const c1 = parseBookingConstraints({ room_type: 'double', comment: 'Please put us on floor 3.' });
    assert.deepEqual(c1.requiredFloors, [3]);

    const c2 = parseBookingConstraints({
      room_type: 'single',
      comment: 'Not on the ground floor please, quiet room if possible.',
    });
    assert.ok(c2.excludedFloors.includes(1));
    assert.equal(c2.quiet, true);

    const c3 = parseBookingConstraints({
      room_type: 'single',
      comment: 'Top floor requested.',
    });
    assert.deepEqual(c3.requiredFloors, [4]);
  });

  it('handles room exclusions, preferences, and adjacency', () => {
    const c = parseBookingConstraints({
      room_type: 'double',
      comment: 'Avoid room 101, would like to be near room 304.',
    });
    assert.deepEqual(c.excludedRooms, [101]);
    assert.equal(c.nearRoom, 304);
  });

  it('upgrades minRoomType for children, cot, or family requests', () => {
    const c1 = parseBookingConstraints({ room_type: 'single', children: 2 });
    assert.equal(c1.minRoomType, 'family');

    const c2 = parseBookingConstraints({
      room_type: 'single',
      comment: 'Need a baby cot in the room.',
    });
    assert.equal(c2.minRoomType, 'double');
  });

  it('flags unknown comments for manual operator review', () => {
    const c = parseBookingConstraints({
      room_type: 'single',
      comment: 'Celebrating my turtle graduation!',
    });
    assert.equal(c.hasUnparsedComment, true);
  });

  it('handles real practice-day phrasing accurately', () => {
    const heights = parseBookingConstraints({
      room_type: 'single',
      comment: 'I am scared of heights, nothing above the second floor please.',
    });
    assert.ok(heights.excludedFloors.includes(3));
    assert.ok(heights.excludedFloors.includes(4));
    assert.ok(!heights.excludedFloors.includes(2));

    const noiseHigh = parseBookingConstraints({
      room_type: 'double',
      comment: 'Street noise keeps me awake, so please put us on floor 3 or higher.',
    });
    assert.ok(noiseHigh.excludedFloors.includes(1));
    assert.ok(noiseHigh.excludedFloors.includes(2));
    assert.equal(noiseHigh.requiredFloors.length, 0);

    const biggerBed = parseBookingConstraints({
      room_type: 'single',
      comment: 'My sister is joining me now, so we need a bigger bed than I booked.',
    });
    assert.equal(biggerBed.minRoomType, 'double');

    const benign = parseBookingConstraints({
      room_type: 'family',
      comment: 'Second visit, we loved it last time.',
    });
    assert.equal(benign.hasUnparsedComment, false);
  });
});
