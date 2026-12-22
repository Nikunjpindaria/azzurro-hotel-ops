import { ROOM_SIZE_RANK, inferRoomMeta } from './constants.js';
import { parseBookingConstraints } from './commentParser.js';
import { parseHotelTime } from '../time.js';

/**
 * Returns normalized room metadata (floor, type, size rank).
 */
export function normalizeRoom(room) {
  const num = Number(room.room ?? room.number ?? room.id);
  const inferred = inferRoomMeta(num);
  const floor = Number.isFinite(Number(room.floor)) ? Number(room.floor) : inferred.floor;
  const type = room.type || inferred.type || 'single';
  return {
    ...room,
    room: num,
    floor,
    type,
    sizeRank: ROOM_SIZE_RANK[type] ?? 1,
    occupied_by: room.occupied_by ?? null,
    clean: room.clean !== false,
    cleaner_inside: Boolean(room.cleaner_inside),
  };
}

/**
 * Checks whether a room is blocked by an operator override, notice, or active repair.
 */
export function isRoomBlocked(roomNum, floor, state) {
  if (state.blockedRooms?.has(roomNum)) return true;
  if (state.blockedFloors?.has(floor)) return true;
  if (state.reservedRooms?.has(roomNum)) return true;
  if (state.roomsNeedingRepair?.has(roomNum)) return true;
  if (state.activeRepair?.room === roomNum) return true;
  return false;
}

/**
 * Evaluates whether `room` satisfies all HARD constraints for `booking`.
 * Returns `{ valid: boolean, reasons: string[] }`.
 */
export function checkHardConstraints(booking, room, state, constraints = null, options = {}) {
  const c = constraints ?? parseBookingConstraints(booking);
  const r = normalizeRoom(room);
  const reasons = [];

  if (isRoomBlocked(r.room, r.floor, state)) {
    reasons.push('blocked_or_repair');
  }

  // Room size rule: may upgrade, never downgrade!
  const requiredRank = ROOM_SIZE_RANK[c.minRoomType] ?? ROOM_SIZE_RANK[booking.room_type] ?? 1;
  const bookedRank = ROOM_SIZE_RANK[booking.room_type] ?? 1;
  const minRank = Math.max(requiredRank, bookedRank);
  if (r.sizeRank < minRank) {
    reasons.push(`too_small(${r.type}<min:${c.minRoomType})`);
  }

  // step_free MUST be on floor 1!
  if (c.stepFree && r.floor !== 1) {
    reasons.push(`step_free_requires_floor_1(got:${r.floor})`);
  }

  // Required floors from comments (if consistent with hotel floors 1..4)
  if (!options.relaxSoftCommentFloors && c.requiredFloors.length > 0) {
    if (!c.requiredFloors.includes(r.floor)) {
      reasons.push(`required_floor(${c.requiredFloors.join('|')},got:${r.floor})`);
    }
  }

  // Excluded floors from comments (unless step_free overrides)
  if (!options.relaxSoftCommentFloors && c.excludedFloors.length > 0) {
    if (c.excludedFloors.includes(r.floor)) {
      reasons.push(`excluded_floor(${r.floor})`);
    }
  }

  // Excluded rooms
  if (c.excludedRooms.includes(r.room)) {
    reasons.push(`excluded_room(${r.room})`);
  }

  // Cleanliness / cleaner_inside rules for arriving guests or immediate occupancy
  if (options.requireClean) {
    if (!r.clean) reasons.push('dirty');
    if (r.cleaner_inside) reasons.push('cleaner_inside');
    if (state.activeCleanings?.has(r.room)) reasons.push('cleaning_in_progress');
  }

  return { valid: reasons.length === 0, reasons };
}

/**
 * Resolves a guest name / booking ID reference (e.g. "same floor as Alice")
 * to an assigned room number if that booking currently has one.
 */
function findReferencedBookingRoom(query, state, excludeBookingId) {
  if (!query) return null;
  const q = query.toLowerCase().trim();
  for (const b of state.bookings.values()) {
    if (b.booking_id === excludeBookingId) continue;
    if (b.status === 'cancelled' || b.status === 'checked_out') continue;
    if (!b.room) continue;
    if (
      String(b.booking_id).toLowerCase() === q ||
      String(b.guest ?? '').toLowerCase().includes(q)
    ) {
      return Number(b.room);
    }
  }
  return null;
}

/**
 * Computes a lower-is-better penalty score for assigning `booking` to `room`.
 * Encourages exact size fit, preserves scarce Floor 1 rooms for step_free guests,
 * preserves family rooms for family bookings, and honors soft comment preferences.
 */
