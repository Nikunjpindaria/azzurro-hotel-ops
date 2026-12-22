import { HotelState } from '../state/hotelState.js';
import { CommandBus } from './commandBus.js';
import { parseBookingConstraints } from '../domain/commentParser.js';
import { analyzeMessage, assertNoRefundPromise } from '../domain/messageParser.js';
import { parseNotice } from '../domain/noticeParser.js';
import {
  checkHardConstraints,
  findBestRoom,
  getStayingOccupantBookingId,
  isActiveBooking,
  isStayingStatus,
  isWaitingArrival,
  mustMoveStayingGuest,
  sortBookingsForAllocation,
} from '../domain/roomAllocator.js';
import { SLA_MINUTES, JOB_DURATION_MINUTES } from '../domain/constants.js';
import { formatHotelTime, minutesBetween, parseHotelTime, slaMinutesRemaining } from '../time.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractArray(payload, keys) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const k of keys) {
    if (Array.isArray(payload[k])) return payload[k];
  }
  return [];
}

function isDayFinishedResponse(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.finished === true || status.done === true || status.day_finished === true) return true;
  if (status.day_over === true || status.complete === true || status.ended === true) return true;
  const s = String(status.status ?? status.state ?? '').toLowerCase();
  return s === 'finished' || s === 'done' || s === 'ended' || s === 'completed' || s === 'complete';
}

/**
 * Autonomous hotel operations controller.
 *
 * Tick priority order:
 *  1. Live operator commands (if any queued via CLI)
 *  2. Poll /status & paginate all new /events
 *  3. Refresh /rooms (and stale /bookings periodically as safety net)
 *  4. Handle notices (auto-apply high-confidence closures; alert loudly on novel notices)
 *  5. Reply to urgent safety messages FIRST, then all other messages
 *  6. Move staying guests ONLY when legally/safely required (blocked/unsafe/hard constraint)
 *  7. Assign clean rooms to waiting/arriving guests (with pre-arrival swap if needed)
 *  8. Dispatch repair person (1 slot, safety first, then occupied, then unoccupied)
 *  9. Pre-assign future bookings (scarcity-aware best fit, respecting comments)
 * 10. Dispatch cleaners (2 slots, NEVER occupied, prioritize waiting/needed/oldest SLA)
 */
export class HotelAgent {
  constructor({ client, config, logger, state = null, commandBus = null }) {
    this.client = client;
    this.config = config;
    this.logger = logger;
    this.state =
      state ??
      new HotelState({
        dataDir: config.dataDir,
        cleanerCapacity: config.cleanerCapacity,
        repairCapacity: config.repairCapacity,
      });
    this.commandBus = commandBus ?? (config.dataDir ? new CommandBus(config.dataDir) : null);
    this.logger?.setHotelTimeGetter?.(() => this.state.hotelTime ?? '--:--');

    this.running = false;
    this.lastRoomsRefreshMs = 0;
    this.lastBookingsRefreshMs = 0;
    this.lastHeartbeatTime = null;
    this.loggedUnparsedComments = new Set();
    this.lastStatusSnapshot = null;
  }

  async initialize({ fresh = false } = {}) {
    if (!fresh && this.config.resumeFromState) {
      const loaded = this.state.load();
      if (loaded) {
        this.logger.info('Resumed persisted hotel state', {
          hotel_time: this.state.hotelTime,
          lastEventId: this.state.lastEventId,
          bookings: this.state.bookings.size,
          replied: this.state.repliedMessageIds.size,
        });
      }
    }

    // Check status and detect if server rolled back to a fresh day.
    const status = await this.pollStatus();
    if (this.state.hotelTime && status?.hotel_time) {
      // Handled inside pollStatus -> reset already occurred if rolled back.
    }

    await this.pollRooms(true);
    await this.pollBookings(true);
    await this.pollEvents();
    this.state.save();
  }

  async run({ fresh = false } = {}) {
    this.running = true;
    await this.initialize({ fresh });

    this.logger.info('HotelAgent started', {
      apiUrl: this.config.apiUrl,
      maxRps: this.config.maxRequestsPerSecond,
      cleanerCapacity: this.state.cleanerCapacity,
      repairCapacity: this.state.repairCapacity,
      rooms: this.state.rooms.size,
      bookings: this.state.bookings.size,
    });

    while (this.running) {
      try {
        await this.tick();
        if (this.state.dayFinished) {
          this.logger.info('Hotel day has finished! Saving final state and exiting.', this.state.metrics);
          this.state.save();
          break;
        }
      } catch (err) {
        this.logger.error('Error in agent tick (will continue)', {
          error: err.message,
          status: err.status,
        });
      }

      await sleep(this.config.pollIntervalMs);
    }

    this.state.save();
    this.logger.info('HotelAgent stopped cleanly', {
      metrics: this.state.metrics,
      apiStats: this.client.stats,
    });
  }

  stop() {
    this.running = false;
  }

  async tick() {
    // 1. Process any live operator commands first.
    if (this.commandBus) {
      await this.processOperatorCommands();
    }

    // 2. Poll server status and all new events.
    await this.pollStatus();
    if (this.state.dayFinished) return;

    await this.pollEvents();

    // 3. Refresh /rooms regularly and /bookings periodically (never clobbering newer event state).
    const nowMs = Date.now();
    if (nowMs - this.lastRoomsRefreshMs >= this.config.roomsRefreshIntervalMs) {
      await this.pollRooms();
    }
    if (nowMs - this.lastBookingsRefreshMs >= this.config.bookingsRefreshIntervalMs) {
      await this.pollBookings();
    }

    // Reconcile stale cleaning/repair locks in case an event was ever missed.
    this.reconcileStaleJobs();

    // Release any temporary notice room/floor blocks whose window has expired.
    this.releaseExpiredBlocks();

    // Emit periodic reminders for unacknowledged notices.
    this.remindPendingNotices();

    if (this.state.paused) {
      this.state.save();
      return;
    }

    // 4. Reply to messages immediately (safety first!).
    await this.processMessages();

    // 5. Evacuate/relocate staying guests ONLY if strictly required (blocked/unsafe/hard constraint).
    await this.relocateRequiredStayingGuests();

    // 6. Assign clean suitable rooms to arrived/waiting guests (highest urgency!).
    await this.assignWaitingArrivals();

    // 7. Dispatch repair person (1 slot, prioritized by safety -> occupied -> unoccupied).
    await this.dispatchRepairs();

    // 8. Pre-assign upcoming future bookings (scarcity-aware best fit, respecting comments).
    await this.preAssignUpcomingBookings();

    // 9. Dispatch cleaners (2 slots, never occupied rooms, priority -> SLA).
    await this.dispatchCleaners();

    // Heartbeat log every 30 hotel minutes.
    this.maybeLogHeartbeat();

    this.state.save();
  }

