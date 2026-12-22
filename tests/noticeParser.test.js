import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseNotice } from '../src/domain/noticeParser.js';

describe('noticeParser', () => {
  it('auto-parses clear floor evacuation notice with deadline', () => {
    const res = parseNotice('Water leak on floor 3. Floor 3 must be vacated by 15:00.');
    assert.equal(res.deadline, '15:00');
    assert.equal(res.autoApplicable, true);
    assert.deepEqual(res.actions[0].type, 'block_floor');
    assert.equal(res.actions[0].floor, 3);
  });

  it('auto-parses specific room range closure', () => {
    const res = parseNotice('Close rooms 201-203 for maintenance before 16:30.');
    assert.equal(res.deadline, '16:30');
    assert.equal(res.autoApplicable, true);
    assert.deepEqual(
      res.actions.map((a) => a.room),
      [201, 202, 203]
    );
  });

  it('detects cleaner capacity reduction', () => {
    const res = parseNotice('One cleaner called in sick and went home early.');
    assert.equal(res.actions[0].type, 'set_cleaners');
    assert.equal(res.actions[0].capacity, 1);
    assert.equal(res.needsAttention, true);
  });

  it('flags novel/ambiguous notices for operator attention without destructive actions', () => {
    const res = parseNotice('A VIP wedding group arrives at 17:00, keep two rooms ready and greet them.');
    assert.equal(res.deadline, '17:00');
    assert.equal(res.autoApplicable, false);
    assert.equal(res.needsAttention, true);
  });

  it('auto-handles safety inspector temporary empty-and-clean notice with duration', () => {
    const res = parseNotice(
      'A safety inspector is coming. Rooms 105 and 301 must be empty and clean at 17:16 and stay that way for one hour. Guests in those rooms need to be moved.'
    );
    assert.equal(res.deadline, '17:16');
    assert.equal(res.durationMinutes, 60);
    assert.equal(res.requireClean, true);
    assert.equal(res.autoApplicable, true);
    assert.deepEqual(
      res.actions.map((a) => a.room),
      [105, 301]
    );
  });
});
