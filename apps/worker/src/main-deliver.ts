import {
  connectBroker,
  createPool,
  createRegistry,
  onShutdown,
  parseEncryptionKey,
  parseRetryDelays,
  requireEnv,
  startOpsServer,
} from '@hookline/shared';
import { pino } from 'pino';
import { startDeliveryWorker } from './deliver.js';
import { startRelay } from './relay.js';

const logger = pino({ name: 'delivery-worker' });

function positiveSeconds(name: string): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number of seconds`);
  }
  return value;
}

const pool = createPool(requireEnv('DATABASE_URL'), (error) =>
  logger.warn({ err: error }, 'Database connection lost'),
);
const broker = connectBroker(requireEnv('RABBITMQ_URL'));
const registry = createRegistry('deliver');

// The relay publishes the outbox to RabbitMQ from this same process
// (ADR 16). Several can run at once: they never take the same rows.
const relay = startRelay({ pool, broker, logger, registry });

const worker = startDeliveryWorker({
  pool,
  broker,
  encryptionKey: parseEncryptionKey(requireEnv('ENCRYPTION_KEY')),
  retryDelays: parseRetryDelays(process.env.RETRY_DELAYS),
  allowPrivateTargets: process.env.ALLOW_PRIVATE_TARGETS === 'true',
  ...(process.env.ENDPOINT_RATE_LIMIT_PER_SECOND && {
    endpointRateLimitPerSecond: Number(
      process.env.ENDPOINT_RATE_LIMIT_PER_SECOND,
    ),
  }),
  // How long a failing endpoint is left alone; the chaos test shortens it.
  ...(process.env.CIRCUIT_OPEN_SECONDS && {
    circuitBreaker: {
      failureThreshold: 5,
      openMs: positiveSeconds('CIRCUIT_OPEN_SECONDS') * 1000,
    },
  }),
  logger,
  registry,
});
// Metrics and health checks on a port of their own, never published.
const ops = await startOpsServer({
  registry,
  port: Number(process.env.METRICS_PORT ?? 9466),
  ...(process.env.METRICS_HOST && { host: process.env.METRICS_HOST }),
  isReady: () => broker.isConnected(),
});
logger.info('Delivery worker started');

// The worker stops first: the retries its last deliveries schedule are
// outbox rows, which a relay still running can publish. A row left behind
// waits for the next relay, so none is lost.
onShutdown(logger, async () => {
  await worker.stop();
  await relay.stop();
  await broker.close();
  await pool.end();
  await ops.close();
});
