import {
  Counter,
  createRegistry,
  Gauge,
  startOpsServer,
} from '@hookline/shared';
import { mkdir } from 'node:fs/promises';
import type { Logger } from 'pino';
import { createBudget } from './budget.js';
import type { AgentConfig } from './config.js';
import { createMailer } from './email.js';
import { createInvestigator } from './investigate.js';
import { startQueue } from './queue.js';
import { loadRunbooks } from './runbooks.js';
import { startServer } from './server.js';

export async function startAgent(config: AgentConfig, logger: Logger) {
  const registry = createRegistry('agent');
  const registers = [registry];
  const investigations = new Counter({
    name: 'hookline_agent_investigations_total',
    help: 'Investigations ended: diagnosed, skipped (no key or daily limit) or failed.',
    labelNames: ['status'] as const,
    registers,
  });
  const tokens = new Counter({
    name: 'hookline_agent_tokens_total',
    help: 'Claude API tokens used, input and output.',
    registers,
  });
  const emails = new Counter({
    name: 'hookline_agent_emails_total',
    help: 'Emails sent, and attempts to send one that failed.',
    labelNames: ['result'] as const,
    registers,
  });

  await mkdir(config.stateDir, { recursive: true });
  const runbooks = await loadRunbooks(config.runbooksDir);

  const queue = await startQueue({
    stateDir: config.stateDir,
    investigate: createInvestigator({
      ...(config.anthropicApiKey && { apiKey: config.anthropicApiKey }),
      ...(config.anthropicBaseUrl && { baseUrl: config.anthropicBaseUrl }),
      prometheusUrl: config.prometheusUrl,
      lokiUrl: config.lokiUrl,
      runbooks,
      budget: createBudget(config.stateDir, config.dailyLimit),
      onError: (error) => logger.error({ err: error }, 'Investigation failed'),
    }),
    sendEmail: createMailer(config.smtp, config.emailFrom, config.emailTo),
    logger,
    onInvestigated: ({ status, tokens: used }) => {
      investigations.inc({ status });
      tokens.inc(used);
    },
    onEmail: (result) => emails.inc({ result }),
  });
  new Gauge({
    name: 'hookline_agent_jobs_pending',
    help: 'Alerts and reports whose email was not sent yet.',
    registers,
    collect() {
      this.set(queue.size());
    },
  });

  const server = await startServer({
    host: config.host,
    port: config.port,
    token: config.webhookToken,
    queue,
    logger,
  });
  const ops = await startOpsServer({
    registry,
    host: config.metricsHost,
    port: config.metricsPort,
  });

  return {
    url: server.url,
    opsUrl: ops.url,
    async stop() {
      await server.close();
      await queue.stop();
      await ops.close();
    },
  };
}
