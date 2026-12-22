import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight file-based command queue so the operator CLI (`src/cli.js`) can
 * inject safe commands (block floor, move guest, manual reply, capacity override,
 * etc.) into the running HotelAgent without racing against its rate limiter or state.
 */
export class CommandBus {
  constructor(dataDir) {
    this.commandsFile = path.join(dataDir, 'commands.jsonl');
    this.resultsFile = path.join(dataDir, 'command_results.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });
  }

  enqueue(command) {
    const entry = {
      id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: new Date().toISOString(),
      ...command,
    };
    fs.appendFileSync(this.commandsFile, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  drain() {
    if (!fs.existsSync(this.commandsFile)) return [];
    const content = fs.readFileSync(this.commandsFile, 'utf8').trim();
    if (!content) return [];
    // Truncate immediately after reading so commands execute once.
    fs.writeFileSync(this.commandsFile, '', 'utf8');
    const commands = [];
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        commands.push(JSON.parse(line));
      } catch {
        // Skip malformed line
      }
    }
    return commands;
  }

  recordResult(commandId, result) {
    try {
      const record = {
        id: commandId,
        completedAt: new Date().toISOString(),
        ...result,
      };
      fs.appendFileSync(this.resultsFile, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // Non-fatal
    }
  }
}
