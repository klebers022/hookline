import { createServer, type IncomingMessage, type Server } from 'node:http';
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
} from 'node:net';

async function listen(server: Server | TcpServer): Promise<number> {
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) {
    body += String(chunk);
  }
  return body;
}

export interface Reply {
  status?: number;
  body: unknown;
}

export interface Seen {
  url: URL;
  headers: IncomingMessage['headers'];
  body: string;
}

// An HTTP service that answers whatever the test says and keeps the requests.
export async function fakeHttp(answer: (seen: Seen, count: number) => Reply) {
  const requests: Seen[] = [];
  const server = createServer((request, response) => {
    void bodyOf(request).then((body) => {
      const seen = {
        url: new URL(request.url ?? '/', 'http://fake'),
        headers: request.headers,
        body,
      };
      requests.push(seen);
      const reply = answer(seen, requests.length);
      response.writeHead(reply.status ?? 200, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(reply.body));
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function decode(message: string): string {
  const split = message.indexOf('\r\n\r\n');
  const head = message.slice(0, split);
  const body = message.slice(split + 4);
  if (/transfer-encoding: base64/i.test(head)) {
    return Buffer.from(body, 'base64').toString('utf8');
  }
  if (/transfer-encoding: quoted-printable/i.test(head)) {
    const bytes = body
      .replace(/=\r\n/g, '')
      .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    return Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return body;
}

// Just enough SMTP to receive an email. While `failing`, it refuses them.
export async function fakeSmtp() {
  const state = { failing: false, attempts: 0 };
  const emails: { recipients: string[]; text: string }[] = [];
  const server = createTcpServer((socket) => {
    let buffer = '';
    let inData = false;
    let recipients: string[] = [];
    socket.on('error', () => {});
    socket.write('220 fake\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
        if (end < 0) {
          return;
        }
        const part = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          inData = false;
          emails.push({
            recipients,
            text: decode(Buffer.from(part, 'latin1').toString('utf8')),
          });
          recipients = [];
          socket.write('250 ok\r\n');
        } else if (part.startsWith('MAIL')) {
          state.attempts += 1;
          socket.write(state.failing ? '451 try later\r\n' : '250 ok\r\n');
        } else if (part.startsWith('RCPT')) {
          recipients.push(part);
          socket.write('250 ok\r\n');
        } else if (part === 'DATA') {
          inData = true;
          socket.write('354 go on\r\n');
        } else if (part === 'QUIT') {
          socket.end('221 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  });
  const port = await listen(server);
  return { port, state, emails, close: () => server.close() };
}

export function message(
  stopReason: string,
  content: unknown[],
  inputTokens = 100,
): Reply {
  return {
    body: {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 10 },
    },
  };
}

export const text = (value: string) => ({ type: 'text', text: value });

export const toolUse = (id: string, name: string, input: unknown) => ({
  type: 'tool_use',
  id,
  name,
  input,
});
