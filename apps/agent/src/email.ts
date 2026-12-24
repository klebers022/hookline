import { createTransport } from 'nodemailer';
import { describeAlert } from './alerts.js';
import type { SmtpConfig } from './config.js';
import type { Investigation, Task } from './investigate.js';

export interface Email {
  subject: string;
  text: string;
}

// A link in the diagnosis could have come from a log line that a third party
// wrote, so none is left clickable. The runbook link comes from the alert.
function withoutLinks(text: string): string {
  return text.replace(/\bhttps?:\/\//gi, (scheme) =>
    scheme.toLowerCase().replace('http', 'hxxp'),
  );
}

function subjectFor(task: Task): string {
  if (task.type === 'report') {
    return '[Hookline] Relatório de saúde';
  }
  const names = new Set(
    task.alerts.map(({ labels }) => labels.alertname ?? 'alerta'),
  );
  const critical = task.alerts.some(
    ({ labels }) => labels.severity === 'critical',
  );
  return `[Hookline] ${critical ? 'CRÍTICO: ' : ''}${[...names].join(', ')}`
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

export function composeEmail(task: Task, investigation: Investigation): Email {
  const parts: string[] = [];
  if (investigation.status === 'diagnosed') {
    parts.push(
      withoutLinks(investigation.text),
      'Diagnóstico escrito por IA a partir de métricas, logs e runbooks. Confira antes de agir.',
    );
  } else {
    parts.push(`Sem diagnóstico da IA: ${investigation.reason}.`);
  }
  if (task.type === 'alerts') {
    parts.push(
      `DADOS DO ALERTA\n\n${task.alerts.map(describeAlert).join('\n\n')}`,
    );
  }
  if (investigation.tokens > 0) {
    parts.push(`Tokens usados: ${investigation.tokens}`);
  }
  return { subject: subjectFor(task), text: `${parts.join('\n\n---\n\n')}\n` };
}

export type SendEmail = (email: Email) => Promise<void>;

export function createMailer(
  { host, port, user, password }: SmtpConfig,
  from: string,
  to: string,
): SendEmail {
  const secure = port === 465;
  const transport = createTransport({
    host,
    port,
    secure,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    // A password never goes out over a connection that is not encrypted.
    ...(user && password
      ? { auth: { user, pass: password }, requireTLS: !secure }
      : {}),
  });
  return async ({ subject, text }) => {
    await transport.sendMail({ from, to, subject, text });
  };
}
