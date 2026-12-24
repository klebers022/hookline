import { requireEnv } from '@hookline/shared';

export interface SmtpConfig {
  host: string;
  port: number;
  user?: string;
  password?: string;
}

export interface AgentConfig {
  host: string;
  port: number;
  metricsHost: string;
  metricsPort: number;
  webhookToken: string;
  prometheusUrl: string;
  lokiUrl: string;
  runbooksDir: string;
  stateDir: string;
  dailyLimit: number;
  // Without a key the agent works too: every email goes out with the
  // alert's own data and no diagnosis.
  anthropicApiKey?: string;
  // Only the tests change it, to a fake API.
  anthropicBaseUrl?: string;
  smtp: SmtpConfig;
  emailFrom: string;
  emailTo: string;
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(env[name] || fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
    throw new Error('Set both SMTP_USER and SMTP_PASSWORD, or neither');
  }
  return {
    host: env.HOST || '127.0.0.1',
    port: integer(env, 'PORT', 4100, 0, 65_535),
    metricsHost: env.METRICS_HOST || '127.0.0.1',
    metricsPort: integer(env, 'METRICS_PORT', 9467, 0, 65_535),
    webhookToken: requireEnv('AGENT_WEBHOOK_TOKEN', env),
    prometheusUrl: env.PROMETHEUS_URL || 'http://localhost:9090',
    lokiUrl: env.LOKI_URL || 'http://localhost:3100',
    runbooksDir: requireEnv('RUNBOOKS_DIR', env),
    stateDir: requireEnv('STATE_DIR', env),
    dailyLimit: integer(env, 'AGENT_DAILY_LIMIT', 10, 0, 100),
    ...(env.ANTHROPIC_API_KEY && { anthropicApiKey: env.ANTHROPIC_API_KEY }),
    smtp: {
      host: env.SMTP_HOST || 'localhost',
      port: integer(env, 'SMTP_PORT', 1025, 1, 65_535),
      ...(env.SMTP_USER && { user: env.SMTP_USER }),
      ...(env.SMTP_PASSWORD && { password: env.SMTP_PASSWORD }),
    },
    // Gmail only sends as the account that signed in.
    emailFrom: env.AGENT_EMAIL_FROM || env.SMTP_USER || 'agent@hookline.test',
    emailTo: env.AGENT_EMAIL_TO || 'oncall@hookline.test',
  };
}
