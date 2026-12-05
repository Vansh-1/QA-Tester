import express from 'express';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertPublicHttpUrl } from './safety.js';
import { inspectWebsite } from './runner.js';
import { consumeRunStart, deleteRunData, isSupabaseConfigured, loadRuns, readArtifact, saveRuns } from './store.js';
import type { QaRun } from './types.js';

const app = express();
const port = Number(process.env.PORT ?? 4174);
const isProduction = process.env.NODE_ENV === 'production';
const appUsername = process.env.APP_USERNAME?.trim();
const appPassword = process.env.APP_PASSWORD;

if (Boolean(appUsername) !== Boolean(appPassword)) {
  throw new Error('Set both APP_USERNAME and APP_PASSWORD, or neither.');
}

if (isProduction && (!isSupabaseConfigured || !appUsername || !appPassword)) {
  throw new Error('Production requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, APP_USERNAME, and APP_PASSWORD.');
}

if (isProduction) app.set('trust proxy', 1);

const runs = await loadRuns();
let active = false;
const MAX_RETAINED_RUNS = 3;
const RUN_START_WINDOW_SECONDS = 5 * 60;
const RUN_START_LIMIT = 3;

function matchesSecret(received: string, expected: string): boolean {
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

app.use((req, res, next) => {
  if (req.path === '/api/health' || (!appUsername && !appPassword)) return next();

  const authorization = req.get('authorization') ?? '';
  if (authorization.startsWith('Basic ')) {
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator >= 0) {
      const username = decoded.slice(0, separator);
      const password = decoded.slice(separator + 1);
      if (matchesSecret(username, appUsername ?? '') && matchesSecret(password, appPassword ?? '')) return next();
    }
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="Fieldnote QA", charset="UTF-8"');
  return res.status(401).send('Sign in to use Fieldnote QA.');
});

app.use(express.json({ limit: '16kb' }));

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/artifacts/:runId/:filename', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.runId) || !/^page-\d{2}\.png$/.test(req.params.filename)) {
    return res.status(404).json({ error: 'Screenshot not found.' });
  }
  try {
    const image = await readArtifact(req.params.runId, req.params.filename);
    if (!image) return res.status(404).json({ error: 'Screenshot not found.' });
    return res.type('png').setHeader('Cache-Control', 'private, max-age=3600').send(image);
  } catch {
    return res.status(502).json({ error: 'Could not load this screenshot.' });
  }
});
app.use('/artifacts', express.static(path.resolve('artifacts'), { dotfiles: 'deny', index: false, fallthrough: false }));

const inputSchema = z.object({ url: z.string().trim().min(1).max(2048) });

async function persist(): Promise<void> { await saveRuns(runs); }

