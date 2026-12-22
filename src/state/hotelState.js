import fs from 'node:fs';
import path from 'node:path';
import { normalizeRoom } from '../domain/roomAllocator.js';
import { DEFAULT_CAPACITIES } from '../domain/constants.js';
import { parseHotelTime } from '../time.js';

const STATUS_PROGRESSION = {
  booked: 1,
  confirmed: 1,
  expected: 1,
  reserved: 1,
  pending: 1,
  arrived: 2,
  waiting: 2,
  checked_in: 3,
  staying: 3,
  occupied: 3,
  checked_out: 4,
  cancelled: 5,
  walked_out: 5,
  no_show: 5,
};

function normalizeStatus(rawStatus) {
  if (!rawStatus) return 'confirmed';
  const s = String(rawStatus).toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'in_house' || s === 'occupied' || s === 'staying') return 'checked_in';
  if (s === 'checkedin') return 'checked_in';
  if (s === 'checkedout' || s === 'departed') return 'checked_out';
  if (s === 'canceled') return 'cancelled';
  if (s === 'expected' || s === 'upcoming') return 'confirmed';
  if (s === 'arriving' || s === 'waiting') return s === 'waiting' ? 'waiting' : 'arrived';
  return s;
}

/**
 * Live, event-sourced hotel state store.
 *
 * Key invariants:
 * - Events from GET /events are the source of truth; stale hourly GET /bookings
 *   snapshots never roll back newer event mutations.
 * - Persists atomically to disk (`state.json`) so restarting mid-run does not
 *   re-reply to messages or lose event cursor / overrides.
 * - Automatically detects a new hotel day if server hotel_time rolls backwards.
 */
export class HotelState {
  constructor({
    dataDir = null,
    cleanerCapacity = DEFAULT_CAPACITIES.CLEANERS,
    repairCapacity = DEFAULT_CAPACITIES.REPAIR,
  } = {}) {
    this.dataDir = dataDir;
    this.stateFile = dataDir ? path.join(dataDir, 'state.json') : null;
    this.noticesFile = dataDir ? path.join(dataDir, 'notices.json') : null;
    this.defaultCleanerCapacity = cleanerCapacity;
    this.defaultRepairCapacity = repairCapacity;
    this.reset();
  }

  reset() {
    this.hotelTime = null;
    this.dayFinished = false;
    this.lastEventId = 0;
    this.paused = false;
    this.cleaningPaused = false;
    this.cleanerCapacity = this.defaultCleanerCapacity;
    this.repairCapacity = this.defaultRepairCapacity;

    this.rooms = new Map(); // roomNumber -> normalized room
    this.bookings = new Map(); // booking_id -> booking object + internal metadata
    this.processedEventIds = new Set();

    // Staff & room operational trackers
    this.dirtySince = new Map(); // roomNumber -> hotel_time string
    this.activeCleanings = new Map(); // roomNumber -> { startedAt, source }
    this.roomsNeedingRepair = new Map(); // roomNumber -> { reason, requestedAt, isSafety, bookingId }
    this.activeRepair = null; // { room, startedAt, reason, isSafety }
    this.unsafeRooms = new Set(); // rooms with critical safety hazard until repaired

    // Notice & operator override sets
    this.blockedRooms = new Map(); // roomNumber -> { reason, source, at }
    this.blockedFloors = new Map(); // floor -> { reason, source, at }
    this.reservedRooms = new Map(); // roomNumber -> { reason, at }

    // Messages & notices
    this.pendingMessages = new Map(); // message_id -> message record
    this.repliedMessageIds = new Set();
    this.repliedMessages = []; // audit log
    this.notices = []; // { event_id, occurred_at, text, parsed, acknowledged, autoHandled }

    // Pending repairs tied to a booking that had no room assigned yet
    this.pendingBookingRepairs = new Map(); // booking_id -> { reason, requestedAt, isSafety }

    // Schema diagnostics (logged once)
    this.schemaLogged = {
      status: false,
      rooms: false,
      bookings: false,
      events: false,
    };

    // Telemetry
    this.metrics = {
      assigns: 0,
      moves: 0,
      cleans: 0,
      repairs: 0,
      replies: 0,
      escalations: 0,
      notices: 0,
      eventsProcessed: 0,
    };
  }

