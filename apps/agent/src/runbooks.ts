import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Every runbook, by name, read once at the start. The model picks from this
// list and never gives a path.
export async function loadRunbooks(
  dir: string,
): Promise<ReadonlyMap<string, string>> {
  const files = (await readdir(dir)).filter((file) => file.endsWith('.md'));
  if (files.length === 0) {
    throw new Error(`No runbooks in ${dir}`);
  }
  return new Map(
    await Promise.all(
      files
        .sort()
        .map(
          async (file) =>
            [file.slice(0, -3), await readFile(join(dir, file), 'utf8')] as [
              string,
              string,
            ],
        ),
    ),
  );
}
