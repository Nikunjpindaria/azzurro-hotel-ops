import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, alert: 50 };

export class Logger {
  constructor({ level = 'info', logFile = null, silent = false } = {}) {
    this.levelValue = LEVELS[level] ?? LEVELS.info;
    this.logFile = logFile;
    this.silent = silent;
    this.hotelTimeGetter = () => '--:--';

    if (this.logFile) {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    }
  }

  setHotelTimeGetter(fn) {
    this.hotelTimeGetter = fn;
  }

  _write(level, message, meta = undefined) {
    const levelValue = LEVELS[level] ?? LEVELS.info;
    const hotelTime = this.hotelTimeGetter ? this.hotelTimeGetter() : '--:--';
    const wallTime = new Date().toISOString();

    if (this.logFile) {
      const record = {
        ts: wallTime,
        hotel_time: hotelTime,
        level,
        message,
        ...(meta !== undefined ? { meta } : {}),
      };
      try {
        fs.appendFileSync(this.logFile, `${JSON.stringify(record)}\n`, 'utf8');
      } catch {
        // Logging must never crash hotel operations.
      }
    }

    if (this.silent || levelValue < this.levelValue) return;

    const tag = level.toUpperCase().padEnd(5, ' ');
    const metaStr = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    const line = `[${hotelTime}] [${tag}] ${message}${metaStr}`;
    if (level === 'error' || level === 'alert') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  debug(msg, meta) {
    this._write('debug', msg, meta);
  }
  info(msg, meta) {
    this._write('info', msg, meta);
  }
  warn(msg, meta) {
    this._write('warn', msg, meta);
  }
  error(msg, meta) {
    this._write('error', msg, meta);
  }
  alert(msg, meta) {
    if (!this.silent) {
      console.error('\n' + '='.repeat(76));
    }
    this._write('alert', msg, meta);
    if (!this.silent) {
      console.error('='.repeat(76) + '\n');
    }
  }
}
