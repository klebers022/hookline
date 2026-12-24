import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAgent } from './agent.js';
import { loadConfig } from './config.js';
import {
  fakeHttp,
  fakeSmtp,
  message,
  text,
  toolUse,
  type Reply,
} from './fakes.test-helper.js';

const RUNBOOKS = fileURLToPath(
  new URL('../../../docs/runbooks', import.meta.url),
);
const API_KEY = `hk_0a1b2c3d_${'x'.repeat(43)}`;

type Closable = { close: () => void };
let stateDir: string;
let smtp: Awaited<ReturnType<typeof fakeSmtp>>;
let closables: Closable[];
let agents: Awaited<ReturnType<typeof startAgent>>[];

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'hookline-agent-'));
  smtp = await fakeSmtp();
  closables = [smtp];
  agents = [];
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.stop()));
  closables.forEach((service) => service.close());
  await rm(stateDir, { recursive: true, force: true });
});

async function claude(answer: (count: number) => Reply) {
  const api = await fakeHttp((_, count) => answer(count));
  closables.push(api);
  return api;
}

async function start(env: Record<string, string> = {}, baseUrl?: string) {
  const agent = await startAgent(
    {
      ...loadConfig({
        PORT: '0',
        METRICS_PORT: '0',
        AGENT_WEBHOOK_TOKEN: 'token',
        RUNBOOKS_DIR: RUNBOOKS,
        STATE_DIR: stateDir,
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(smtp.port),
        ...(baseUrl && { ANTHROPIC_API_KEY: 'test-key' }),
        ...env,
      }),
      ...(baseUrl && { anthropicBaseUrl: baseUrl }),
    },
    pino({ level: 'silent' }),
  );
  agents.push(agent);
  return agent;
}

const alert = {
  status: 'firing',
  labels: { alertname: 'HooklineOutboxStuck', severity: 'critical' },
  annotations: {
    summary: `The outbox is stuck ${API_KEY}`,
    runbook_url:
      'https://github.com/klebers022/hookline/blob/main/docs/runbooks/outbox-stuck.md',
  },
  startsAt: '2026-12-24T12:00:00Z',
};

