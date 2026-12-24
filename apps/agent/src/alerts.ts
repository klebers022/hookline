import { z } from 'zod';

const alertSchema = z.object({
  status: z.string(),
  labels: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.string()).default({}),
  startsAt: z.string(),
});

// What Alertmanager sends to a webhook, less the fields the agent ignores.
export const webhookSchema = z.object({
  alerts: z.array(alertSchema).max(200),
});

export type Alert = z.infer<typeof alertSchema>;

// The runbook an alert links to, by its file name: outbox-stuck.
export function runbookName(alert: Alert): string | undefined {
  return /\/runbooks\/([a-z0-9-]+)\.md$/.exec(
    alert.annotations.runbook_url ?? '',
  )?.[1];
}

export function describeAlert(alert: Alert): string {
  const { alertname = 'unknown', ...labels } = alert.labels;
  const { summary, description, runbook_url: runbook } = alert.annotations;
  return [
    `Alerta: ${alertname}`,
    ...(summary ? [`Resumo: ${summary}`] : []),
    ...(description ? [`Descrição: ${description}`] : []),
    `Desde: ${alert.startsAt}`,
    `Rótulos: ${
      Object.entries(labels)
        .map(([name, value]) => `${name}=${value}`)
        .join(', ') || 'nenhum'
    }`,
    ...(runbook ? [`Runbook: ${runbook}`] : []),
  ].join('\n');
}