  /**
   * Updates hotel clock. Returns true if a backwards jump indicates a new hotel day.
   */
  updateHotelTime(newTime) {
    if (newTime === null || newTime === undefined || newTime === '') return false;
    const prevMin = parseHotelTime(this.hotelTime);
    const nextMin = parseHotelTime(newTime);
    const rolledBack = prevMin !== null && nextMin !== null && prevMin - nextMin > 120;
    this.hotelTime = String(newTime);
    return rolledBack;
  }

  /**
   * Reconciles room ground truth from GET /rooms.
   */
  syncRooms(rawRooms, now = this.hotelTime) {
    const seen = new Set();
    for (const raw of rawRooms) {
      const r = normalizeRoom(raw);
      seen.add(r.room);
      const prev = this.rooms.get(r.room);
      this.rooms.set(r.room, r);

      // Update dirty tracking from ground truth.
      // If a room is already dirty on our very first snapshot, conservatively assume
      // it has been dirty since opening ('06:00') so it gets cleaned ahead of newer checkouts!
      if (!r.clean) {
        if (!this.dirtySince.has(r.room)) {
          const isInitialSnapshot = this.rooms.size === 0 || !prev;
          this.dirtySince.set(r.room, isInitialSnapshot ? '06:00' : (now ?? '06:00'));
        }
      } else {
        this.dirtySince.delete(r.room);
        // If server reports room is clean and no cleaner is inside, release cleaning slot.
        if (!r.cleaner_inside && this.activeCleanings.has(r.room)) {
          this.activeCleanings.delete(r.room);
        }
      }

      // Sync cleaner_inside from server ground truth.
      if (r.cleaner_inside && !this.activeCleanings.has(r.room)) {
        this.activeCleanings.set(r.room, { startedAt: now ?? '06:00', source: 'rooms_api' });
      } else if (
        prev?.cleaner_inside &&
        !r.cleaner_inside &&
        this.activeCleanings.has(r.room)
      ) {
        this.activeCleanings.delete(r.room);
      }

      // If server confirms occupied_by, keep booking linkage in sync (without regressing checked_out).
      if (r.occupied_by) {
        const booking = this.bookings.get(r.occupied_by);
        if (booking && booking.status !== 'checked_out' && booking.status !== 'cancelled') {
          booking.room = r.room;
          if ((STATUS_PROGRESSION[booking.status] ?? 0) < STATUS_PROGRESSION.checked_in) {
            booking.status = 'checked_in';
          }
        }
      }
    }
    return seen.size;
  }

  /**
   * Merges the hourly GET /bookings snapshot safely without clobbering newer
   * event-driven state updates.
   */
  syncBookingsSnapshot(rawBookings) {
    let added = 0;
    let updated = 0;

    for (const raw of rawBookings) {
      const id = raw.booking_id ?? raw.id;
      if (!id) continue;
      const incomingStatus = normalizeStatus(raw.status);
      const existing = this.bookings.get(id);

      if (!existing) {
        this.bookings.set(id, {
          ...raw,
          booking_id: id,
          status: incomingStatus,
          room: raw.room !== null && raw.room !== undefined ? Number(raw.room) : null,
          children: Number(raw.children ?? 0),
          step_free: Boolean(raw.step_free),
          nights: raw.nights !== undefined ? Number(raw.nights) : 1,
          comment: raw.comment ?? '',
          _lastEventId: 0,
          _localAssignedRoom: null,
          _localAssignedAt: null,
          arrived_at: incomingStatus === 'arrived' ? raw.arrival_time ?? this.hotelTime : null,
        });
        added += 1;
        continue;
      }

      // Existing booking: protect event-driven mutations!
      const existingRank = STATUS_PROGRESSION[existing.status] ?? 0;
      const incomingRank = STATUS_PROGRESSION[incomingStatus] ?? 0;

      // Only fill missing metadata fields if not overwritten by events.
      const metaFields = [
        'guest',
        'room_type',
        'children',
        'step_free',
        'nights',
        'comment',
        'arrival_time',
        'checkout_due',
      ];
      for (const field of metaFields) {
        if (
          (existing[field] === undefined || existing[field] === null || existing[field] === '') &&
          raw[field] !== undefined &&
          raw[field] !== null
        ) {
          existing[field] =
            field === 'children' || field === 'nights'
              ? Number(raw[field])
              : field === 'step_free'
                ? Boolean(raw[field])
                : raw[field];
          updated += 1;
        }
      }

      // Advance status ONLY if snapshot is strictly ahead of current state.
      if (incomingRank > existingRank) {
        existing.status = incomingStatus;
        if (incomingStatus === 'arrived' && !existing.arrived_at) {
          existing.arrived_at = raw.arrival_time ?? this.hotelTime;
        }
        updated += 1;
      }

      // Update room ONLY if we don't have a newer local/event assignment.
      if (
        existing.room === null &&
        raw.room !== null &&
        raw.room !== undefined &&
        existing._localAssignedRoom === null
      ) {
        existing.room = Number(raw.room);
        updated += 1;
      }
    }

    return { added, updated };
  }

