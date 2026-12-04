import express from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertPublicHttpUrl } from './safety.js';
import { inspectWebsite } from './runner.js';
import { loadRuns, saveRuns } from './store.js';
import type { QaRun } from './types.js';

const app = express();
const port = Number(process.env.PORT ?? 4174);
const runs = await loadRuns();
let active = false;
const MAX_RETAINED_RUNS = 3;
const runStartWindows = new Map<string, { count: number; resetAt: number }>();
const RUN_START_WINDOW_MS = 5 * 60_000;
const RUN_START_LIMIT = 10;
app.use(express.json({ limit: '16kb' }));
app.use('/artifacts', express.static(path.resolve('artifacts'), { dotfiles: 'deny', index: false, fallthrough: false }));

const inputSchema = z.object({ url: z.string().trim().min(1).max(2048) });

function limitRunStarts(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const now = Date.now();
  for (const [ip, window] of runStartWindows) if (window.resetAt <= now) runStartWindows.delete(ip);
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let window = runStartWindows.get(key);
  if (!window || window.resetAt <= now) {
    window = { count: 0, resetAt: now + RUN_START_WINDOW_MS };
    runStartWindows.set(key, window);
  }
  if (window.count >= RUN_START_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((window.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: `You can start ${RUN_START_LIMIT} runs every 5 minutes from this address. Try again in about ${Math.ceil(retryAfter / 60)} minute(s).` });
    return;
  }
  window.count++;
  next();
}

async function persist(): Promise<void> { await saveRuns(runs); }
async function removeRun(run: QaRun): Promise<void> {
  const index = runs.findIndex((item) => item.id === run.id);
  if (index === -1) return;
  if (run.status === 'queued' || run.status === 'running') throw new Error('A run cannot be deleted while it is active.');
  const artifactsRoot = path.resolve('artifacts');
  const artifactPath = path.resolve(artifactsRoot, run.id);
  if (!artifactPath.startsWith(`${artifactsRoot}${path.sep}`)) throw new Error('Invalid run artifact path.');
  await rm(artifactPath, { recursive: true, force: true });
  runs.splice(index, 1);
  await persist();
}
async function pump(): Promise<void> {
  if (active) return;
  const next = runs.find((run) => run.status === 'queued');
  if (!next) return;
  active = true; next.status = 'running'; next.startedAt = new Date().toISOString(); next.progress = 'Starting browser'; await persist();
  await inspectWebsite(next, persist);
  await persist(); active = false; void pump();
}

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/runs', (_req, res) => res.json(runs.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))));
app.get('/api/runs/:id', (req, res) => {
  const run = runs.find((item) => item.id === req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  return res.json(run);
});
app.delete('/api/runs/:id', async (req, res) => {
  const run = runs.find((item) => item.id === req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  if (run.status === 'queued' || run.status === 'running') return res.status(409).json({ error: 'Wait for this run to finish before deleting it.' });
  try { await removeRun(run); return res.status(204).end(); }
  catch (error) { return res.status(500).json({ error: error instanceof Error ? error.message : 'Could not delete the run.' }); }
});
app.post('/api/runs', limitRunStarts, async (req, res) => {
  const parsed = inputSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid website URL.' });
  try {
    const url = await assertPublicHttpUrl(parsed.data.url);
    if (runs.filter((run) => run.status === 'queued' || run.status === 'running').length >= 3) {
      res.setHeader('Retry-After', '30');
      return res.status(429).json({ error: 'There are already three active runs. Try again when one finishes.' });
    }
    while (runs.length >= MAX_RETAINED_RUNS) {
      const oldestFinished = runs
        .filter((run) => run.status === 'completed' || run.status === 'failed')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!oldestFinished) return res.status(429).json({ error: 'All three saved runs are still active. Wait for one to finish before starting another.' });
      await removeRun(oldestFinished);
    }
    const run: QaRun = { id: randomUUID(), targetUrl: url.href, status: 'queued', createdAt: new Date().toISOString(), progress: 'Waiting for the QA worker', pagesChecked: 0, linksChecked: 0, findings: [] };
    runs.push(run); await persist(); void pump(); return res.status(202).json(run);
  } catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid website URL.' }); }
});

const clientDist = path.resolve('dist');
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*path', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

app.listen(port, () => console.log(`QA agent API listening on http://localhost:${port}`));