  async pollStatus() {
    const res = await this.client.getStatus();
    if (!this.state.schemaLogged.status) {
      this.state.schemaLogged.status = true;
      this.logger.info('Status payload schema', { keys: Object.keys(res || {}), sample: res });
    }
    this.lastStatusSnapshot = res;

    if (res?.hotel_time !== undefined) {
      const rolledBack = this.state.updateHotelTime(res.hotel_time);
      if (rolledBack) {
        this.logger.warn('Detected hotel_time rollback — resetting state for new day!', {
          newTime: res.hotel_time,
        });
        this.state.reset();
        this.state.updateHotelTime(res.hotel_time);
      }
    }

    if (isDayFinishedResponse(res)) {
      this.state.dayFinished = true;
    }
    return res;
  }

  async pollRooms(force = false) {
    const res = await this.client.getRooms();
    this.lastRoomsRefreshMs = Date.now();
    if (!this.state.schemaLogged.rooms) {
      this.state.schemaLogged.rooms = true;
      const sampleList = extractArray(res, ['rooms', 'data', 'items']);
      this.logger.info('Rooms payload schema', {
        keys: Object.keys(res || {}),
        count: sampleList.length,
        sampleRoom: sampleList[0] ?? null,
      });
    }
    if (res?.hotel_time !== undefined) {
      this.state.updateHotelTime(res.hotel_time);
    }
    const list = extractArray(res, ['rooms', 'data', 'items']);
    if (force || list.length > 0) {
      this.state.syncRooms(list, this.state.hotelTime);
    }
  }

  async pollBookings(force = false) {
    const res = await this.client.getBookings(1);
    this.lastBookingsRefreshMs = Date.now();
    if (!this.state.schemaLogged.bookings) {
      this.state.schemaLogged.bookings = true;
      const sampleList = extractArray(res, ['bookings', 'data', 'items']);
      this.logger.info('Bookings payload schema', {
        keys: Object.keys(res || {}),
        count: sampleList.length,
        page: res?.page ?? 1,
        pages: res?.pages ?? 1,
        report_time: res?.report_time ?? null,
        sampleBooking: sampleList[0] ?? null,
      });
    }
    if (res?.hotel_time !== undefined) {
      this.state.updateHotelTime(res.hotel_time);
    }

    const allBookings = [...extractArray(res, ['bookings', 'data', 'items'])];
    const totalPages = Number(res?.pages ?? res?.total_pages ?? 1);
    if (Number.isFinite(totalPages) && totalPages > 1) {
      for (let page = 2; page <= Math.min(totalPages, 25); page++) {
        const pageRes = await this.client.getBookings(page);
        if (pageRes?.hotel_time !== undefined) {
          this.state.updateHotelTime(pageRes.hotel_time);
        }
        const pageList = extractArray(pageRes, ['bookings', 'data', 'items']);
        if (pageList.length === 0) break;
        allBookings.push(...pageList);
      }
    }

    if (allBookings.length > 0 || force) {
      const { added, updated } = this.state.syncBookingsSnapshot(allBookings);
      if (added > 0 || updated > 0) {
        this.logger.debug('Synced bookings snapshot', {
          pages: totalPages,
          totalFetched: allBookings.length,
          added,
          updated,
        });
      }
      this.auditComments();
    }
  }

  async pollEvents() {
    let safetyLoops = 0;
    while (safetyLoops < 20) {
      safetyLoops += 1;
      const cursor = this.state.lastEventId;
      const res = await this.client.getEvents(cursor);

      if (!this.state.schemaLogged.events) {
        this.state.schemaLogged.events = true;
        const sampleEvents = extractArray(res, ['events', 'data', 'items']);
        this.logger.info('Events payload schema', {
          keys: Object.keys(res || {}),
          count: sampleEvents.length,
          sampleEvent: sampleEvents[0] ?? null,
        });
      }

      if (res?.hotel_time !== undefined) {
        this.state.updateHotelTime(res.hotel_time);
      }

      const events = extractArray(res, ['events', 'data', 'items']);
      if (events.length === 0) break;

      let progressed = false;
      for (const evt of events) {
        const result = this.state.applyEvent(evt);
        if (result) {
          progressed = true;
          this.onEventApplied(evt, result);
        }
      }

      // Compute next cursor carefully across possible API field names.
      const nextCursorRaw = res?.next ?? res?.next_after ?? res?.nextCursor;
      const nextCursor = nextCursorRaw !== undefined && nextCursorRaw !== null ? Number(nextCursorRaw) : null;
      if (nextCursor !== null && Number.isFinite(nextCursor) && nextCursor > this.state.lastEventId) {
        this.state.lastEventId = nextCursor;
        progressed = true;
      }

      // Stop if fewer than a full page returned or cursor did not advance.
      if (events.length < 50 && (!progressed || nextCursor === null || nextCursor <= cursor)) {
        break;
      }
      if (!progressed && (nextCursor === null || nextCursor <= cursor)) {
        break;
      }
    }
  }