export function scoreRoomForBooking(booking, room, state, constraints = null) {
  const c = constraints ?? parseBookingConstraints(booking);
  const r = normalizeRoom(room);
  const bookedRank = ROOM_SIZE_RANK[c.minRoomType] ?? ROOM_SIZE_RANK[booking.room_type] ?? 1;

  let score = 0;

  // 1. Room size fit: avoid wasting bigger rooms (especially family rooms!).
  const sizeDiff = r.sizeRank - bookedRank;
  if (sizeDiff === 0) {
    score += 0;
  } else if (sizeDiff === 1) {
    // e.g. single -> double or double -> family
    score += c.wantsUpgrade ? 10 : r.type === 'family' ? 65 : 30;
  } else if (sizeDiff >= 2) {
    // single -> family (very wasteful unless needed!)
    score += c.wantsUpgrade ? 30 : 120;
  }

  // 2. Preserve Floor 1 rooms for step_free guests!
  if (r.floor === 1 && !c.stepFree && !c.requiredFloors.includes(1)) {
    score += 90;
    // Extra penalty for wasting room 105 (the ONLY step-free family room!).
    if (r.type === 'family') {
      score += 60;
    }
  }

  // 3. Explicit preferred rooms
  if (c.preferredRooms.includes(r.room)) {
    score -= 100;
  }

  // 4. Preferred floors
  if (c.preferredFloors.length > 0) {
    const idx = c.preferredFloors.indexOf(r.floor);
    if (idx === 0) score -= 25;
    else if (idx > 0) score -= 12;
  }

  // 5. Quiet / noise preference: prefer higher floors (4, 3) and interior rooms (2, 3, 4).
  if (c.quiet) {
    score -= r.floor * 8;
    const lastDigit = r.room % 10;
    if (c.awayFromLift && (lastDigit === 1 || lastDigit === 5)) {
      score += 18;
    }
    if (c.awayFromStreet && r.floor === 1) {
      score += 40;
    }
  }

  // 6. Adjacency / same floor as another room or booking
  const nearRoom =
    c.nearRoom ?? findReferencedBookingRoom(c.nearGuestQuery, state, booking.booking_id);
  const sameFloorRoom =
    c.sameFloorAsRoom ??
    findReferencedBookingRoom(c.sameFloorAsGuestQuery, state, booking.booking_id);

  if (sameFloorRoom) {
    const targetFloor = Math.floor(sameFloorRoom / 100);
    score += r.floor === targetFloor ? -45 : 80;
  }
  if (nearRoom) {
    const targetFloor = Math.floor(nearRoom / 100);
    if (r.floor === targetFloor) {
      const dist = Math.abs(r.room - nearRoom);
      score += dist <= 1 ? -55 : -30 + dist * 4;
    } else {
      score += 70;
    }
  }

  // 7. Prefer already clean, idle rooms (so arriving guests don't wait!)
  if (!r.clean) score += 20;
  if (r.cleaner_inside || state.activeCleanings?.has(r.room)) score += 35;

  // Deterministic tie-breaker: higher floor first (preserves lower floors for mobility needs),
  // then lower room number.
  score += (4 - r.floor) * 0.5 + (r.room % 10) * 0.05;

  return score;
}

/**
 * Checks whether a currently assigned room is occupied by a staying guest.
 */
export function getStayingOccupantBookingId(roomNum, state) {
  const room = state.rooms.get(roomNum);
  if (room?.occupied_by) {
    return room.occupied_by;
  }
  for (const b of state.bookings.values()) {
    if (
      b.room === roomNum &&
      (b.status === 'checked_in' || b.status === 'staying' || b.status === 'occupied')
    ) {
      return b.booking_id;
    }
  }
  return null;
}

/**
 * Returns the future (not yet arrived) booking reserving `roomNum`, if any.
 */
export function getPreAssignedBooking(roomNum, state, excludeBookingId = null) {
  for (const b of state.bookings.values()) {
    if (b.booking_id === excludeBookingId) continue;
    if (Number(b.room) !== Number(roomNum)) continue;
    if (
      b.status === 'booked' ||
      b.status === 'confirmed' ||
      b.status === 'expected' ||
      b.status === 'reserved' ||
      b.status === 'pending' ||
      b.status === 'arrived' ||
      b.status === 'waiting'
    ) {
      return b;
    }
  }
  return null;
}

/**
 * Returns true if a booking is already physically staying in a room.
 */
export function isStayingStatus(status) {
  return status === 'checked_in' || status === 'staying' || status === 'occupied';
}

/**
 * Returns true if a booking is active and needs a room (not cancelled/checked_out/walked_out).
 */
export function isActiveBooking(status) {
  return (
    status !== 'cancelled' &&
    status !== 'checked_out' &&
    status !== 'walked_out' &&
    status !== 'no_show'
  );
}

/**
 * Returns true if the booking is currently arrived and waiting for a room.
 */
