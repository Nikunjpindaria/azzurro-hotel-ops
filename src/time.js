/**
 * Utilities for parsing and comparing hotel clock strings ("HH:MM", ISO timestamps,
 * or numeric minutes since midnight).
 */

export function parseHotelTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const str = String(value).trim();

  // Match "HH:MM" or "HH:MM:SS" with optional am/pm (optionally preceded by a date "YYYY-MM-DD[T ]")
  const timeMatch = str.match(/(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (timeMatch) {
    let hours = Number.parseInt(timeMatch[1], 10);
    const minutes = Number.parseInt(timeMatch[2], 10);
    const seconds = timeMatch[3] ? Number.parseInt(timeMatch[3], 10) : 0;
    const meridiem = timeMatch[4] ? timeMatch[4].toLowerCase() : null;
    if (meridiem) {
      if (meridiem === 'pm' && hours < 12) hours += 12;
      if (meridiem === 'am' && hours === 12) hours = 0;
    }
    if (hours >= 0 && hours <= 47 && minutes >= 0 && minutes <= 59) {
      return hours * 60 + minutes + seconds / 60;
    }
  }

  // Fallback for full date strings
  const parsedDate = Date.parse(str);
  if (!Number.isNaN(parsedDate)) {
    const d = new Date(parsedDate);
    return d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  }

  return null;
}

export function formatHotelTime(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) {
    return '--:--';
  }
  const clamped = Math.max(0, Math.round(minutes));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Elapsed hotel minutes from `start` to `end`. Returns null if either is unparseable.
 */
export function minutesBetween(start, end) {
  const s = parseHotelTime(start);
  const e = parseHotelTime(end);
  if (s === null || e === null) return null;
  return e - s;
}

/**
 * Remaining SLA minutes given an occurrence time, SLA duration, and current hotel time.
 * Negative values mean overdue.
 */
export function slaMinutesRemaining(occurredAt, slaMinutes, now) {
  const elapsed = minutesBetween(occurredAt, now);
  if (elapsed === null) return null;
  return slaMinutes - elapsed;
}

/**
 * Extracts a time deadline (e.g. "by 15:00", "before 14:30", "at 16:00") from free text.
 */
export function extractDeadlineFromText(text) {
  if (!text) return null;
  const str = String(text);
  const patterns = [
    /\b(?:by|before|until|no later than|deadline[:\s]+)\s*(\d{1,2}:\d{2})\b/i,
    /\b(?:by|before|until)\s*(\d{1,2})\s*(am|pm)\b/i,
    /\b(\d{1,2}:\d{2})\b/,
  ];
  for (const re of patterns) {
    const m = str.match(re);
    if (!m) continue;
    if (m[2]) {
      let h = Number.parseInt(m[1], 10);
      const meridiem = m[2].toLowerCase();
      if (meridiem === 'pm' && h < 12) h += 12;
      if (meridiem === 'am' && h === 12) h = 0;
      return `${String(h).padStart(2, '0')}:00`;
    }
    const [rawH, rawM] = m[1].split(':');
    const h = Number.parseInt(rawH, 10);
    const min = Number.parseInt(rawM, 10);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
  }
  return null;
}
