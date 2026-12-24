import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import { composeEmail, type Email, type SendEmail } from './email.js';
import type { Investigate, Investigation, Task } from './investigate.js';

const MAX_PENDING = 100;
const EMAIL_RETRY_MS = [5_000, 30_000, 60_000, 5 * 60_000];

interface Job {
  task: Task;
  // Set once the investigation ends, so that a failed email, or a restart,
  // does not pay for it again.
  email?: Email;
}

export interface QueueOptions {
  stateDir: string;
  investigate: Investigate;
  sendEmail: SendEmail;
  logger: Logger;
  onInvestigated?: (investigation: Investigation) => void;
  onEmail?: (result: 'sent' | 'failed') => void;
  emailRetryMs?: number[];
}

export interface Queue {
  // Resolves once the job is on disk. False when too many are waiting.
  add(task: Task): Promise<boolean>;
  size(): number;
  stop(): Promise<void>;
}

// Jobs run one at a time, in order. Each is a file until its email is sent,
// so an alert the agent said yes to outlives a crash or a restart.
export async function startQueue({
  stateDir,
  investigate,
  sendEmail,
  logger,
  onInvestigated = () => {},
  onEmail = () => {},
  emailRetryMs = EMAIL_RETRY_MS,
}: QueueOptions): Promise<Queue> {
  const dir = join(stateDir, 'pending');
  await mkdir(dir, { recursive: true });
  const pending = (await readdir(dir))
    .filter((file) => file.endsWith('.json'))
    .sort();

  const stopping = new AbortController();
  const { signal } = stopping;
  let sequence = 0;
  let wake = () => {};

  const save = async (file: string, job: Job) => {
    const path = join(dir, file);
    await writeFile(`${path}.tmp`, JSON.stringify(job));
    await rename(`${path}.tmp`, path);
  };

  const deliver = async (email: Email) => {
    for (let failures = 0; ; failures += 1) {
      try {
        await sendEmail(email);
        onEmail('sent');
        return;
      } catch (error) {
        onEmail('failed');
        logger.error({ err: error, failures }, 'Failed to send the email');
      }
      const wait = emailRetryMs[Math.min(failures, emailRetryMs.length - 1)];
      await sleep(wait, undefined, { signal });
    }
  };

  const work = async (file: string) => {
    const path = join(dir, file);
    let job: Job;
    try {
      job = JSON.parse(await readFile(path, 'utf8')) as Job;
    } catch (error) {
      // Kept on disk for someone to look at, out of the way of the others.
      logger.error({ err: error, file }, 'Unreadable job');
      await rename(path, `${path}.bad`);
      return;
    }
    if (!job.email) {
      const investigation = await investigate(job.task, signal);
      // Cut short by the shutdown: the next start does it again.
      signal.throwIfAborted();
      onInvestigated(investigation);
      logger.info(
        { status: investigation.status, tokens: investigation.tokens },
        'Investigation ended',
      );
      job.email = composeEmail(job.task, investigation);
      await save(file, job);
    }
    await deliver(job.email);
    await rm(path);
  };

  const run = async () => {
    while (!signal.aborted) {
      const [file] = pending;
      if (!file) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      try {
        await work(file);
        pending.shift();
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        // The disk failed. The job stays first in line.
        logger.error({ err: error, file }, 'Job failed');
        await sleep(5_000, undefined, { signal }).catch(() => {});
      }
    }
  };
  const running = run();

  return {
    async add(task) {
      if (signal.aborted || pending.length >= MAX_PENDING) {
        return false;
      }
      sequence += 1;
      const order = `${Date.now()}-${String(sequence).padStart(6, '0')}`;
      const file = `${order}-${randomUUID()}.json`;
      await save(file, { task });
      pending.push(file);
      wake();
      return true;
    },
    size: () => pending.length,
    async stop() {
      stopping.abort();
      wake();
      await running;
    },
  };
}