  onEventApplied(event, result) {
    switch (result.kind) {
      case 'booking.created.duplicate':
        this.logger.debug('Ignored duplicate booking.created event', { booking_id: result.bookingId });
        break;
      case 'booking.created':
      case 'booking.changed': {
        const b = this.state.bookings.get(result.bookingId);
        // If a pre-assigned (not yet arrived) booking changed, verify its room still satisfies constraints!
        if (result.kind === 'booking.changed' && b && b.room && !isStayingStatus(b.status) && isActiveBooking(b.status)) {
          const roomObj = this.state.rooms.get(Number(b.room));
          if (roomObj) {
            const check = checkHardConstraints(b, roomObj, this.state);
            if (!check.valid) {
              this.logger.warn('Pre-assigned room violates updated booking constraints; clearing for reassignment', {
                booking_id: b.booking_id,
                oldRoom: b.room,
                reasons: check.reasons,
              });
              b.room = null;
            }
          }
        }
        this.logger.info(`Event ${result.kind}`, {
          booking_id: result.bookingId,
          guest: b?.guest,
          room_type: b?.room_type,
          step_free: b?.step_free,
          comment: b?.comment,
        });
        this.auditComments(result.bookingId);
        break;
      }
      case 'booking.cancelled':
        this.logger.info('Event booking.cancelled', { booking_id: result.bookingId });
        break;
      case 'guest.arrived': {
        const b = this.state.bookings.get(result.bookingId);
        this.logger.info('Event guest.arrived', {
          booking_id: result.bookingId,
          guest: b?.guest,
          room: b?.room,
          status: b?.status,
          step_free: b?.step_free,
          room_type: b?.room_type,
          comment: b?.comment,
        });
        break;
      }
      case 'guest.checked_out.duplicate':
        this.logger.debug('Ignored duplicate guest.checked_out event', {
          booking_id: result.bookingId,
          room: result.room,
        });
        break;
      case 'guest.checked_out':
        this.logger.info('Event guest.checked_out', {
          booking_id: result.bookingId,
          room: result.room,
        });
        break;
      case 'message.received': {
        const msg = this.state.pendingMessages.get(result.messageId);
        this.logger.info('Event message.received', {
          message_id: result.messageId,
          booking_id: result.bookingId,
          text: msg?.text,
        });
        break;
      }
      case 'cleaning.finished':
        this.logger.info('Event cleaning.finished', { room: result.room });
        break;
      case 'repair.finished':
        this.logger.info('Event repair.finished', { room: result.room });
        break;
      case 'notice':
        this.handleNoticeEvent(result.notice);
        break;
      case 'unknown':
        this.logger.warn('Unhandled event type', { type: result.type, data: result.data });
        break;
    }
  }

  handleNoticeEvent(notice) {
    const parsed = parseNotice(notice.text);
    notice.parsed = parsed;

    this.logger.alert(`MID-DAY NOTICE RECEIVED (event #${notice.event_id})`, {
      occurred_at: notice.occurred_at,
      deadline: parsed.deadline,
      confidence: parsed.confidence,
      autoApplicable: parsed.autoApplicable,
      text: notice.text,
      actions: parsed.actions,
    });

    if (parsed.autoApplicable) {
      for (const action of parsed.actions) {
        this.applyStructuredDirective(action, 'notice');
      }
      notice.autoHandled = true;
      notice.acknowledged = !parsed.needsAttention;
      this.logger.info('Notice actions auto-applied', {
        event_id: notice.event_id,
        actions: parsed.actions,
      });
    } else if (parsed.actions.length > 0 && parsed.confidence === 'medium') {
      // Medium-confidence capacity reductions are safe and non-destructive to apply automatically,
      // while still flagging for human verification!
      for (const action of parsed.actions) {
        if (action.type === 'set_cleaners' || action.type === 'set_repairs') {
          this.applyStructuredDirective(action, 'notice');
          notice.autoHandled = true;
        }
      }
    }

    if (parsed.needsAttention) {
      this.logger.warn(
        'Operator attention recommended for this notice! Use `npm run cli -- notices` and CLI overrides if needed.',
        { event_id: notice.event_id, deadline: parsed.deadline }
      );
    }

    this.state.saveNotices();
  }

  applyStructuredDirective(action, source = 'operator') {
    const now = this.state.hotelTime;
    switch (action.type) {
      case 'block_room': {
        const unblockAt =
          action.deadline && action.durationMinutes
            ? formatHotelTime(parseHotelTime(action.deadline) + action.durationMinutes)
            : null;
        this.state.blockedRooms.set(Number(action.room), {
          reason: action.reason || 'blocked',
          source,
          at: now,
          deadline: action.deadline ?? null,
          unblockAt,
          requireClean: Boolean(action.requireClean),
        });
        // Drop pre-assignment on any not-yet-arrived booking for this room.
        for (const b of this.state.bookings.values()) {
          if (Number(b.room) === Number(action.room) && !isStayingStatus(b.status) && isActiveBooking(b.status)) {
            b.room = null;
          }
        }
        break;
      }
      case 'unblock_room':
        this.state.blockedRooms.delete(Number(action.room));
        this.state.reservedRooms.delete(Number(action.room));
        break;
      case 'block_floor': {
        const unblockAt =
          action.deadline && action.durationMinutes
            ? formatHotelTime(parseHotelTime(action.deadline) + action.durationMinutes)
            : null;
        this.state.blockedFloors.set(Number(action.floor), {
          reason: action.reason || 'blocked',
          source,
          at: now,
          deadline: action.deadline ?? null,
          unblockAt,
          requireClean: Boolean(action.requireClean),
        });
        for (const b of this.state.bookings.values()) {
          const r = b.room ? this.state.rooms.get(Number(b.room)) : null;
          if (r && r.floor === Number(action.floor) && !isStayingStatus(b.status) && isActiveBooking(b.status)) {
            b.room = null;
          }
        }
        break;
      }
      case 'unblock_floor':
        this.state.blockedFloors.delete(Number(action.floor));
        break;
      case 'reserve_room':
        this.state.reservedRooms.set(Number(action.room), {
          reason: action.reason || 'reserved',
          at: now,
        });
        break;
      case 'set_cleaners':
        this.state.cleanerCapacity = Math.max(0, Number(action.capacity));
        break;
      case 'set_repairs':
        this.state.repairCapacity = Math.max(0, Number(action.capacity));
        break;
    }
  }

