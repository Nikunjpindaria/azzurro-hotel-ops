import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { CommandBus } from './engine/commandBus.js';

function loadStateSnapshot(dataDir) {
  const file = path.join(dataDir, 'state.json');
  if (!fs.existsSync(file)) {
    throw new Error(`No state snapshot found at ${file}. Is the agent running?`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function printUsage() {
  console.log(`
Azzurro Hotel Ops Operator CLI

Inspection:
  node src/cli.js status
  node src/cli.js rooms
  node src/cli.js bookings
  node src/cli.js notices

Live overrides (executed by running agent):
  node src/cli.js block-room <room> [reason]
  node src/cli.js unblock-room <room>
  node src/cli.js block-floor <floor> [reason]
  node src/cli.js unblock-floor <floor>
  node src/cli.js reserve-room <room> [reason]
  node src/cli.js set-cleaners <count>
  node src/cli.js set-repairs <count>
  node src/cli.js assign <booking_id> <room>
  node src/cli.js clean <room>
  node src/cli.js repair <room> [reason]
  node src/cli.js reply <message_id> "<text>" --topics t1,t2 [--escalate]
  node src/cli.js ack-notice <event_id>
  node src/cli.js pause | resume | pause-cleaning | resume-cleaning
`);
}

function main() {
  const config = loadConfig();
  const bus = new CommandBus(config.dataDir);
  const [cmd, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === 'help' || cmd === '--help') {
    printUsage();
    return;
  }

  switch (cmd) {
    case 'status': {
      const s = loadStateSnapshot(config.dataDir);
      const rooms = new Map(s.rooms);
      const occupied = [...rooms.values()].filter((r) => r.occupied_by).length;
      const dirty = [...rooms.values()].filter((r) => !r.clean).length;
      console.log(
        JSON.stringify(
          {
            hotelTime: s.hotelTime,
            dayFinished: s.dayFinished,
            paused: s.paused,
            cleaningPaused: s.cleaningPaused,
            cleanerCapacity: s.cleanerCapacity,
            repairCapacity: s.repairCapacity,
            lastEventId: s.lastEventId,
            occupied: `${occupied}/${rooms.size}`,
            dirty,
            activeCleanings: s.activeCleanings,
            activeRepair: s.activeRepair,
            queuedRepairs: s.roomsNeedingRepair,
            blockedRooms: s.blockedRooms,
            blockedFloors: s.blockedFloors,
            reservedRooms: s.reservedRooms,
            pendingMessages: s.pendingMessages.length,
            unackNotices: (s.notices || []).filter((n) => !n.acknowledged),
            metrics: s.metrics,
          },
          null,
          2
        )
      );
      break;
    }

    case 'rooms': {
      const s = loadStateSnapshot(config.dataDir);
      const blockedRooms = new Set((s.blockedRooms || []).map(([r]) => Number(r)));
      const blockedFloors = new Set((s.blockedFloors || []).map(([f]) => Number(f)));
      const rows = s.rooms
        .map(([, r]) => ({
          room: r.room,
          floor: r.floor,
          type: r.type,
          occupied_by: r.occupied_by || '-',
          clean: r.clean ? 'clean' : 'DIRTY',
          cleaner: r.cleaner_inside ? 'YES' : '-',
          blocked: blockedRooms.has(r.room) || blockedFloors.has(r.floor) ? 'BLOCKED' : '-',
        }))
        .sort((a, b) => a.room - b.room);
      console.table(rows);
      break;
    }

    case 'bookings': {
      const s = loadStateSnapshot(config.dataDir);
      const rows = s.bookings
        .map(([, b]) => ({
          id: b.booking_id,
          guest: b.guest,
          type: b.room_type,
          ch: b.children,
          stepFree: b.step_free ? 'YES' : '-',
          status: b.status,
          room: b.room ?? '-',
          arrival: b.arrival_time ?? '-',
          comment: (b.comment || '').slice(0, 48),
        }))
        .sort((a, b) => String(a.arrival).localeCompare(String(b.arrival)));
      console.table(rows);
      break;
    }

    case 'notices': {
      const s = loadStateSnapshot(config.dataDir);
      console.log(JSON.stringify(s.notices ?? [], null, 2));
      break;
    }

    case 'block-room':
      console.log('Queued:', bus.enqueue({ type: 'block_room', room: Number(rest[0]), reason: rest.slice(1).join(' ') }));
      break;
    case 'unblock-room':
      console.log('Queued:', bus.enqueue({ type: 'unblock_room', room: Number(rest[0]) }));
      break;
    case 'block-floor':
      console.log('Queued:', bus.enqueue({ type: 'block_floor', floor: Number(rest[0]), reason: rest.slice(1).join(' ') }));
      break;
    case 'unblock-floor':
      console.log('Queued:', bus.enqueue({ type: 'unblock_floor', floor: Number(rest[0]) }));
      break;
    case 'reserve-room':
      console.log('Queued:', bus.enqueue({ type: 'reserve_room', room: Number(rest[0]), reason: rest.slice(1).join(' ') }));
      break;
    case 'set-cleaners':
      console.log('Queued:', bus.enqueue({ type: 'set_cleaners', capacity: Number(rest[0]) }));
      break;
    case 'set-repairs':
      console.log('Queued:', bus.enqueue({ type: 'set_repairs', capacity: Number(rest[0]) }));
      break;
    case 'assign':
      console.log('Queued:', bus.enqueue({ type: 'assign', booking_id: rest[0], room: Number(rest[1]) }));
      break;
    case 'clean':
      console.log('Queued:', bus.enqueue({ type: 'clean', room: Number(rest[0]) }));
      break;
    case 'repair':
      console.log('Queued:', bus.enqueue({ type: 'repair', room: Number(rest[0]), reason: rest.slice(1).join(' ') }));
      break;
    case 'ack-notice':
      console.log('Queued:', bus.enqueue({ type: 'ack_notice', event_id: Number(rest[0]) }));
      break;
    case 'pause':
      console.log('Queued:', bus.enqueue({ type: 'pause' }));
      break;
    case 'resume':
      console.log('Queued:', bus.enqueue({ type: 'resume' }));
      break;
    case 'pause-cleaning':
      console.log('Queued:', bus.enqueue({ type: 'pause_cleaning' }));
      break;
    case 'resume-cleaning':
      console.log('Queued:', bus.enqueue({ type: 'resume_cleaning' }));
      break;
    case 'reply': {
      const messageId = rest[0];
      const text = rest[1];
      const topicsIdx = rest.indexOf('--topics');
      const topics =
        topicsIdx >= 0 && rest[topicsIdx + 1]
          ? rest[topicsIdx + 1].split(',').map((t) => t.trim()).filter(Boolean)
          : ['question'];
      const escalate = rest.includes('--escalate');
      console.log('Queued:', bus.enqueue({ type: 'reply', message_id: messageId, text, topics, escalate }));
      break;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      printUsage();
      process.exitCode = 1;
  }
}

main();