  /**
   * Records a local room assignment immediately so subsequent allocation ticks
   * never double-book the room before /rooms refreshes.
   */
  recordAssignment(bookingId, roomNum) {
    const num = Number(roomNum);
    const booking = this.bookings.get(bookingId);
    if (!booking) return;

    const oldRoom = booking.room;
    const wasStaying = booking.status === 'checked_in';
    booking.room = num;
    booking._localAssignedRoom = num;
    booking._localAssignedAt = this.hotelTime;

    if (booking.status === 'arrived' || booking.status === 'waiting') {
      // If assigned a clean unoccupied room after arrival, mark checked_in so we don't treat as waiting.
      const roomObj = this.rooms.get(num);
      if (roomObj && roomObj.clean && !roomObj.cleaner_inside && !this.activeCleanings.has(num)) {
        booking.status = 'checked_in';
        roomObj.occupied_by = bookingId;
      }
    } else if (wasStaying) {
      if (oldRoom && oldRoom !== num) {
        const oldRoomObj = this.rooms.get(oldRoom);
        if (oldRoomObj && oldRoomObj.occupied_by === bookingId) {
          oldRoomObj.occupied_by = null;
        }
        this.metrics.moves += 1;
      }
      const newRoomObj = this.rooms.get(num);
      if (newRoomObj) newRoomObj.occupied_by = bookingId;
    }

    // If a pending repair was attached to this booking, promote it to this room now.
    if (this.pendingBookingRepairs.has(bookingId)) {
      const pending = this.pendingBookingRepairs.get(bookingId);
      this.pendingBookingRepairs.delete(bookingId);
      this.queueRepair(num, pending);
    }

    this.metrics.assigns += 1;
  }

  queueRepair(roomNum, { reason, requestedAt, isSafety = false, bookingId = null }) {
    const num = Number(roomNum);
    if (!Number.isFinite(num)) return;
    if (this.activeRepair?.room === num) return;
    const existing = this.roomsNeedingRepair.get(num);
    if (existing) {
      // Upgrade priority if a safety report arrives for the same room.
      if (isSafety) existing.isSafety = true;
      if (reason && !existing.reason.includes(reason)) {
        existing.reason = `${existing.reason}; ${reason}`;
      }
      return;
    }
    this.roomsNeedingRepair.set(num, {
      room: num,
      reason: reason || 'reported issue',
      requestedAt: requestedAt ?? this.hotelTime ?? '06:00',
      isSafety: Boolean(isSafety),
      bookingId,
    });
  }