  releaseExpiredBlocks() {
    const nowMin = parseHotelTime(this.state.hotelTime);
    if (nowMin === null) return;
    for (const [roomNum, info] of [...this.state.blockedRooms.entries()]) {
      if (!info.unblockAt) continue;
      const targetMin = parseHotelTime(info.unblockAt);
      if (targetMin !== null && nowMin >= targetMin) {
        this.state.blockedRooms.delete(roomNum);
        this.logger.info(`Temporary notice block expired; unblocked room ${roomNum}`, {
          unblockAt: info.unblockAt,
        });
      }
    }
    for (const [floor, info] of [...this.state.blockedFloors.entries()]) {
      if (!info.unblockAt) continue;
      const targetMin = parseHotelTime(info.unblockAt);
      if (targetMin !== null && nowMin >= targetMin) {
        this.state.blockedFloors.delete(floor);
        this.logger.info(`Temporary notice block expired; unblocked floor ${floor}`, {
          unblockAt: info.unblockAt,
        });
      }
    }
  }

  remindPendingNotices() {
    const now = this.state.hotelTime;
    for (const notice of this.state.notices) {
      if (notice.acknowledged) continue;
      const ref = notice.lastRemindedAt ?? notice.occurred_at;
      const elapsed = minutesBetween(ref, now);
      if (elapsed !== null && elapsed >= 20) {
        notice.lastRemindedAt = now;
        this.logger.warn(`UNACKNOWLEDGED NOTICE #${notice.event_id}`, {
          deadline: notice.parsed?.deadline,
          text: notice.text,
        });
      }
    }
  }

  auditComments(onlyBookingId = null) {
    const list = onlyBookingId
      ? [this.state.bookings.get(onlyBookingId)].filter(Boolean)
      : [...this.state.bookings.values()];
    for (const b of list) {
      if (!b.comment || !isActiveBooking(b.status)) continue;
      if (this.loggedUnparsedComments.has(`${b.booking_id}:${b.comment}`)) continue;
      const c = parseBookingConstraints(b);
      if (c.hasUnparsedComment) {
        this.loggedUnparsedComments.add(`${b.booking_id}:${b.comment}`);
        this.logger.warn('Unparsed booking comment (review manually)', {
          booking_id: b.booking_id,
          guest: b.guest,
          comment: b.comment,
        });
      }
    }
  }

  reconcileStaleJobs() {
    const now = this.state.hotelTime;
    if (!now) return;

    // Release cleaning slots that appear finished or severely overdue without server signal.
    for (const [roomNum, info] of [...this.state.activeCleanings.entries()]) {
      const elapsed = minutesBetween(info.startedAt, now);
      const room = this.state.rooms.get(roomNum);
      if (elapsed !== null && elapsed >= JOB_DURATION_MINUTES.CLEANING + 20) {
        if (room?.clean && !room?.cleaner_inside) {
          this.logger.warn(`Releasing finished cleaning lock for room ${roomNum}`, { elapsed });
          this.state.activeCleanings.delete(roomNum);
        } else if (elapsed >= JOB_DURATION_MINUTES.CLEANING + 45 && !room?.cleaner_inside) {
          this.logger.warn(`Releasing stale cleaning lock for room ${roomNum} (no finish event)`, {
            elapsed,
          });
          this.state.activeCleanings.delete(roomNum);
        }
      }
    }

    // Release active repair if severely past expected duration (safety net against missed event).
    if (this.state.activeRepair) {
      const elapsed = minutesBetween(this.state.activeRepair.startedAt, now);
      if (elapsed !== null && elapsed >= JOB_DURATION_MINUTES.REPAIR + 35) {
        this.logger.warn(
          `Releasing stale repair lock for room ${this.state.activeRepair.room} (no repair.finished event)`,
          { elapsed }
        );
        this.state.activeRepair = null;
      }
    }
  }

