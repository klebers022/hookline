import { createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPool, type Pool } from './pool.js';

// Takes connections and never says a word, like the address of a Postgres
// primary that has just gone away.
describe('A database that does not answer', () => {
  const sockets = new Set<Socket>();
  const silent = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  let pool: Pool;

  beforeEach(async () => {
    await new Promise<void>((resolve) =>
      silent.listen(0, '127.0.0.1', resolve),
    );
    const { port } = silent.address() as AddressInfo;
    pool = createPool(`postgres://user:password@127.0.0.1:${port}/hookline`);
  });

  afterEach(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await pool.end();
    await new Promise((resolve) => silent.close(resolve));
  });

  it('gives every place in the pool back within seconds', async () => {
    // More than the pool holds, so some wait for a place.
    const queries = Array.from({ length: 15 }, () => pool.query('SELECT 1'));

    const results = await Promise.allSettled(queries);

    expect(results.every(({ status }) => status === 'rejected')).toBe(true);
    expect(pool.totalCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
  }, 15_000);
});