  /**
   * Applies a single event from GET /events idempotently.
   * Returns an action hint object for the engine (e.g. `{ type: 'notice', notice }`).
   */
  applyEvent(event) {
    const rawEventId = event.event_id ?? event.id;
    const numericId =
      rawEventId !== undefined && rawEventId !== null && /^\d+$/.test(String(rawEventId))
        ? Number(rawEventId)
        : null;
    const dedupKey =
      rawEventId !== undefined && rawEventId !== null && rawEventId !== ''
        ? String(rawEventId)
        : `${event.type}:${event.occurred_at ?? ''}:${JSON.stringify(event.data ?? {})}`;

    if (this.processedEventIds.has(dedupKey)) return null;
    this.processedEventIds.add(dedupKey);
    if (numericId !== null && numericId > this.lastEventId) {
      this.lastEventId = numericId;
    }
    const eventId = numericId ?? dedupKey;

    const type = event.type;
    const occurredAt = event.occurred_at ?? this.hotelTime;
    const data = event.data ?? {};
    this.metrics.eventsProcessed += 1;

    switch (type) {
      case 'booking.created': {
        const id = data.booking_id ?? data.id;
        if (!id) break;
        // Guard against duplicate/replayed booking.created events from the old hotel system
        // (including replays emitted AFTER booking.cancelled!).
        if (this.bookings.has(id)) {
          const existing = this.bookings.get(id);
          existing._lastEventId = Math.max(existing._lastEventId ?? 0, eventId);
          return { kind: 'booking.created.duplicate', bookingId: id };
        }
        const incomingStatus = normalizeStatus(data.status ?? 'confirmed');
        this.bookings.set(id, {
          ...data,
          booking_id: id,
          status: incomingStatus,
          room: data.room !== null && data.room !== undefined ? Number(data.room) : null,
          children: Number(data.children ?? 0),
          step_free: Boolean(data.step_free),
          nights: data.nights !== undefined ? Number(data.nights) : 1,
          comment: data.comment ?? '',
          _lastEventId: eventId,
          _localAssignedRoom: null,
          _localAssignedAt: null,
          arrived_at: null,
        });
        return { kind: 'booking.created', bookingId: id };
      }

      case 'booking.changed': {
        const id = data.booking_id ?? data.id;
        if (!id) break;
        const changes = data.changes ?? data.updated ?? data;
        let booking = this.bookings.get(id);
        if (!booking) {
          booking = {
            booking_id: id,
            status: 'confirmed',
            room: null,
            children: 0,
            step_free: false,
            nights: 1,
            comment: '',
            _lastEventId: eventId,
            _localAssignedRoom: null,
            _localAssignedAt: null,
            arrived_at: null,
          };
          this.bookings.set(id, booking);
        }
        const applyField = (k, v) => {
          if (k === 'booking_id' || k === 'changes' || k === 'updated') return;
          if (k === 'status') {
            const norm = normalizeStatus(v);
            if ((STATUS_PROGRESSION[norm] ?? 0) >= (STATUS_PROGRESSION[booking.status] ?? 0)) {
              booking.status = norm;
            }
          } else if (k === 'room') {
            booking.room = v !== null && v !== undefined ? Number(v) : null;
          } else if (k === 'children' || k === 'nights') {
            booking[k] = Number(v);
          } else if (k === 'step_free') {
            booking.step_free = Boolean(v);
          } else {
            booking[k] = v;
          }
        };
        if (data.field && 'value' in data) {
          applyField(data.field, data.value);
        }
        if (changes && typeof changes === 'object') {
          for (const [k, v] of Object.entries(changes)) {
            applyField(k, v);
          }
        }
        // Also copy any top-level fields present in `data` when `changes` is nested
        for (const [k, v] of Object.entries(data)) {
          if (k !== 'changes' && k !== 'updated' && k !== 'booking_id' && k !== 'field' && k !== 'value') {
            applyField(k, v);
          }
        }
        booking._lastEventId = eventId;
        return { kind: 'booking.changed', bookingId: id, data };
      }

      case 'booking.cancelled': {
        const id = data.booking_id ?? data.id;
        if (!id) break;
        const booking = this.bookings.get(id);
        if (booking) {
          const oldRoom = booking.room;
          booking.status = 'cancelled';
          booking.room = null;
          booking._localAssignedRoom = null;
          booking._lastEventId = eventId;
          if (oldRoom) {
            const roomObj = this.rooms.get(Number(oldRoom));
            if (roomObj && roomObj.occupied_by === id) {
              roomObj.occupied_by = null;
            }
          }
        } else {
          this.bookings.set(id, {
            booking_id: id,
            status: 'cancelled',
            room: null,
            _lastEventId: eventId,
          });
        }
        return { kind: 'booking.cancelled', bookingId: id };
      }

      case 'guest.arrived': {
        const id = data.booking_id ?? data.id;
        if (!id) break;
        let booking = this.bookings.get(id);
        if (!booking) {
          booking = {
            booking_id: id,
            status: 'arrived',
            room: data.room !== null && data.room !== undefined ? Number(data.room) : null,
            room_type: data.room_type ?? 'single',
            children: Number(data.children ?? 0),
            step_free: Boolean(data.step_free),
            comment: data.comment ?? '',
            _lastEventId: eventId,
            _localAssignedRoom: null,
            _localAssignedAt: null,
          };
          this.bookings.set(id, booking);
        } else {
          if (booking.status !== 'checked_in' && booking.status !== 'checked_out') {
            booking.status = 'arrived';
          }
          if (data.room !== undefined && data.room !== null && !booking.room) {
            booking.room = Number(data.room);
          }
          booking._lastEventId = eventId;
        }
        booking.arrived_at = occurredAt ?? booking.arrived_at ?? this.hotelTime;

        // If booking already has a valid assigned room that is clean & unoccupied, mark checked_in!
        if (booking.room) {
          const roomObj = this.rooms.get(Number(booking.room));
          if (
            roomObj &&
            roomObj.clean &&
            !roomObj.cleaner_inside &&
            !this.activeCleanings.has(roomObj.room) &&
            !this.blockedRooms.has(roomObj.room) &&
            !this.blockedFloors.has(roomObj.floor) &&
            !this.unsafeRooms.has(roomObj.room)
          ) {
            booking.status = 'checked_in';
            roomObj.occupied_by = id;
          }
        }
        return { kind: 'guest.arrived', bookingId: id, occurredAt };
      }

      case 'guest.checked_out': {
        const id = data.booking_id ?? data.id;
        const roomNum = data.room !== undefined && data.room !== null ? Number(data.room) : null;
        const booking = id ? this.bookings.get(id) : null;
        // Ignore duplicate/replayed guest.checked_out events from the old hotel system
        // so we don't mark an already-cleaned room dirty or waste a cleaner slot.
        if (booking && booking.status === 'checked_out') {
          booking._lastEventId = Math.max(booking._lastEventId ?? 0, eventId);
          return { kind: 'guest.checked_out.duplicate', bookingId: id, room: roomNum ?? booking.room };
        }
        const resolvedRoom = roomNum ?? (booking?.room ? Number(booking.room) : null);

        if (booking) {
          booking.status = 'checked_out';
          booking._lastEventId = eventId;
          booking.checked_out_at = occurredAt;
        }

        if (resolvedRoom) {
          const roomObj = this.rooms.get(resolvedRoom);
          if (roomObj) {
            if (!id || roomObj.occupied_by === id || roomObj.occupied_by) {
              roomObj.occupied_by = null;
            }
            roomObj.clean = false;
          }
          this.dirtySince.set(resolvedRoom, occurredAt ?? this.hotelTime ?? '06:00');
        }
        return { kind: 'guest.checked_out', bookingId: id, room: resolvedRoom };
      }

      case 'message.received': {
        const messageId = data.message_id ?? data.id;
        if (!messageId || this.repliedMessageIds.has(messageId)) return null;
        if (!this.pendingMessages.has(messageId)) {
          this.pendingMessages.set(messageId, {
            message_id: messageId,
            booking_id: data.booking_id ?? null,
            text: data.text ?? '',
            received_at: occurredAt ?? this.hotelTime,
            event_id: eventId,
          });
        }
        return { kind: 'message.received', messageId, bookingId: data.booking_id ?? null };
      }

      case 'cleaning.finished': {
        const roomNum = Number(data.room);
        if (Number.isFinite(roomNum)) {
          this.activeCleanings.delete(roomNum);
          this.dirtySince.delete(roomNum);
          const roomObj = this.rooms.get(roomNum);
          if (roomObj) {
            roomObj.clean = true;
            roomObj.cleaner_inside = false;
          }
        }
        return { kind: 'cleaning.finished', room: roomNum };
      }

      case 'repair.finished': {
        const roomNum = Number(data.room);
        if (Number.isFinite(roomNum)) {
          if (this.activeRepair?.room === roomNum) {
            this.activeRepair = null;
          }
          this.roomsNeedingRepair.delete(roomNum);
          this.unsafeRooms.delete(roomNum);
        }
        return { kind: 'repair.finished', room: roomNum };
      }

      case 'notice': {
        this.metrics.notices += 1;
        const notice = {
          event_id: eventId,
          occurred_at: occurredAt ?? this.hotelTime,
          text: data.text ?? String(event.text ?? ''),
          parsed: null,
          autoHandled: false,
          acknowledged: false,
          lastRemindedAt: null,
        };
        this.notices.push(notice);
        return { kind: 'notice', notice };
      }

      default:
        return { kind: 'unknown', type, data };
    }
    return null;
  }

