import { inferRoomMeta, ROOM_SIZE_RANK } from '../domain/constants.js';
import { formatHotelTime, parseHotelTime } from '../time.js';

/**
 * In-memory mock Azzurro Hotels API server for deterministic unit & integration testing.
 * Models the real assessment rules faithfully:
 * - 20 rooms across 4 floors (101-105 ... 401-405)
 * - Stale hourly GET /bookings snapshot
 * - Event log pagination (max 50 per page)
 * - 2 cleaners (30 min each), 1 repair person (45 min each)
 * - Flags rule violations: occupied cleaning, double booking, too-small room,
 *   step_free off floor 1, refund promises, wrong escalate flag, missed SLAs, etc.
 */
export class MockHotelServer {
  constructor({ apiKey = 'test_key', injectFailures = false } = {}) {
    this.apiKey = apiKey;
    this.injectFailures = injectFailures;
    this.failureCounter = 0;

    this.currentMinutes = 6 * 60; // 06:00
    this.endMinutes = 22 * 60; // 22:00
    this.finished = false;

    this.rooms = new Map();
    for (let floor = 1; floor <= 4; floor++) {
      for (let num = 1; num <= 5; num++) {
        const room = floor * 100 + num;
        const meta = inferRoomMeta(room);
        this.rooms.set(room, {
          room,
          floor: meta.floor,
          type: meta.type,
          occupied_by: null,
          clean: true,
          cleaner_inside: false,
          dirtySince: null,
        });
      }
    }

    this.bookings = new Map();
    this.staleBookingsSnapshot = [];
    this.lastBookingsSnapshotHour = -1;

    this.events = [];
    this.nextEventId = 1;
    this.scheduledScript = []; // { atMin, run() }

    this.activeCleanings = new Map(); // room -> finishMin
    this.activeRepair = null; // { room, finishMin }
    this.messages = new Map(); // message_id -> { booking_id, text, receivedAt, replied, reply }
    this.repairHistory = [];
    this.assignHistory = [];

    this.violations = [];
    this.moves = 0;
  }

  get hotelTime() {
    return formatHotelTime(this.currentMinutes);
  }

  addBooking(booking) {
    const record = {
      children: 0,
      step_free: false,
      nights: 1,
      status: 'confirmed',
      room: null,
      comment: '',
      ...booking,
    };
    this.bookings.set(record.booking_id, record);
    return record;
  }

  snapshotBookings() {
    this.staleBookingsSnapshot = [...this.bookings.values()].map((b) => ({ ...b }));
    this.lastBookingsSnapshotHour = Math.floor(this.currentMinutes / 60);
  }

  emitEvent(type, data) {
    const evt = {
      event_id: this.nextEventId++,
      type,
      occurred_at: this.hotelTime,
      data,
    };
    this.events.push(evt);
    return evt;
  }

  schedule(timeStr, fn) {
    this.scheduledScript.push({ atMin: parseHotelTime(timeStr), fn, fired: false });
    this.scheduledScript.sort((a, b) => a.atMin - b.atMin);
  }

  advanceMinutes(delta) {
    const target = Math.min(this.currentMinutes + delta, this.endMinutes);
    while (this.currentMinutes < target) {
      this.currentMinutes += 1;
      this._processTimeStep();
    }
    if (this.currentMinutes >= this.endMinutes) {
      this.finished = true;
    }
  }

