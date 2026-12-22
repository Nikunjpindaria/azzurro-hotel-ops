import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal zero-dependency .env file loader.
 * Does not override environment variables already set in process.env.
 */
export function loadEnvFile(filePath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function parsePositiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function parseNonNegativeInt(value, fallback) {
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function loadConfig(overrides = {}) {
  loadEnvFile();

  const apiUrl = (overrides.apiUrl ?? process.env.HOTEL_API_URL ?? '').replace(/\/+$/, '');
  const apiKey = overrides.apiKey ?? process.env.HOTEL_API_KEY ?? '';

  if (!apiUrl) {
    throw new Error('Missing HOTEL_API_URL. Set it in .env or environment variables.');
  }
  if (!apiKey) {
    throw new Error('Missing HOTEL_API_KEY. Set it in .env or environment variables.');
  }

  // Enforce a safe upper bound below the API's 5 req/sec hard limit.
  const requestedRps = parsePositiveNumber(
    overrides.maxRequestsPerSecond ?? process.env.MAX_REQUESTS_PER_SECOND,
    3.5
  );
  const maxRequestsPerSecond = Math.min(requestedRps, 4.5);

  const dataDir = path.resolve(
    process.cwd(),
    overrides.dataDir ?? process.env.DATA_DIR ?? './data'
  );

  return {
    apiUrl,
    apiKey,
    maxRequestsPerSecond,
    requestTimeoutMs: parsePositiveNumber(
      overrides.requestTimeoutMs ?? process.env.REQUEST_TIMEOUT_MS,
      10000
    ),
    maxRetries: parseNonNegativeInt(overrides.maxRetries ?? process.env.MAX_RETRIES, 4),
    pollIntervalMs: parsePositiveNumber(
      overrides.pollIntervalMs ?? process.env.POLL_INTERVAL_MS,
      1200
    ),
    roomsRefreshIntervalMs: parsePositiveNumber(
      overrides.roomsRefreshIntervalMs ?? process.env.ROOMS_REFRESH_INTERVAL_MS,
      4000
    ),
    bookingsRefreshIntervalMs: parsePositiveNumber(
      overrides.bookingsRefreshIntervalMs ?? process.env.BOOKINGS_REFRESH_INTERVAL_MS,
      15000
    ),
    cleanerCapacity: parseNonNegativeInt(
      overrides.cleanerCapacity ?? process.env.CLEANER_CAPACITY,
      2
    ),
    repairCapacity: parseNonNegativeInt(
      overrides.repairCapacity ?? process.env.REPAIR_CAPACITY,
      1
    ),
    dataDir,
    logLevel: (overrides.logLevel ?? process.env.LOG_LEVEL ?? 'info').toLowerCase(),
    resumeFromState:
      overrides.resumeFromState ??
      String(process.env.RESUME_FROM_STATE ?? 'true').toLowerCase() === 'true',
  };
}