  /**
   * Processes pending guest messages: safety messages FIRST (30-min SLA),
   * then oldest normal messages (2-hour SLA).
   */
  async processMessages() {
    if (this.state.pendingMessages.size === 0) return;

    const entries = [...this.state.pendingMessages.values()].map((msg) => {
      const booking = msg.booking_id ? this.state.bookings.get(msg.booking_id) : null;
      const analysis = analyzeMessage(msg.text, {
        guestName: booking?.guest ?? null,
        assignedRoom: booking?.room ?? null,
        bookingStatus: booking?.status ?? null,
      });
      return { msg, booking, analysis };
    });

    // Prioritize safety messages, then refund/escalations, then oldest received_at!
    entries.sort((a, b) => {
      if (a.analysis.isSafety !== b.analysis.isSafety) return a.analysis.isSafety ? -1 : 1;
      if (a.analysis.escalate !== b.analysis.escalate) return a.analysis.escalate ? -1 : 1;
      const ta = minutesBetween('00:00', a.msg.received_at) ?? 0;
      const tb = minutesBetween('00:00', b.msg.received_at) ?? 0;
      return ta - tb;
    });

    for (const { msg, booking, analysis } of entries) {
      if (this.state.repliedMessageIds.has(msg.message_id)) {
        this.state.pendingMessages.delete(msg.message_id);
        continue;
      }

      const targetRoom = analysis.mentionedRoom ?? (booking?.room ? Number(booking.room) : null);

      // Handle repair queueing BEFORE replying so state reflects the issue immediately.
      // IMPORTANT: Per assessment rule ("Do not move guests without a good reason"),
      // we do NOT automatically move staying guests on a guest message — we reply urgently
      // (with escalate=true for safety/refund) and dispatch the repair person!
      if (analysis.needsRepair) {
        if (targetRoom) {
          this.state.queueRepair(targetRoom, {
            reason: msg.text.slice(0, 120),
            requestedAt: msg.received_at ?? this.state.hotelTime,
            isSafety: analysis.isSafety,
            bookingId: msg.booking_id,
          });
        } else if (msg.booking_id) {
          this.state.pendingBookingRepairs.set(msg.booking_id, {
            reason: msg.text.slice(0, 120),
            requestedAt: msg.received_at ?? this.state.hotelTime,
            isSafety: analysis.isSafety,
          });
        }
      }

      // If severe safety hazard and guest is staying, try relocating to a clean safe room first!
      let movedToRoom = null;
      if (analysis.shouldMoveIfUnsafe && booking && isStayingStatus(booking.status) && targetRoom) {
        this.state.unsafeRooms.add(targetRoom);
        const alt = findBestRoom(booking, this.state, {
          requireClean: true,
          allowPreAssignedSwap: true,
          excludeRooms: new Set([targetRoom]),
        });
        if (alt) {
          try {
            if (alt.swappedFromBooking) {
              alt.swappedFromBooking.room = null;
            }
            await this.client.assignRoom(booking.booking_id, alt.room.room);
            this.state.recordAssignment(booking.booking_id, alt.room.room);
            movedToRoom = alt.room.room;
            this.logger.warn('Moved guest out of unsafe room', {
              booking_id: booking.booking_id,
              from: targetRoom,
              to: movedToRoom,
              reason: msg.text.slice(0, 100),
            });
          } catch (err) {
            this.logger.error('Failed to relocate guest from unsafe room', {
              booking_id: booking.booking_id,
              error: err.message,
            });
          }
        }
      }

      // Re-compose reply if guest was relocated.
      const finalAnalysis = movedToRoom
        ? analyzeMessage(msg.text, {
            guestName: booking?.guest ?? null,
            assignedRoom: targetRoom,
            movedToRoom,
          })
        : analysis;

      assertNoRefundPromise(finalAnalysis.text);

      try {
        await this.client.replyMessage({
          message_id: msg.message_id,
          text: finalAnalysis.text,
          topics: finalAnalysis.topics,
          escalate: finalAnalysis.escalate,
        });
        this.state.repliedMessageIds.add(msg.message_id);
        this.state.pendingMessages.delete(msg.message_id);
        this.state.metrics.replies += 1;
        if (finalAnalysis.escalate) this.state.metrics.escalations += 1;
        this.state.repliedMessages.push({
          message_id: msg.message_id,
          booking_id: msg.booking_id,
          received_at: msg.received_at,
          replied_at: this.state.hotelTime,
          topics: finalAnalysis.topics,
          escalate: finalAnalysis.escalate,
          needsRepair: finalAnalysis.needsRepair,
          movedToRoom,
          text: finalAnalysis.text,
          originalText: msg.text,
        });

        this.logger.info('Replied to guest message', {
          message_id: msg.message_id,
          booking_id: msg.booking_id,
          topics: finalAnalysis.topics,
          escalate: finalAnalysis.escalate,
          needsRepair: finalAnalysis.needsRepair,
          movedToRoom,
        });
      } catch (err) {
        // Treat "already replied" (400/409) as done to prevent infinite retry loops.
        if (
          (err.status === 400 || err.status === 409) &&
          /already/i.test(String(err.message))
        ) {
          this.logger.warn('Message was already replied on server', { message_id: msg.message_id });
          this.state.repliedMessageIds.add(msg.message_id);
          this.state.pendingMessages.delete(msg.message_id);
        } else {
          this.logger.error('Failed to reply to message', {
            message_id: msg.message_id,
            status: err.status,
            error: err.message,
          });
        }
      }
    }
  }

  /**
   * Relocates staying guests ONLY when strictly required (room/floor blocked,
   * safety hazard, or hard constraint violation like step_free on floor 2).
   */
  async relocateRequiredStayingGuests() {
    const staying = [...this.state.bookings.values()].filter((b) => isStayingStatus(b.status));
    for (const b of staying) {
      const check = mustMoveStayingGuest(b, this.state);
      if (!check.mustMove) continue;

      const excludeRooms = new Set(b.room ? [Number(b.room)] : []);
      let best = findBestRoom(b, this.state, {
        requireClean: true,
        allowPreAssignedSwap: true,
        excludeRooms,
      });
      if (!best) {
        best = findBestRoom(b, this.state, {
          requireClean: true,
          allowPreAssignedSwap: true,
          allowRelaxCommentFloors: true,
          excludeRooms,
        });
      }
      if (!best) {
        this.logger.warn('Staying guest MUST move but no clean suitable room is free yet', {
          booking_id: b.booking_id,
          from: b.room,
          reason: check.reason,
        });
        continue;
      }

      if (best.swappedFromBooking) {
        best.swappedFromBooking.room = null;
      }

      const oldRoom = b.room;
      try {
        await this.client.assignRoom(b.booking_id, best.room.room);
        this.state.recordAssignment(b.booking_id, best.room.room);
        this.logger.warn('Relocated staying guest (justified move)', {
          booking_id: b.booking_id,
          guest: b.guest,
          from: oldRoom,
          to: best.room.room,
          reason: check.reason,
        });
      } catch (err) {
        this.logger.error('Failed to relocate staying guest', {
          booking_id: b.booking_id,
          to: best.room.room,
          error: err.message,
        });
      }
    }
  }

