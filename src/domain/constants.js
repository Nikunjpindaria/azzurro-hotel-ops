export const ROOM_TYPES = Object.freeze(['single', 'double', 'family']);

export const ROOM_SIZE_RANK = Object.freeze({
  single: 1,
  double: 2,
  family: 3,
});

export const VALID_TOPICS = Object.freeze([
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
]);

export const SLA_MINUTES = Object.freeze({
  ARRIVAL_WAIT_LIMIT: 30,
  CLEANING_DUE: 240, // 4 hotel hours
  MESSAGE_REPLY_NORMAL: 120, // 2 hotel hours
  MESSAGE_REPLY_SAFETY: 30, // 30 hotel minutes
  REPAIR_DISPATCH_DUE: 120, // 2 hotel hours
});

export const JOB_DURATION_MINUTES = Object.freeze({
  CLEANING: 30,
  REPAIR: 45,
});

export const DEFAULT_CAPACITIES = Object.freeze({
  CLEANERS: 2,
  REPAIR: 1,
});

export const HOTEL_HOURS = Object.freeze({
  OPEN_MINUTES: 6 * 60, // 06:00
  CLOSE_MINUTES: 22 * 60, // 22:00
});

/**
 * Derive room floor and type from the room number using the hotel layout rules:
 * - Room 304 is on floor 3
 * - Ending in 1 or 2 -> single
 * - Ending in 3 or 4 -> double
 * - Ending in 5 -> family
 */
export function inferRoomMeta(roomNumber) {
  const num = Number.parseInt(roomNumber, 10);
  if (!Number.isFinite(num)) return { floor: null, type: null };
  const floor = Math.floor(num / 100);
  const lastDigit = num % 10;
  let type = null;
  if (lastDigit === 1 || lastDigit === 2) type = 'single';
  else if (lastDigit === 3 || lastDigit === 4) type = 'double';
  else if (lastDigit === 5) type = 'family';
  return { floor, type };
}
