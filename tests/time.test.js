import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHotelTime,
  formatHotelTime,
  minutesBetween,
  slaMinutesRemaining,
  extractDeadlineFromText,
} from '../src/time.js';

describe('time utilities', () => {
  it('parses HH:MM, HH:MM:SS, 12-hour am/pm, and ISO timestamps', () => {
    assert.equal(parseHotelTime('06:00'), 360);
    assert.equal(parseHotelTime('14:30'), 870);
    assert.equal(parseHotelTime('2:15pm'), 855);
    assert.equal(parseHotelTime('3:35pm'), 935);
    assert.equal(parseHotelTime('12:00am'), 0);
    assert.equal(parseHotelTime('12:30pm'), 750);
    assert.equal(parseHotelTime('2026-12-22T09:15:00Z'), 555);
    assert.equal(parseHotelTime(null), null);
  });

  it('formats minutes back to HH:MM', () => {
    assert.equal(formatHotelTime(360), '06:00');
    assert.equal(formatHotelTime(1320), '22:00');
  });

  it('computes elapsed minutes and SLA remaining accurately', () => {
    assert.equal(minutesBetween('10:00', '10:30'), 30);
    assert.equal(slaMinutesRemaining('10:00', 30, '10:20'), 10);
    assert.equal(slaMinutesRemaining('10:00', 30, '10:45'), -15);
  });

  it('extracts deadlines from notice text', () => {
    assert.equal(extractDeadlineFromText('Please vacate floor 3 by 15:00 today.'), '15:00');
    assert.equal(extractDeadlineFromText('Fix before 2pm'), '14:00');
    assert.equal(extractDeadlineFromText('Deadline: 09:45'), '09:45');
    assert.equal(extractDeadlineFromText('No deadline mentioned here'), null);
  });
});