function baselineKey(value: string): string {
  const url = new URL(value);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.origin}${pathname}`;
}

async function removeRun(run: QaRun): Promise<void> {
  const index = runs.findIndex((item) => item.id === run.id);
  if (index === -1) return;
  if (run.status === 'queued' || run.status === 'running') throw new Error('A run cannot be deleted while it is active.');
  const artifactsRoot = path.resolve('artifacts');
  const artifactPath = path.resolve(artifactsRoot, run.id);
  if (!artifactPath.startsWith(artifactsRoot + path.sep)) throw new Error('Invalid run artifact path.');
  await rm(artifactPath, { recursive: true, force: true });
  await deleteRunData(run.id);
  runs.splice(index, 1);
  await persist();
}

async function pump(): Promise<void> {
  if (active) return;
  const next = runs.find((run) => run.status === 'queued');
  if (!next) return;
  active = true;
  next.status = 'running';
  next.startedAt = new Date().toISOString();
  next.progress = 'Starting browser';
  try {
    await persist();
    await inspectWebsite(next, persist);
    await persist();
  } catch (error) {
    next.status = 'failed';
    next.progress = 'Run could not be completed';
    next.error = error instanceof Error ? error.message : 'Unexpected worker error';
    next.finishedAt = new Date().toISOString();
    await persist().catch((persistError) => console.error('Could not save failed run:', persistError));
  } finally {
    active = false;
    void pump();
  }
}

app.get('/api/runs', (_req, res) => res.json(runs.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))));
app.get('/api/runs/:id', (req, res) => {
  const run = runs.find((item) => item.id === req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  return res.json(run);
});
app.post('/api/runs/:id/baseline', async (req, res) => {
  const run = runs.find((item) => item.id === req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  if (run.status !== 'completed') return res.status(409).json({ error: 'Only a completed report can be saved as a baseline.' });
  if (!run.contentItemSignatures?.length) return res.status(409).json({ error: 'This report did not detect any content items to compare. Save a report that detects articles or list items.' });

  const key = baselineKey(run.targetUrl);
  const clearedBaselineIds: string[] = [];
  for (const candidate of runs) {
    if (candidate.id !== run.id && candidate.isContentBaseline && baselineKey(candidate.targetUrl) === key) {
      candidate.isContentBaseline = false;
      clearedBaselineIds.push(candidate.id);
    }
  }
  run.isContentBaseline = true;
  try {
    await persist();
    return res.json({ runId: run.id, clearedBaselineIds });
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Could not save this baseline.' });
  }
});
app.delete('/api/runs/:id', async (req, res) => {
  const run = runs.find((item) => item.id === req.params.id);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  if (run.status === 'queued' || run.status === 'running') return res.status(409).json({ error: 'Wait for this run to finish before deleting it.' });
  try { await removeRun(run); return res.status(204).end(); }
  catch (error) { return res.status(500).json({ error: error instanceof Error ? error.message : 'Could not delete the run.' }); }
});
app.post('/api/runs', async (req, res) => {
  const parsed = inputSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter a valid website URL.' });

  let url: URL;
  try { url = await assertPublicHttpUrl(parsed.data.url); }
  catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid website URL.' }); }

  try {
    const limit = await consumeRunStart(req.ip || req.socket.remoteAddress || 'unknown', RUN_START_LIMIT, RUN_START_WINDOW_SECONDS);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return res.status(429).json({ error: 'You can start 3 runs every 5 minutes from this address. Try again later.' });
    }

    if (runs.filter((run) => run.status === 'queued' || run.status === 'running').length >= 3) {
      res.setHeader('Retry-After', '30');
      return res.status(429).json({ error: 'There are already three active runs. Try again when one finishes.' });
    }
    while (runs.length >= MAX_RETAINED_RUNS) {
      const oldestFinished = runs
        .filter((run) => (run.status === 'completed' || run.status === 'failed') && !run.isContentBaseline)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!oldestFinished) return res.status(429).json({ error: 'All three saved runs are still active. Wait for one to finish before starting another.' });
      await removeRun(oldestFinished);
    }

    const run: QaRun = {
      id: randomUUID(),
      targetUrl: url.href,
      status: 'queued',
      createdAt: new Date().toISOString(),
      progress: 'Waiting for the QA worker',
      pagesChecked: 0,
      linksChecked: 0,
      findings: [],
    };
    const baseline = runs.find((candidate) => candidate.isContentBaseline && baselineKey(candidate.targetUrl) === baselineKey(url.href));
    if (baseline?.contentItemSignatures?.length) {
      run.baselineRunId = baseline.id;
      run.baselineContentSignatures = baseline.contentItemSignatures;
    }
    runs.push(run);
    await persist();
    void pump();
    return res.status(202).json(run);
  } catch (error) {
    console.error('Could not start the QA run:', error);
    return res.status(503).json({ error: 'Fieldnote could not save or queue this run. Check the server configuration and try again.' });
  }
});

const clientDist = path.resolve('dist');
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*path', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

app.listen(port, () => console.log('Fieldnote QA listening on port ' + port));
