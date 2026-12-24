import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from 'pino';
import { webhookSchema } from './alerts.js';
import type { Queue } from './queue.js';

const MAX_BODY_BYTES = 512 * 1024;

export interface ServerOptions {
  host: string;
  port: number;
  token: string;
  queue: Queue;
  logger: Logger;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest();

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Body too large');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

// POST /alerts takes Alertmanager's webhook and POST /report asks for a
// health report. Both answer 202 once the job is on disk; the email comes
// later. Alertmanager sends again whatever gets a 5xx.
export async function startServer({
  host,
  port,
  token,
  queue,
  logger,
}: ServerOptions) {
  const expected = digest(`Bearer ${token}`);

  const handle = async (request: IncomingMessage): Promise<string> => {
    const route = `${request.method} ${request.url}`;
    if (route !== 'POST /alerts' && route !== 'POST /report') {
      throw new HttpError(404, 'Not found');
    }
    const given = digest(request.headers.authorization ?? '');
    if (!timingSafeEqual(given, expected)) {
      throw new HttpError(401, 'Unauthorized');
    }

    let added: boolean;
    if (route === 'POST /report') {
      added = await queue.add({ type: 'report' });
    } else {
      const parsed = webhookSchema.safeParse(await readJson(request));
      if (!parsed.success) {
        throw new HttpError(400, 'Not an Alertmanager webhook');
      }
      const alerts = parsed.data.alerts.filter(
        ({ status }) => status === 'firing',
      );
      if (alerts.length === 0) {
        return 'ignored';
      }
      logger.info(
        { alerts: alerts.map(({ labels }) => labels.alertname) },
        'Alerts received',
      );
      added = await queue.add({ type: 'alerts', alerts });
    }
    if (!added) {
      throw new HttpError(503, 'Too many jobs waiting');
    }
    return 'accepted';
  };

  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, {
        'content-type': 'application/json',
        // What is left of a refused body is not read.
        ...(status >= 400 && { connection: 'close' }),
      });
      response.end(JSON.stringify(body));
    };
    handle(request).then(
      (status) => answer(202, { status }),
      (error: unknown) => {
        if (error instanceof HttpError) {
          answer(error.status, { error: error.message });
          return;
        }
        logger.error({ err: error }, 'Request failed');
        answer(500, { error: 'Internal error' });
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://${host}:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      }),
  };
}