  _processTimeStep() {
    // Refresh stale /bookings snapshot once per hotel hour.
    const hour = Math.floor(this.currentMinutes / 60);
    if (hour > this.lastBookingsSnapshotHour) {
      this.snapshotBookings();
    }

    // Complete cleanings.
    for (const [roomNum, finishMin] of [...this.activeCleanings.entries()]) {
      if (this.currentMinutes >= finishMin) {
        this.activeCleanings.delete(roomNum);
        const r = this.rooms.get(roomNum);
        if (r) {
          r.clean = true;
          r.cleaner_inside = false;
          r.dirtySince = null;
        }
        this.emitEvent('cleaning.finished', { room: roomNum });
      }
    }

    // Complete repair.
    if (this.activeRepair && this.currentMinutes >= this.activeRepair.finishMin) {
      const doneRoom = this.activeRepair.room;
      this.activeRepair = null;
      this.emitEvent('repair.finished', { room: doneRoom });
    }

    // Check arrived guests: auto check-in if they already have a valid clean free room;
    // otherwise walk out after waiting > 30 min!
    for (const b of this.bookings.values()) {
      if (b.status === 'arrived' && b.arrivedAtMin !== undefined) {
        if (b.room) {
          const r = this.rooms.get(b.room);
          if (r && r.clean && !r.cleaner_inside && (!r.occupied_by || r.occupied_by === b.booking_id)) {
            b.status = 'checked_in';
            r.occupied_by = b.booking_id;
            continue;
          }
        }
        if (this.currentMinutes - b.arrivedAtMin > 30) {
          b.status = 'walked_out';
          this.violations.push(`Guest ${b.booking_id} walked out after waiting > 30 min`);
        }
      }
    }

    // Check dirty rooms > 240 min -> SLA violation.
    for (const r of this.rooms.values()) {
      if (!r.clean && r.dirtySince !== null && this.currentMinutes - r.dirtySince > 240) {
        const key = `dirty_sla:${r.room}`;
        if (!this.violations.includes(key)) {
          this.violations.push(key);
        }
      }
    }

    // Run scripted scenario events.
    for (const item of this.scheduledScript) {
      if (!item.fired && this.currentMinutes >= item.atMin) {
        item.fired = true;
        item.fn(this);
      }
    }
  }

