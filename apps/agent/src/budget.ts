import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  day: z.string(),
  used: z.number().int().nonnegative(),
});

export interface Budget {
  // Spends one investigation of the day. False when there is none left.
  take(): Promise<boolean>;
}

// How many investigations a day may call the Claude API. The count is a file
// on the agent's volume, so a pod that keeps restarting cannot start it over.
// Days are UTC.
export function createBudget(
  stateDir: string,
  dailyLimit: number,
  now: () => Date = () => new Date(),
): Budget {
  const file = join(stateDir, 'budget.json');

  const usedOn = async (day: string): Promise<number> => {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return 0;
      }
      throw error;
    }
    try {
      const saved = schema.parse(JSON.parse(text));
      return saved.day === day ? saved.used : 0;
    } catch {
      // A count that cannot be read is a spent one: the emails still go
      // out, and tomorrow starts from zero.
      return dailyLimit;
    }
  };

  return {
    async take() {
      const day = now().toISOString().slice(0, 10);
      const used = await usedOn(day);
      const allowed = used < dailyLimit;
      const count = allowed ? used + 1 : used;
      // Written before the call it pays for, and in one step.
      await writeFile(`${file}.tmp`, JSON.stringify({ day, used: count }));
      await rename(`${file}.tmp`, file);
      return allowed;
    },
  };
}
