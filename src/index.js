import path from 'node:path';
import { loadConfig } from './config.js';
import { Logger } from './logger.js';
import { HotelClient } from './api/hotelClient.js';
import { HotelAgent } from './engine/hotelAgent.js';

async function main() {
  const args = process.argv.slice(2);
  const fresh = args.includes('--fresh');

  const config = loadConfig();
  const logger = new Logger({
    level: config.logLevel,
    logFile: path.join(config.dataDir, 'agent.log.jsonl'),
  });

  const client = new HotelClient({
    baseUrl: config.apiUrl,
    apiKey: config.apiKey,
    maxRequestsPerSecond: config.maxRequestsPerSecond,
    requestTimeoutMs: config.requestTimeoutMs,
    maxRetries: config.maxRetries,
    logger,
  });

  const agent = new HotelAgent({ client, config, logger });

  const shutdown = (signal) => {
    logger.warn(`Received ${signal}, shutting down gracefully...`);
    agent.stop();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await agent.run({ fresh });
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