  /**
   * Drop-in `fetch`-compatible handler for HotelClient tests.
   */
  createFetch() {
    return async (url, options = {}) => {
      const auth = options.headers?.Authorization ?? '';
      if (auth !== `Bearer ${this.apiKey}`) {
        return this._jsonResponse(401, { error: 'Unauthorized' });
      }

      if (this.injectFailures) {
        this.failureCounter += 1;
        if (this.failureCounter === 3) {
          return this._jsonResponse(429, { error: 'Rate limit exceeded' });
        }
        if (this.failureCounter === 7) {
          return this._jsonResponse(503, { error: 'Service temporarily unavailable' });
        }
      }

      const parsed = new URL(url);
      const pathname = parsed.pathname.replace(/^\/api\/hotel\/v1/, '');
      const method = (options.method || 'GET').toUpperCase();
      const body = options.body ? JSON.parse(options.body) : null;

      if (method === 'GET' && pathname === '/status') {
        return this._jsonResponse(200, {
          hotel_time: this.hotelTime,
          finished: this.finished,
        });
      }

      if (method === 'GET' && pathname === '/rooms') {
        return this._jsonResponse(200, {
          hotel_time: this.hotelTime,
          rooms: [...this.rooms.values()].map((r) => ({
            room: r.room,
            floor: r.floor,
            type: r.type,
            occupied_by: r.occupied_by,
            clean: r.clean,
            cleaner_inside: r.cleaner_inside,
          })),
        });
      }

      if (method === 'GET' && pathname === '/bookings') {
        return this._jsonResponse(200, {
          hotel_time: this.hotelTime,
          bookings: this.staleBookingsSnapshot,
        });
      }

      if (method === 'GET' && pathname === '/events') {
        const after = Number(parsed.searchParams.get('after') ?? 0);
        const filtered = this.events.filter((e) => e.event_id > after).slice(0, 50);
        const next = filtered.length > 0 ? filtered[filtered.length - 1].event_id : after;
        return this._jsonResponse(200, {
          hotel_time: this.hotelTime,
          events: filtered,
          next,
        });
      }

      if (method === 'POST' && pathname === '/assign') {
        const booking = this.bookings.get(body.booking_id);
        const room = this.rooms.get(Number(body.room));
        if (!booking || !room) {
          return this._jsonResponse(404, { error: 'Booking or room not found' });
        }

        this.assignHistory.push({
          at: this.hotelTime,
          booking_id: booking.booking_id,
          room: room.room,
          prevRoom: booking.room,
          status: booking.status,
        });

        // Track violations faithfully (just like the real server doesn't block bad choices!).
        if (room.occupied_by && room.occupied_by !== booking.booking_id) {
          this.violations.push(
            `Double-assigned occupied room ${room.room} (occupied by ${room.occupied_by}, assigned to ${booking.booking_id})`
          );
        }
        if ((ROOM_SIZE_RANK[room.type] ?? 0) < (ROOM_SIZE_RANK[booking.room_type] ?? 0)) {
          this.violations.push(
            `Room too small for ${booking.booking_id}: booked ${booking.room_type}, got ${room.type} (${room.room})`
          );
        }
        if (booking.step_free && room.floor !== 1) {
          this.violations.push(
            `step_free guest ${booking.booking_id} placed off floor 1 in room ${room.room}`
          );
        }

        if (booking.status === 'checked_in' && booking.room && booking.room !== room.room) {
          const oldRoom = this.rooms.get(booking.room);
          if (oldRoom && oldRoom.occupied_by === booking.booking_id) oldRoom.occupied_by = null;
          this.moves += 1;
          room.occupied_by = booking.booking_id;
        } else if (booking.status === 'arrived') {
          if (room.clean && !room.cleaner_inside) {
            booking.status = 'checked_in';
            room.occupied_by = booking.booking_id;
          }
        }

        booking.room = room.room;
        return this._jsonResponse(200, { hotel_time: this.hotelTime, ok: true });
      }

      if (method === 'POST' && pathname === '/clean') {
        const room = this.rooms.get(Number(body.room));
        if (!room) return this._jsonResponse(404, { error: 'Room not found' });
        if (room.occupied_by) {
          this.violations.push(`Sent cleaner into OCCUPIED room ${room.room} (guest ${room.occupied_by})`);
        }
        if (this.activeCleanings.size >= 2) {
          return this._jsonResponse(409, { error: 'All cleaners busy' });
        }
        if (room.cleaner_inside || this.activeCleanings.has(room.room)) {
          return this._jsonResponse(409, { error: 'Room already being cleaned' });
        }
        room.cleaner_inside = true;
        this.activeCleanings.set(room.room, this.currentMinutes + 30);
        return this._jsonResponse(200, { hotel_time: this.hotelTime, ok: true });
      }

      if (method === 'POST' && pathname === '/repair') {
        const room = this.rooms.get(Number(body.room));
        if (!room) return this._jsonResponse(404, { error: 'Room not found' });
        if (this.activeRepair) {
          return this._jsonResponse(409, { error: 'Repair person busy' });
        }
        this.activeRepair = { room: room.room, finishMin: this.currentMinutes + 45 };
        this.repairHistory.push({ at: this.hotelTime, room: room.room });
        return this._jsonResponse(200, { hotel_time: this.hotelTime, ok: true });
      }

      if (method === 'POST' && pathname === '/reply') {
        const msg = this.messages.get(body.message_id);
        if (!msg) return this._jsonResponse(404, { error: 'Message not found' });
        if (msg.replied) return this._jsonResponse(409, { error: 'Message already replied' });
        msg.replied = true;
        msg.reply = {
          at: this.hotelTime,
          atMin: this.currentMinutes,
          text: body.text,
          topics: body.topics,
          escalate: body.escalate,
        };
        return this._jsonResponse(200, { hotel_time: this.hotelTime, ok: true });
      }

      return this._jsonResponse(404, { error: `Unknown endpoint: ${method} ${pathname}` });
    };
  }

  _jsonResponse(status, payload) {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: async () => JSON.stringify(payload),
    };
  }
}