  saveNotices() {
    if (!this.noticesFile) return;
    try {
      fs.mkdirSync(path.dirname(this.noticesFile), { recursive: true });
      fs.writeFileSync(this.noticesFile, JSON.stringify(this.notices, null, 2), 'utf8');
    } catch {
      // Non-fatal
    }
  }

  toJSON() {
    return {
      savedAt: new Date().toISOString(),
      hotelTime: this.hotelTime,
      dayFinished: this.dayFinished,
      lastEventId: this.lastEventId,
      paused: this.paused,
      cleaningPaused: this.cleaningPaused,
      cleanerCapacity: this.cleanerCapacity,
      repairCapacity: this.repairCapacity,
      rooms: [...this.rooms.entries()],
      bookings: [...this.bookings.entries()],
      processedEventIds: [...this.processedEventIds],
      dirtySince: [...this.dirtySince.entries()],
      activeCleanings: [...this.activeCleanings.entries()],
      roomsNeedingRepair: [...this.roomsNeedingRepair.entries()],
      activeRepair: this.activeRepair,
      unsafeRooms: [...this.unsafeRooms],
      blockedRooms: [...this.blockedRooms.entries()],
      blockedFloors: [...this.blockedFloors.entries()],
      reservedRooms: [...this.reservedRooms.entries()],
      pendingMessages: [...this.pendingMessages.entries()],
      repliedMessageIds: [...this.repliedMessageIds],
      repliedMessages: this.repliedMessages,
      pendingBookingRepairs: [...this.pendingBookingRepairs.entries()],
      notices: this.notices,
      metrics: this.metrics,
    };
  }

