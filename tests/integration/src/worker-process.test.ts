import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { startHarness, type Harness } from './harness.js';

// The delivery worker as production runs it: one process that publishes the
// outbox and delivers (ADR 16). The harness runs the two halves apart, so
// only this test covers how main-deliver.ts puts them together.
let h: Harness;
let child: ChildProcess | undefined;

function startProcess(): ChildProcess {
  return spawn(
    process.execPath,
    ['--conditions=@hookline/source', '--import', 'tsx', 'src/main-deliver.ts'],
    {
      cwd: fileURLToPath(new URL('../../../apps/worker', import.meta.url)),
      stdio: 'ignore',
      env: {
        ...process.env,
        DATABASE_URL: h.databaseUrl,
        RABBITMQ_URL: h.rabbitUrl,
        ENCRYPTION_KEY: h.encryptionKey.toString('base64'),
        ALLOW_PRIVATE_TARGETS: 'true',
        // Any free port.
        METRICS_PORT: '0',
      },
    },
  );
}

async function kill(running: ChildProcess): Promise<void> {
  const exited = once(running, 'exit');
  running.kill('SIGKILL');
  await exited;
}

function callsFor(eventId: string): number {
  return h.receiver.received.filter((item) => item.id === eventId).length;
}

async function deliveryOf(eventId: string) {
  const { body } = await h.call('GET', `/v1/events/${eventId}`);
  return body.deliveries[0] as { status: string; attempt_count: number };
}

beforeAll(async () => {
  h = await startHarness();
  await h.processes.relay.stop();
  await h.processes.worker.stop();
});

afterEach(async () => {
  if (child?.exitCode === null && child.signalCode === null) {
    await kill(child);
  }
});

afterAll(async () => {
  await h?.stop();
});

it('loses nothing when it is killed in the middle of a delivery', async () => {
  await h.createEndpoint(['process.killed']);
  h.receiver.configure({ status: 200, delay_ms: 3_000, fail_next: 0 });
  child = startProcess();
  const inFlight = await h.publish('process.killed');
  await vi.waitFor(() => expect(callsFor(inFlight.id)).toBe(1), {
    timeout: 20_000,
  });

  await kill(child);
  h.receiver.configure({ delay_ms: 0 });

  // Accepted with nothing running to publish it: it waits in the outbox.
  const waiting = await h.publish('process.killed');
  const { rows } = await h.pool.query(
    'SELECT count(*)::int AS pending FROM outbox WHERE published_at IS NULL',
  );
  expect(rows[0].pending).toBe(1);
  expect((await deliveryOf(inFlight.id)).status).toBe('pending');

  child = startProcess();
  await h.waitForDelivery(inFlight.id, 'succeeded');
  await h.waitForDelivery(waiting.id, 'succeeded');
  expect(await deliveryOf(inFlight.id)).toMatchObject({ attempt_count: 1 });
  expect(await deliveryOf(waiting.id)).toMatchObject({ attempt_count: 1 });
}, 60_000);
