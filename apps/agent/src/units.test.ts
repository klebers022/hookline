import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBudget } from './budget.js';
import { loadConfig } from './config.js';
import { fakeHttp } from './fakes.test-helper.js';
import { redact } from './redact.js';
import { createTools } from './tools.js';

describe('redact', () => {
  it.each([
    ['key hk_0a1b2c3d_abc-DEF_1 end', 'key hk_*** end'],
    ['"whsec_ab+/c="', '"whsec_***"'],
    ['sk-ant-api03-abc_d', 'sk-ant-***'],
    ['authorization: Bearer abcdefghijklmnop.qr', 'authorization: Bearer ***'],
    [
      'postgres://user:pw@postgres-rw:5432/x',
      'postgres://***@postgres-rw:5432/x',
    ],
    ['"https://x.test/hook?token=1"', '"https://x.test/hook?***"'],
    ['from someone@example.com', 'from ***@***'],
    ['a basic configuration', 'a basic configuration'],
  ])('%s', (input, output) => {
    expect(redact(input)).toBe(output);
  });
});

describe('budget', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hookline-budget-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('allows the limit each day', async () => {
    let now = new Date('2026-12-24T10:00:00Z');
    const budget = createBudget(dir, 2, () => now);
    expect(await budget.take()).toBe(true);
    expect(await budget.take()).toBe(true);
    expect(await budget.take()).toBe(false);
    now = new Date('2026-12-25T00:00:00Z');
    expect(await budget.take()).toBe(true);
  });

  it('treats an unreadable count as spent, until the next day', async () => {
    let now = new Date('2026-12-24T10:00:00Z');
    await writeFile(join(dir, 'budget.json'), '{');
    const budget = createBudget(dir, 2, () => now);
    expect(await budget.take()).toBe(false);
    now = new Date('2026-12-25T00:00:00Z');
    expect(await budget.take()).toBe(true);
  });
});

describe('tools', () => {
  function tool(name: string, url: string) {
    const found = createTools({
      prometheusUrl: url,
      lokiUrl: url,
      runbooks: new Map([['restore', 'text']]),
      spend: () => {},
    }).find((candidate) => candidate.name === name);
    if (!found) {
      throw new Error(`No tool ${name}`);
    }
    // Parsed first, as the runner does.
    return async (input: unknown) =>
      String(await found.run(found.parse(input) as never));
  }

  it('limits the period, the lines and the runbook names', async () => {
    const loki = tool('query_loki', 'http://127.0.0.1:1');
    await expect(
      loki({ query: '{}', minutes: 361, limit: 10 }),
    ).rejects.toThrow();
    await expect(
      loki({ query: '{}', minutes: 5, limit: 51 }),
    ).rejects.toThrow();
    const runbook = tool('read_runbook', 'http://127.0.0.1:1');
    await expect(runbook({ name: '../../.env' })).rejects.toThrow();
  });

  it('cuts a long answer', async () => {
    const service = await fakeHttp(() => ({
      body: {
        data: {
          resultType: 'matrix',
          result: Array.from({ length: 30 }, (_, i) => ({
            metric: { pod: `p${i}` },
            values: Array.from({ length: 20 }, (_, at) => [at, '1.23456789']),
          })),
        },
      },
    }));
    const query = tool('query_prometheus', service.url);
    const answer = await query({ query: 'up', minutes: 60 });
    service.close();

    expect(answer.length).toBeLessThan(6100);
    expect(answer).toContain('[cut:');
    expect(service.requests[0]?.url.pathname).toBe('/api/v1/query_range');
  });

  it('tells the model what went wrong with a query', async () => {
    const service = await fakeHttp(() => ({
      status: 400,
      body: { error: 'parse error' },
    }));
    const query = tool('query_prometheus', service.url);
    await expect(query({ query: 'up(' })).rejects.toThrow('parse error');
    service.close();
    await expect(query({ query: 'up' })).rejects.toThrow('did not answer');
  });
});

describe('config', () => {
  const env = {
    AGENT_WEBHOOK_TOKEN: 't',
    RUNBOOKS_DIR: 'r',
    STATE_DIR: 's',
  };

  it('defaults to Mailpit and no AI', () => {
    const config = loadConfig(env);
    expect(config.smtp).toEqual({ host: 'localhost', port: 1025 });
    expect(config).not.toHaveProperty('anthropicApiKey');
  });

  it('refuses half a login and a limit out of range', () => {
    expect(() => loadConfig({ ...env, SMTP_USER: 'u' })).toThrow('both');
    expect(() => loadConfig({ ...env, AGENT_DAILY_LIMIT: '1000' })).toThrow(
      'AGENT_DAILY_LIMIT',
    );
  });
});