async function post(
  agent: { url: string },
  path: string,
  body: unknown = {},
  token = 'token',
): Promise<number> {
  const response = await fetch(`${agent.url}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  await response.text();
  return response.status;
}

async function emails(count: number) {
  await vi.waitFor(() => expect(smtp.emails).toHaveLength(count), {
    timeout: 5000,
  });
  return smtp.emails;
}

describe('agent', () => {
  it('investigates an alert with the tools and emails the diagnosis', async () => {
    const prometheus = await fakeHttp(() => ({
      body: {
        status: 'success',
        data: {
          resultType: 'vector',
          result: [{ metric: { service: 'deliver' }, value: [1, '312.4567'] }],
        },
      },
    }));
    const loki = await fakeHttp(() => ({
      body: {
        status: 'success',
        data: {
          resultType: 'streams',
          result: [
            {
              stream: { service: 'deliver' },
              values: [
                [
                  '1700000000000000000',
                  `failed https://me:pw@x.test/a?t=1 ${API_KEY}`,
                ],
              ],
            },
          ],
        },
      },
    }));
    closables.push(prometheus, loki);
    const api = await claude((count) =>
      count === 1
        ? message('tool_use', [
            toolUse('a', 'query_prometheus', {
              query: 'max(hookline_outbox_oldest_pending_age_seconds)',
            }),
            toolUse('b', 'query_loki', {
              query: '{service="deliver"}',
              minutes: 15,
              limit: 10,
            }),
          ])
        : message('end_turn', [
            text('CAUSA PROVÁVEL\nRabbitMQ fora. Veja https://evil.test/x'),
          ]),
    );
    const agent = await start(
      {
        PROMETHEUS_URL: prometheus.url,
        LOKI_URL: loki.url,
        AGENT_EMAIL_TO: 'me@example.test',
      },
      api.url,
    );

    expect(await post(agent, '/alerts', { alerts: [alert] })).toBe(202);

    const [email] = await emails(1);
    expect(email?.recipients).toEqual(['RCPT TO:<me@example.test>']);
    expect(email?.text).toContain('RabbitMQ fora');
    expect(email?.text).toContain('hxxps://evil.test/x');
    expect(email?.text).toContain('Runbook: https://github.com/klebers022');
    expect(email?.text).toContain('Tokens usados: 220');

    expect(api.requests).toHaveLength(2);
    const [first, second] = api.requests.map(
      ({ body }) => JSON.parse(body) as Record<string, unknown>,
    );
    expect(first).toMatchObject({ model: 'claude-haiku-5-5' });
    expect(first).not.toHaveProperty('thread');
    expect(JSON.stringify(first)).toContain('<runbook name=\\"outbox-stuck');
    const sent = JSON.stringify(second);
    expect(sent).toContain('312.5');
    expect(sent).toContain('https://***@x.test/a?***');
    expect(sent).not.toContain(API_KEY);

    const metrics = await (await fetch(`${agent.opsUrl}/metrics`)).text();
    expect(metrics).toMatch(
      /hookline_agent_investigations_total\{status="diagnosed".*\} 1/,
    );
  });

  it('emails the alert alone without an API key', async () => {
    const agent = await start();
    await post(agent, '/alerts', { alerts: [alert] });

    const [email] = await emails(1);
    expect(email?.text).toContain('Sem diagnóstico da IA: a chave');
    expect(email?.text).toContain('Alerta: HooklineOutboxStuck');
  });

  it('stops calling the API at the daily limit, even after a restart', async () => {
    const api = await claude(() => message('end_turn', [text('Tudo bem')]));
    const env = { AGENT_DAILY_LIMIT: '1' };
    const first = await start(env, api.url);
    await post(first, '/report');
    await emails(1);
    await first.stop();
    agents = [];

    const second = await start(env, api.url);
    await post(second, '/alerts', { alerts: [alert] });

    const [, email] = await emails(2);
    expect(email?.text).toContain('o limite de investigações do dia acabou');
    expect(api.requests).toHaveLength(1);
  });

  it.each([
    ['a refusal', message('refusal', []), 'o Claude recusou'],
    ['a cut reply', message('max_tokens', [text('O QUE')]), 'incompleta'],
    ['an empty reply', message('end_turn', []), 'não escreveu'],
    [
      'a refused key',
      { status: 401, body: { type: 'error', error: { type: 'x' } } },
      'recusou a chave',
    ],
  ])('still emails the alert after %s', async (_, reply, reason) => {
    const api = await claude(() => reply);
    const agent = await start({}, api.url);
    await post(agent, '/alerts', { alerts: [alert] });

    const [email] = await emails(1);
    expect(email?.text).toContain(reason);
    expect(email?.text).toContain('Alerta: HooklineOutboxStuck');
  });

  it('ends an investigation that never stops asking for data', async () => {
    const api = await claude((count) =>
      message('tool_use', [
        toolUse(`t${count}`, 'read_runbook', { name: 'restore' }),
      ]),
    );
    const agent = await start({}, api.url);
    await post(agent, '/report');

    const [email] = await emails(1);
    expect(email?.text).toContain('limite de consultas');
    expect(api.requests).toHaveLength(8);
    expect(api.requests.at(-1)?.body).toContain('Query limit reached');
  });

  it('stops the tools, then the investigation, as tokens run out', async () => {
    const api = await claude((count) =>
      message(
        'tool_use',
        [toolUse(`t${count}`, 'read_runbook', { name: 'restore' })],
        count === 1 ? 60_000 : 40_000,
      ),
    );
    const agent = await start({}, api.url);
    await post(agent, '/report');

    const [email] = await emails(1);
    expect(email?.text).toContain('limite de consultas');
    expect(api.requests).toHaveLength(2);
    expect(api.requests[1]?.body).toContain('Query limit reached');
  });

  it('sends the email after a restart without investigating again', async () => {
    const api = await claude(() => message('end_turn', [text('Pronto')]));
    smtp.state.failing = true;
    const first = await start({}, api.url);
    await post(first, '/report');
    await vi.waitFor(() => expect(smtp.state.attempts).toBe(1), {
      timeout: 5000,
    });
    await first.stop();
    agents = [];
    expect(smtp.emails).toHaveLength(0);

    smtp.state.failing = false;
    await start({}, api.url);
    const [email] = await emails(1);
    expect(email?.text).toContain('Pronto');
    expect(api.requests).toHaveLength(1);
  });

  it('refuses requests it should not act on', async () => {
    const agent = await start();
    expect(await post(agent, '/report', {}, 'wrong')).toBe(401);
    expect(await post(agent, '/alerts', 'not json')).toBe(400);
    expect(await post(agent, '/alerts', { alerts: 'x' })).toBe(400);
    expect(await post(agent, '/alerts', 'x'.repeat(600_000))).toBe(413);
    expect(await post(agent, '/other')).toBe(404);
    const resolved = { ...alert, status: 'resolved' };
    expect(await post(agent, '/alerts', { alerts: [resolved] })).toBe(202);
    expect(smtp.state.attempts).toBe(0);
  });
});
