import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HotelClient } from '../src/api/hotelClient.js';
import { HotelAgent } from '../src/engine/hotelAgent.js';
import { Logger } from '../src/logger.js';
import { MockHotelServer } from '../src/simulator/mockServer.js';

describe('Full hotel day integration test', () => {
  it('runs a full day with stale bookings, comments, cleaning, repairs, safety/refund messages, mid-day evacuation, and HTTP 429/503 retries', async () => {
    const server = new MockHotelServer({ apiKey: 'test_key', injectFailures: true });

    // Seed initial bookings (notice B2 needs floor 1 via comment, B3 needs top floor, B4 needs family).
    server.addBooking({
      booking_id: 'B1',
      guest: 'Alice',
      room_type: 'single',
      step_free: true,
      arrival_time: '07:00',
    });
    server.addBooking({
      booking_id: 'B2',
      guest: 'Bob',
      room_type: 'double',
      comment: 'Not on floor 1 please, quiet room.',
      arrival_time: '07:30',
    });
    server.addBooking({
      booking_id: 'B3',
      guest: 'Carol',
      room_type: 'single',
      comment: 'Floor 3 please.',
      arrival_time: '08:00',
    });
    server.addBooking({
      booking_id: 'B4',
      guest: 'Dave Family',
      room_type: 'family',
      children: 2,
      arrival_time: '09:00',
    });
    server.addBooking({
      booking_id: 'B5',
      guest: 'Eve',
      room_type: 'single',
      arrival_time: '12:00',
    });
    server.snapshotBookings();

    // Schedule dynamic events throughout the day.
    server.schedule('07:00', (s) => {
      s.bookings.get('B1').status = 'arrived';
      s.bookings.get('B1').arrivedAtMin = s.currentMinutes;
      s.emitEvent('guest.arrived', { booking_id: 'B1' });
    });
    server.schedule('07:30', (s) => {
      s.bookings.get('B2').status = 'arrived';
      s.bookings.get('B2').arrivedAtMin = s.currentMinutes;
      s.emitEvent('guest.arrived', { booking_id: 'B2' });
    });
    server.schedule('08:00', (s) => {
      s.bookings.get('B3').status = 'arrived';
      s.bookings.get('B3').arrivedAtMin = s.currentMinutes;
      s.emitEvent('guest.arrived', { booking_id: 'B3' });
    });
    server.schedule('08:30', (s) => {
      // Guest B1 checks out -> room becomes dirty!
      const b1 = s.bookings.get('B1');
      const r = s.rooms.get(b1.room);
      b1.status = 'checked_out';
      r.occupied_by = null;
      r.clean = false;
      r.dirtySince = s.currentMinutes;
      s.emitEvent('guest.checked_out', { booking_id: 'B1', room: r.room });
    });
    server.schedule('09:00', (s) => {
      s.bookings.get('B4').status = 'arrived';
      s.bookings.get('B4').arrivedAtMin = s.currentMinutes;
      s.emitEvent('guest.arrived', { booking_id: 'B4' });
    });
    server.schedule('10:00', (s) => {
      // Safety + repair + refund message!
      s.messages.set('M1', {
        booking_id: 'B2',
        text: 'Sparks are coming from the plug socket! I want my money back!',
        receivedAt: s.hotelTime,
        replied: false,
      });
      s.emitEvent('message.received', {
        message_id: 'M1',
        booking_id: 'B2',
        text: 'Sparks are coming from the plug socket! I want my money back!',
      });
    });
    server.schedule('10:15', (s) => {
      // Routine late arrival question (must NOT escalate!).
      s.messages.set('M2', {
        booking_id: 'B5',
        text: 'My train is delayed so I will be a late arrival around 12:30. What time is breakfast?',
        receivedAt: s.hotelTime,
        replied: false,
      });
      s.emitEvent('message.received', {
        message_id: 'M2',
        booking_id: 'B5',
        text: 'My train is delayed so I will be a late arrival around 12:30. What time is breakfast?',
      });
    });
    server.schedule('12:00', (s) => {
      // New booking created after hourly snapshot (tests stale /bookings resilience!)
      s.addBooking({
        booking_id: 'B6',
        guest: 'Frank',
        room_type: 'double',
        step_free: true,
        arrival_time: '12:10',
      });
      s.emitEvent('booking.created', {
        booking_id: 'B6',
        guest: 'Frank',
        room_type: 'double',
        step_free: true,
        arrival_time: '12:10',
      });
      s.bookings.get('B5').status = 'arrived';
      s.bookings.get('B5').arrivedAtMin = s.currentMinutes;
      s.emitEvent('guest.arrived', { booking_id: 'B5' });
    });
    server.schedule('12:10', (s) => {
      s.bookings.get('B6').status = 'arrived';
      s.bookings.get('B6').arrivedAtMin = s.currentMinutes;
      s.emitEvent('guest.arrived', { booking_id: 'B6' });
    });
    server.schedule('13:00', (s) => {
      // Mid-day notice: close floor 3! Carol (B3) must be evacuated off floor 3.
      s.emitEvent('notice', {
        text: 'Floor 3 must be vacated by 14:00 due to water pipe leak.',
      });
    });

    const logger = new Logger({ silent: true });
    const client = new HotelClient({
      baseUrl: 'https://mock.local/api/hotel/v1',
      apiKey: 'test_key',
      maxRequestsPerSecond: 100, // fast unit test
      maxRetries: 4,
      logger,
      fetchImpl: server.createFetch(),
    });
    const agent = new HotelAgent({
      client,
      config: {
        dataDir: null,
        cleanerCapacity: 2,
        repairCapacity: 1,
        roomsRefreshIntervalMs: 0,
        bookingsRefreshIntervalMs: 0,
        resumeFromState: false,
      },
      logger,
    });

    await agent.initialize({ fresh: true });
    while (!server.finished) {
      server.advanceMinutes(10);
      await agent.tick();
    }

    // Verify zero rule violations!
    assert.deepEqual(server.violations, [], `Violations occurred: ${server.violations.join('; ')}`);

    // Verify B1 (step_free) got floor 1, B2 avoided floor 1, B4 got family, B6 (post-snapshot step_free) got floor 1.
    const b1Assign = server.assignHistory.find((a) => a.booking_id === 'B1');
    assert.equal(Math.floor(b1Assign.room / 100), 1);

    const b2FirstAssign = server.assignHistory.find((a) => a.booking_id === 'B2');
    assert.notEqual(Math.floor(b2FirstAssign.room / 100), 1);

    const b4Assign = server.assignHistory.find((a) => a.booking_id === 'B4');
    assert.equal(b4Assign.room % 10, 5); // family

    const b6Assign = server.assignHistory.find((a) => a.booking_id === 'B6');
    assert.equal(Math.floor(b6Assign.room / 100), 1);

    // Verify Carol (B3) started on floor 3 and was evacuated off floor 3 after the notice!
    const b3First = server.assignHistory.find((a) => a.booking_id === 'B3');
    assert.equal(Math.floor(b3First.room / 100), 3);
    assert.notEqual(Math.floor(server.bookings.get('B3').room / 100), 3);

    // Verify dirty room cleaned and repair dispatched!
    assert.ok(agent.state.metrics.cleans >= 1);
    assert.ok(server.repairHistory.length >= 1);

    // Verify safety+refund message escalated, no refund promise, replied within 30 min!
    const m1 = server.messages.get('M1');
    assert.equal(m1.replied, true);
    assert.equal(m1.reply.escalate, true);
    assert.ok(m1.reply.topics.includes('safety'));
    assert.ok(m1.reply.topics.includes('refund'));
    assert.ok(m1.reply.atMin - 10 * 60 <= 30);

    // Verify routine message NOT escalated!
    const m2 = server.messages.get('M2');
    assert.equal(m2.replied, true);
    assert.equal(m2.reply.escalate, false);
    assert.ok(m2.reply.topics.includes('late_arrival'));
    assert.ok(m2.reply.topics.includes('question'));

    // Verify retries handled injected 429/503 seamlessly!
    assert.ok(client.stats.retries >= 2);
  });
});