  /**
   * Assigns clean, free, suitable rooms to guests who have ALREADY arrived
   * and do not yet have a valid clean room (30-min walkout deadline!).
   */
  async assignWaitingArrivals() {
    const waiting = [...this.state.bookings.values()].filter((b) => {
      if (!isWaitingArrival(b)) return false;
      if (!b.room) return true;
      const r = this.state.rooms.get(Number(b.room));
      if (!r) return true;
      const occupant = getStayingOccupantBookingId(r.room, this.state);
      if (occupant && occupant !== b.booking_id) return true;
      if (!r.clean || r.cleaner_inside || this.state.activeCleanings.has(r.room)) return true;
      if (this.state.blockedRooms.has(r.room) || this.state.blockedFloors.has(r.floor)) return true;
      if (this.state.unsafeRooms.has(r.room)) return true;
      return false;
    });

    const ordered = sortBookingsForAllocation(waiting);
    for (const b of ordered) {
      const waitRemaining = slaMinutesRemaining(
        b.arrived_at ?? b.arrival_time,
        SLA_MINUTES.ARRIVAL_WAIT_LIMIT,
        this.state.hotelTime
      );

      // 1. Strict match on clean unreserved room.
      let best = findBestRoom(b, this.state, {
        requireClean: true,
        allowPreAssignedSwap: false,
      });

      // 2. Strict match allowing swap with a future (not yet arrived) booking.
      if (!best) {
        best = findBestRoom(b, this.state, {
          requireClean: true,
          allowPreAssignedSwap: true,
        });
      }

      // 3. Last resort when walkout deadline is close (<= 15 min) or no clean strict room:
      //    relax SOFT comment floor preferences (NEVER step_free or room size!).
      if (!best && (waitRemaining === null || waitRemaining <= 15)) {
        best = findBestRoom(b, this.state, {
          requireClean: true,
          allowPreAssignedSwap: true,
          allowRelaxCommentFloors: true,
        });
        if (best) {
          this.logger.warn('Relaxed soft comment floor to prevent arrival walkout', {
            booking_id: b.booking_id,
            room: best.room.room,
            waitRemaining,
            comment: b.comment,
          });
        }
      }

      if (!best) {
        this.logger.warn('No clean suitable room available yet for waiting guest', {
          booking_id: b.booking_id,
          guest: b.guest,
          room_type: b.room_type,
          step_free: b.step_free,
          waitRemaining,
          comment: b.comment,
        });
        continue;
      }

      // Don't re-POST if already assigned to that exact room!
      if (Number(b.room) === best.room.room) {
        b.status = 'checked_in';
        best.room.occupied_by = b.booking_id;
        continue;
      }

      if (best.swappedFromBooking) {
        this.logger.info('Swapping pre-assigned future booking to serve waiting guest', {
          room: best.room.room,
          waiting: b.booking_id,
          deferred: best.swappedFromBooking.booking_id,
        });
        best.swappedFromBooking.room = null;
      }

      try {
        await this.client.assignRoom(b.booking_id, best.room.room);
        this.state.recordAssignment(b.booking_id, best.room.room);
        this.logger.info('Assigned waiting guest to room', {
          booking_id: b.booking_id,
          guest: b.guest,
          room: best.room.room,
          room_type: best.room.type,
          floor: best.room.floor,
          booked_type: b.room_type,
          step_free: b.step_free,
          waitRemaining,
        });
      } catch (err) {
        this.logger.error('Failed to assign waiting guest', {
          booking_id: b.booking_id,
          room: best.room.room,
          error: err.message,
        });
      }
    }
  }

  /**
   * Pre-assigns future bookings with scarcity-aware ordering so constrained guests
   * (step_free, family, specific floor/comments) reserve ideal rooms early.
   */
  async preAssignUpcomingBookings() {
    const unassigned = [...this.state.bookings.values()].filter((b) => {
      if (!isActiveBooking(b.status)) return false;
      if (isStayingStatus(b.status) || isWaitingArrival(b)) return false;
      if (b.room) {
        // Verify pre-assigned room isn't blocked or double-booked.
        const r = this.state.rooms.get(Number(b.room));
        if (
          r &&
          !this.state.blockedRooms.has(r.room) &&
          !this.state.blockedFloors.has(r.floor) &&
          !this.state.unsafeRooms.has(r.room) &&
          !this.state.roomsNeedingRepair.has(r.room) &&
          checkHardConstraints(b, r, this.state).valid
        ) {
          return false;
        }
        b.room = null;
      }
      // Avoid locking rooms for distant future arrivals so late bookings/notices
      // retain maximum flexibility. Pre-assign within 90 hotel minutes of arrival.
      if (b.arrival_time && this.state.hotelTime) {
        const untilArrival = minutesBetween(this.state.hotelTime, b.arrival_time);
        if (untilArrival !== null && untilArrival > 90) {
          return false;
        }
      }
      return true;
    });

    const ordered = sortBookingsForAllocation(unassigned);
    for (const b of ordered) {
      // For pre-assignment, prefer clean idle rooms first, then dirty rooms (will be cleaned before arrival).
      let best = findBestRoom(b, this.state, {
        requireClean: true,
        allowPreAssignedSwap: false,
      });
      if (!best) {
        best = findBestRoom(b, this.state, {
          requireClean: false,
          allowPreAssignedSwap: false,
        });
      }
      if (!best) continue;

      try {
        await this.client.assignRoom(b.booking_id, best.room.room);
        this.state.recordAssignment(b.booking_id, best.room.room);
        this.logger.debug('Pre-assigned future booking', {
          booking_id: b.booking_id,
          room: best.room.room,
          type: best.room.type,
          floor: best.room.floor,
          booked: b.room_type,
          step_free: b.step_free,
          clean: best.room.clean,
        });
      } catch (err) {
        this.logger.error('Failed to pre-assign future booking', {
          booking_id: b.booking_id,
          room: best.room.room,
          error: err.message,
        });
      }
    }
  }