  save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.toJSON(), null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch {
      // Non-fatal persistence error
    }
    this.saveNotices();
  }

  load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return false;
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.hotelTime = data.hotelTime ?? null;
      this.dayFinished = Boolean(data.dayFinished);
      this.lastEventId = Number(data.lastEventId ?? 0);
      this.paused = Boolean(data.paused);
      this.cleaningPaused = Boolean(data.cleaningPaused);
      this.cleanerCapacity = Number(data.cleanerCapacity ?? this.defaultCleanerCapacity);
      this.repairCapacity = Number(data.repairCapacity ?? this.defaultRepairCapacity);
      this.rooms = new Map(data.rooms ?? []);
      this.bookings = new Map(data.bookings ?? []);
      this.processedEventIds = new Set(data.processedEventIds ?? []);
      this.dirtySince = new Map(data.dirtySince ?? []);
      this.activeCleanings = new Map(data.activeCleanings ?? []);
      this.roomsNeedingRepair = new Map(data.roomsNeedingRepair ?? []);
      this.activeRepair = data.activeRepair ?? null;
      this.unsafeRooms = new Set(data.unsafeRooms ?? []);
      this.blockedRooms = new Map(data.blockedRooms ?? []);
      this.blockedFloors = new Map(data.blockedFloors ?? []);
      this.reservedRooms = new Map(data.reservedRooms ?? []);
      this.pendingMessages = new Map(data.pendingMessages ?? []);
      this.repliedMessageIds = new Set(data.repliedMessageIds ?? []);
      this.repliedMessages = data.repliedMessages ?? [];
      this.pendingBookingRepairs = new Map(data.pendingBookingRepairs ?? []);
      this.notices = data.notices ?? [];
      this.metrics = { ...this.metrics, ...(data.metrics ?? {}) };
      return true;
    } catch {
      return false;
    }
  }
}
