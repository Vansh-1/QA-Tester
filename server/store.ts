import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { QaRun } from './types.js';

const dataDir = path.resolve('data');
const file = path.join(dataDir, 'runs.json');
let writes = Promise.resolve();

export async function loadRuns(): Promise<QaRun[]> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as QaRun[];
    return parsed.map((run) => run.status === 'running' || run.status === 'queued'
      ? { ...run, status: 'failed', progress: 'Interrupted when the server restarted', error: 'The server restarted before this run finished.' }
      : run);
  } catch { return []; }
}

export async function saveRuns(runs: QaRun[]): Promise<void> {
  writes = writes.then(async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, JSON.stringify(runs, null, 2), 'utf8');
  });
  return writes;
}