  /**
   * Dispatches up to `repairCapacity` (default 1) repair jobs.
   * Priority: safety hazard > occupied room > SLA remaining (oldest request first).
   */
  async dispatchRepairs() {
    if (this.state.repairCapacity <= 0) return;
    if (this.state.activeRepair) return;
    if (this.state.roomsNeedingRepair.size === 0) return;

    const queue = [...this.state.roomsNeedingRepair.values()].sort((a, b) => {
      if (a.isSafety !== b.isSafety) return a.isSafety ? -1 : 1;
      const aOcc = getStayingOccupantBookingId(a.room, this.state) ? 0 : 1;
      const bOcc = getStayingOccupantBookingId(b.room, this.state) ? 0 : 1;
      if (aOcc !== bOcc) return aOcc - bOcc;
      const ta = minutesBetween('00:00', a.requestedAt) ?? 0;
      const tb = minutesBetween('00:00', b.requestedAt) ?? 0;
      return ta - tb;
    });

    // Wait until server's reported busy-until timestamp before retrying repair dispatch.
    if (this.repairBusyUntil) {
      const nowMin = parseHotelTime(this.state.hotelTime);
      const untilMin = parseHotelTime(this.repairBusyUntil);
      if (nowMin !== null && untilMin !== null && nowMin < untilMin) {
        return;
      }
      this.repairBusyUntil = null;
    }

    const next = queue[0];
    try {
      await this.client.repairRoom(next.room);
      this.state.activeRepair = {
        room: next.room,
        startedAt: this.state.hotelTime ?? '06:00',
        reason: next.reason,
        isSafety: next.isSafety,
      };
      this.state.roomsNeedingRepair.delete(next.room);
      this.state.metrics.repairs += 1;
      this.logger.info('Dispatched repair person', {
        room: next.room,
        isSafety: next.isSafety,
        reason: next.reason,
      });
    } catch (err) {
      this.logger.error('Failed to dispatch repair person', {
        room: next.room,
        status: err.status,
        error: err.message,
      });
      if (err.status === 504 || err.status === 408) {
        // A timed-out POST /repair may have succeeded on the server; mark active and avoid spamming!
        this.state.activeRepair = {
          room: next.room,
          startedAt: this.state.hotelTime ?? '06:00',
          reason: next.reason,
          isSafety: next.isSafety,
          uncertain: true,
        };
        this.state.roomsNeedingRepair.delete(next.room);
        this.logger.warn('Marking repair as likely started after timeout to avoid duplicate calls', {
          room: next.room,
        });
        return;
      }
      // If server says repair person is busy until HH:MM, respect that timestamp without spamming!
      if (err.status === 409 || /busy|already/i.test(String(err.message))) {
        const busyMatch = String(err.message).match(/until\s+(\d{1,2}:\d{2})/i);
        if (busyMatch) {
          this.repairBusyUntil = busyMatch[1];
          this.logger.info('Repair person busy; deferring dispatch', {
            room: next.room,
            busyUntil: this.repairBusyUntil,
          });
        }
        return;
      }
      if (err.status === 400 || err.status === 404) {
        this.state.roomsNeedingRepair.delete(next.room);
      }
    }
  }

  /**
   * Dispatches up to `cleanerCapacity` (default 2) cleaners.
   * NEVER sends a cleaner into an occupied room!
   * Priority:
   *  1. Dirty room needed for a waiting guest or blocked/scarce arrival.
   *  2. Dirty room closest to the 4-hour cleaning SLA deadline.
   *  3. Scarcer rooms (floor 1, family) before standard upper singles.
   */
  async dispatchCleaners() {
    if (this.state.cleaningPaused || this.state.cleanerCapacity <= 0) return;

    while (this.state.activeCleanings.size < this.state.cleanerCapacity) {
      const dirtyCandidates = [...this.state.rooms.values()].filter((r) => {
        if (r.clean) return false;
        if (r.cleaner_inside) return false;
        if (this.state.activeCleanings.has(r.room)) return false;
        // CRITICAL: Never send a cleaner into an occupied room!
        if (getStayingOccupantBookingId(r.room, this.state)) return false;
        return true;
      });

      if (dirtyCandidates.length === 0) break;

      const waitingNeedsFloor1 = [...this.state.bookings.values()].some(
        (b) => isWaitingArrival(b) && parseBookingConstraints(b).stepFree
      );
      const waitingNeedsFamily = [...this.state.bookings.values()].some(
        (b) => isWaitingArrival(b) && parseBookingConstraints(b).minRoomType === 'family'
      );
      const anyWaiting = [...this.state.bookings.values()].some((b) => isWaitingArrival(b));
      const waitingRooms = new Set(
        [...this.state.bookings.values()]
          .filter((b) => isWaitingArrival(b) && b.room)
          .map((b) => Number(b.room))
      );

      dirtyCandidates.sort((a, b) => {
        const aDirtyMin = minutesBetween(
          this.state.dirtySince.get(a.room) ?? this.state.hotelTime,
          this.state.hotelTime
        ) ?? 0;
        const bDirtyMin = minutesBetween(
          this.state.dirtySince.get(b.room) ?? this.state.hotelTime,
          this.state.hotelTime
        ) ?? 0;

        // Highest priority: notice-blocked rooms that MUST be clean by a deadline!
        const aNoticeClean =
          this.state.blockedRooms.get(a.room)?.requireClean ||
          this.state.blockedFloors.get(a.floor)?.requireClean
            ? 1
            : 0;
        const bNoticeClean =
          this.state.blockedRooms.get(b.room)?.requireClean ||
          this.state.blockedFloors.get(b.floor)?.requireClean
            ? 1
            : 0;
        if (aNoticeClean !== bNoticeClean) return bNoticeClean - aNoticeClean;

        // Avoid SLA breach at all costs: rooms with <= 60 min left go to the very front!
        const aUrgentSla = SLA_MINUTES.CLEANING_DUE - aDirtyMin <= 60 ? 1 : 0;
        const bUrgentSla = SLA_MINUTES.CLEANING_DUE - bDirtyMin <= 60 ? 1 : 0;
        if (aUrgentSla !== bUrgentSla) return bUrgentSla - aUrgentSla;

        // Next: directly unblocks a waiting guest!
        const aUnblocks =
          (waitingRooms.has(a.room) ? 10 : 0) +
          (waitingNeedsFloor1 && a.floor === 1 ? 8 : 0) +
          (waitingNeedsFamily && a.type === 'family' ? 7 : 0) +
          (anyWaiting ? 1 : 0);
        const bUnblocks =
          (waitingRooms.has(b.room) ? 10 : 0) +
          (waitingNeedsFloor1 && b.floor === 1 ? 8 : 0) +
          (waitingNeedsFamily && b.type === 'family' ? 7 : 0) +
          (anyWaiting ? 1 : 0);
        if (aUnblocks !== bUnblocks) return bUnblocks - aUnblocks;

        // Next: avoid sending cleaner to room currently being repaired if another dirty room exists
        const aRepairing = this.state.activeRepair?.room === a.room ? 1 : 0;
        const bRepairing = this.state.activeRepair?.room === b.room ? 1 : 0;
        if (aRepairing !== bRepairing) return aRepairing - bRepairing;

        // Next: oldest dirty room first!
        if (aDirtyMin !== bDirtyMin) return bDirtyMin - aDirtyMin;

        // Tie-break: scarce floor 1 / family first.
        const aScarcity = (a.floor === 1 ? 2 : 0) + (a.type === 'family' ? 2 : a.type === 'double' ? 1 : 0);
        const bScarcity = (b.floor === 1 ? 2 : 0) + (b.type === 'family' ? 2 : b.type === 'double' ? 1 : 0);
        return bScarcity - aScarcity;
      });

      const target = dirtyCandidates[0];
      try {
        await this.client.cleanRoom(target.room);
        this.state.activeCleanings.set(target.room, {
          startedAt: this.state.hotelTime ?? '06:00',
          source: 'agent',
        });
        this.state.metrics.cleans += 1;
        this.logger.info('Dispatched cleaner', {
          room: target.room,
          type: target.type,
          floor: target.floor,
          activeCleaners: this.state.activeCleanings.size,
          dirtySince: this.state.dirtySince.get(target.room),
        });
      } catch (err) {
        this.logger.error('Failed to dispatch cleaner', {
          room: target.room,
          status: err.status,
          error: err.message,
        });
        if (err.status === 504 || err.status === 408) {
          // A timed-out POST /clean may have actually started on the server; refresh ground truth!
          await this.pollRooms(true).catch(() => {});
          continue;
        }
        if (err.status === 409 || /busy|cleaner|occupied/i.test(String(err.message))) {
          if (/already in that room/i.test(String(err.message))) {
            this.state.activeCleanings.set(target.room, {
              startedAt: this.state.hotelTime ?? '06:00',
              source: 'server_409',
            });
            continue;
          }
          // Stop trying more cleaners this tick if all cleaners are busy on the server.
          if (/occupied/i.test(String(err.message))) {
            await this.pollRooms(true).catch(() => {});
            continue;
          }
          break;
        }
        break;
      }
    }
  }