export function isWaitingArrival(booking) {
  return booking.status === 'arrived' || booking.status === 'waiting';
}

/**
 * Ranks bookings that need room assignment so constrained and urgent guests
 * get first pick of scarce rooms.
 */
export function sortBookingsForAllocation(bookings) {
  return [...bookings].sort((a, b) => {
    const aWaiting = isWaitingArrival(a) ? 0 : 1;
    const bWaiting = isWaitingArrival(b) ? 0 : 1;
    if (aWaiting !== bWaiting) return aWaiting - bWaiting;

    // Among waiting guests, earliest arrival (closest to 30-min walkout) goes first!
    if (aWaiting === 0 && bWaiting === 0) {
      const ta = parseHotelTime(a.arrived_at ?? a.arrival_time) ?? 0;
      const tb = parseHotelTime(b.arrived_at ?? b.arrival_time) ?? 0;
      if (ta !== tb) return ta - tb;
    }

    const ca = parseBookingConstraints(a);
    const cb = parseBookingConstraints(b);

    // Constrained guests first: step_free > required floor > family > double > single
    if (ca.stepFree !== cb.stepFree) return ca.stepFree ? -1 : 1;
    if (ca.requiredFloors.length !== cb.requiredFloors.length) {
      return cb.requiredFloors.length - ca.requiredFloors.length;
    }
    const ra = ROOM_SIZE_RANK[ca.minRoomType] ?? 1;
    const rb = ROOM_SIZE_RANK[cb.minRoomType] ?? 1;
    if (ra !== rb) return rb - ra;

    const ta = parseHotelTime(a.arrival_time) ?? 9999;
    const tb = parseHotelTime(b.arrival_time) ?? 9999;
    return ta - tb;
  });
}

/**
 * Finds the best available room for `booking`.
 * Never selects a room occupied by a staying guest.
 *
 * Options:
 *  - requireClean (boolean): true for arrived/waiting guests (room must be clean & no cleaner inside)
 *  - allowPreAssignedSwap (boolean): allow stealing a room from a future (not yet arrived) booking
 *  - allowRelaxCommentFloors (boolean): emergency fallback if strict comment floor cannot be met
 */
export function findBestRoom(booking, state, options = {}) {
  const {
    requireClean = false,
    allowPreAssignedSwap = false,
    allowRelaxCommentFloors = false,
    excludeRooms = new Set(),
  } = options;

  const constraints = parseBookingConstraints(booking);
  const candidates = [];

  for (const room of state.rooms.values()) {
    if (excludeRooms.has(room.room)) continue;

    // Never steal a room occupied by a staying guest!
    const occupant = getStayingOccupantBookingId(room.room, state);
    if (occupant && occupant !== booking.booking_id) continue;

    const reservedBy = getPreAssignedBooking(room.room, state, booking.booking_id);
    if (reservedBy && !allowPreAssignedSwap) continue;

    const check = checkHardConstraints(booking, room, state, constraints, {
      requireClean,
      relaxSoftCommentFloors: allowRelaxCommentFloors,
    });
    if (!check.valid) continue;

    let score = scoreRoomForBooking(booking, room, state, constraints);
    if (reservedBy) {
      // Strongly prefer unreserved rooms over swapping a future booking.
      score += 200;
    }

    candidates.push({ room, score, swappedFromBooking: reservedBy });
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates[0] ?? null;
}

/**
 * Checks whether a staying guest MUST be moved (i.e. their current room is
 * blocked/closed/under-repair-safety, or violates a hard booking constraint).
 * Does NOT return true for minor preferences — "Do not move guests without a good reason."
 */
export function mustMoveStayingGuest(booking, state) {
  if (!booking.room) return { mustMove: true, reason: 'no_room' };
  const room = state.rooms.get(Number(booking.room));
  if (!room) return { mustMove: true, reason: 'room_missing' };

  if (state.blockedRooms?.has(room.room)) {
    return { mustMove: true, reason: 'room_blocked' };
  }
  if (state.blockedFloors?.has(room.floor)) {
    return { mustMove: true, reason: 'floor_blocked' };
  }
  if (state.unsafeRooms?.has(room.room)) {
    return { mustMove: true, reason: 'room_unsafe' };
  }

  const c = parseBookingConstraints(booking);
  if (c.stepFree && room.floor !== 1) {
    return { mustMove: true, reason: 'step_free_requires_floor_1' };
  }
  const bookedRank = ROOM_SIZE_RANK[booking.room_type] ?? 1;
  const minRank = Math.max(bookedRank, ROOM_SIZE_RANK[c.minRoomType] ?? 1);
  if ((ROOM_SIZE_RANK[room.type] ?? 1) < minRank) {
    return { mustMove: true, reason: `room_too_small(${room.type}<${c.minRoomType})` };
  }

  return { mustMove: false, reason: null };
}
