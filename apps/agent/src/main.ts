import { onShutdown } from '@hookline/shared';
import { pino } from 'pino';
import { startAgent } from './agent.js';
import { loadConfig } from './config.js';

const logger = pino({ name: 'agent' });
const config = loadConfig();
const agent = await startAgent(config, logger);
logger.info(
  { ai: Boolean(config.anthropicApiKey), dailyLimit: config.dailyLimit },
  'Agent started',
);

onShutdown(logger, () => agent.stop());