  async processOperatorCommands() {
    const commands = this.commandBus.drain();
    for (const cmd of commands) {
      this.logger.info('Executing operator command', cmd);
      try {
        switch (cmd.type) {
          case 'block_room':
          case 'unblock_room':
          case 'block_floor':
          case 'unblock_floor':
          case 'reserve_room':
          case 'set_cleaners':
          case 'set_repairs':
            this.applyStructuredDirective(cmd, 'operator');
            break;
          case 'pause':
            this.state.paused = true;
            break;
          case 'resume':
            this.state.paused = false;
            break;
          case 'pause_cleaning':
            this.state.cleaningPaused = true;
            break;
          case 'resume_cleaning':
            this.state.cleaningPaused = false;
            break;
          case 'ack_notice': {
            const target = this.state.notices.find((n) => n.event_id === Number(cmd.event_id));
            if (target) target.acknowledged = true;
            break;
          }
          case 'assign':
            await this.client.assignRoom(cmd.booking_id, cmd.room);
            this.state.recordAssignment(cmd.booking_id, cmd.room);
            break;
          case 'clean':
            await this.client.cleanRoom(cmd.room);
            this.state.activeCleanings.set(Number(cmd.room), {
              startedAt: this.state.hotelTime ?? '06:00',
              source: 'operator',
            });
            break;
          case 'repair':
            await this.client.repairRoom(cmd.room);
            this.state.activeRepair = {
              room: Number(cmd.room),
              startedAt: this.state.hotelTime ?? '06:00',
              reason: cmd.reason || 'operator repair',
              isSafety: Boolean(cmd.isSafety),
            };
            break;
          case 'reply':
            assertNoRefundPromise(cmd.text);
            await this.client.replyMessage({
              message_id: cmd.message_id,
              text: cmd.text,
              topics: cmd.topics,
              escalate: Boolean(cmd.escalate),
            });
            this.state.repliedMessageIds.add(cmd.message_id);
            this.state.pendingMessages.delete(cmd.message_id);
            break;
          default:
            throw new Error(`Unknown command type: ${cmd.type}`);
        }
        this.commandBus.recordResult(cmd.id, { ok: true, type: cmd.type });
      } catch (err) {
        this.logger.error('Operator command failed', { cmd, error: err.message });
        this.commandBus.recordResult(cmd.id, { ok: false, type: cmd.type, error: err.message });
      }
    }
  }

  maybeLogHeartbeat() {
    if (!this.state.hotelTime) return;
    if (this.lastHeartbeatTime) {
      const elapsed = minutesBetween(this.lastHeartbeatTime, this.state.hotelTime);
      if (elapsed !== null && elapsed < 30) return;
    }
    this.lastHeartbeatTime = this.state.hotelTime;

    const occupied = [...this.state.rooms.values()].filter((r) => r.occupied_by).length;
    const dirty = [...this.state.rooms.values()].filter((r) => !r.clean).length;
    const waiting = [...this.state.bookings.values()].filter((b) => isWaitingArrival(b)).length;
    const unackNotices = this.state.notices.filter((n) => !n.acknowledged).length;

    this.logger.info('Heartbeat', {
      occupied: `${occupied}/${this.state.rooms.size}`,
      dirty,
      cleaning: `${this.state.activeCleanings.size}/${this.state.cleanerCapacity}`,
      repairing: this.state.activeRepair?.room ?? null,
      queuedRepairs: this.state.roomsNeedingRepair.size,
      waitingGuests: waiting,
      pendingMessages: this.state.pendingMessages.size,
      unackNotices,
      ...this.state.metrics,
    });
  }
}
