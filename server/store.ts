import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { QaRun } from './types.js';

const dataDir = path.resolve('data');
const file = path.join(dataDir, 'runs.json');
const artifactsDir = path.resolve('artifacts');
const rawSupabaseUrl = process.env.SUPABASE_URL?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const supabaseUrl = rawSupabaseUrl?.replace(/\/+$/, '');
const supabaseConfigured = Boolean(supabaseUrl && serviceRoleKey);

if (Boolean(rawSupabaseUrl) !== Boolean(serviceRoleKey)) {
  throw new Error('Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or neither.');
}

export const isSupabaseConfigured = supabaseConfigured;

let writes: Promise<void> = Promise.resolve();
const localRateWindows = new Map<string, { count: number; resetAt: number }>();

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  if (!serviceRoleKey) throw new Error('Supabase is not configured.');
  return {
    apikey: serviceRoleKey,
    Authorization: 'Bearer ' + serviceRoleKey,
    ...extra,
  };
}

async function checkResponse(response: Response, operation: string): Promise<Response> {
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    console.error(operation + ' failed with HTTP ' + response.status + ': ' + detail.slice(0, 500));
    throw new Error(operation + ' failed. Check the Supabase environment variables and SQL setup.');
  }
  return response;
}

async function recoverInterruptedRuns(runs: QaRun[]): Promise<QaRun[]> {
  return runs.map((run) => run.status === 'running' || run.status === 'queued'
    ? { ...run, status: 'failed', progress: 'Interrupted when the server restarted', error: 'The server restarted before this run finished.' }
    : run);
}

export async function loadRuns(): Promise<QaRun[]> {
  if (supabaseConfigured) {
    const response = await fetch(supabaseUrl + '/rest/v1/qa_runs?select=payload&order=created_at.desc', {
      headers: authHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    const rows = await checkResponse(response, 'Loading reports').then((res) => res.json() as Promise<Array<{ payload: QaRun }>>);
    return recoverInterruptedRuns(rows.map((row) => row.payload));
  }

  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as QaRun[];
    return recoverInterruptedRuns(parsed);
  } catch { return []; }
}

export async function saveRuns(runs: QaRun[]): Promise<void> {
  writes = writes.catch(() => undefined).then(async () => {
    if (supabaseConfigured) {
      if (!runs.length) return;
      const payload = runs.map((run) => ({ id: run.id, created_at: run.createdAt, payload: run }));
      const response = await fetch(supabaseUrl + '/rest/v1/qa_runs?on_conflict=id', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      await checkResponse(response, 'Saving reports');
      return;
    }

    await mkdir(dataDir, { recursive: true });
    await writeFile(file, JSON.stringify(runs, null, 2), 'utf8');
  });
  return writes;
}

export async function readArtifact(runId: string, filename: string): Promise<Buffer | undefined> {
  if (supabaseConfigured) {
    const objectPath = encodeURIComponent(runId) + '/' + encodeURIComponent(filename);
    const response = await fetch(supabaseUrl + '/storage/v1/object/authenticated/qa-artifacts/' + objectPath, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return undefined;
    await checkResponse(response, 'Loading screenshot');
    return Buffer.from(await response.arrayBuffer());
  }

  try { return await readFile(path.join(artifactsDir, runId, filename)); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveArtifact(runId: string, filename: string): Promise<void> {
  if (!supabaseConfigured) return;
  const image = await readFile(path.join(artifactsDir, runId, filename));
  const objectPath = encodeURIComponent(runId) + '/' + encodeURIComponent(filename);
  const response = await fetch(supabaseUrl + '/storage/v1/object/qa-artifacts/' + objectPath, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'image/png', 'x-upsert': 'true' }),
    body: new Blob([image], { type: 'image/png' }),
    signal: AbortSignal.timeout(20_000),
  });
  await checkResponse(response, 'Saving screenshot');
}

export async function deleteRunData(runId: string): Promise<void> {
  if (!supabaseConfigured) return;
  const objectResponse = await fetch(supabaseUrl + '/storage/v1/object/qa-artifacts', {
    method: 'DELETE',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefixes: [runId + '/'] }),
    signal: AbortSignal.timeout(10_000),
  });
  await checkResponse(objectResponse, 'Deleting screenshots');

  const rowResponse = await fetch(supabaseUrl + '/rest/v1/qa_runs?id=eq.' + encodeURIComponent(runId), {
    method: 'DELETE',
    headers: authHeaders(),
    signal: AbortSignal.timeout(10_000),
  });
  await checkResponse(rowResponse, 'Deleting report');
}

export async function consumeRunStart(clientKey: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  if (supabaseConfigured) {
    const keyHash = createHash('sha256').update(serviceRoleKey + ':' + clientKey).digest('hex');
    const response = await fetch(supabaseUrl + '/rest/v1/rpc/consume_run_start', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_key: keyHash, p_limit: limit, p_window_seconds: windowSeconds }),
      signal: AbortSignal.timeout(10_000),
    });
    const rows = await checkResponse(response, 'Checking run limit').then((res) => res.json() as Promise<Array<{ allowed: boolean; retry_after: number }>>);
    const row = rows[0];
    if (!row) throw new Error('The Supabase run-limit function returned no result.');
    return { allowed: row.allowed, retryAfterSeconds: Math.max(1, row.retry_after) };
  }

  const now = Date.now();
  for (const [key, window] of localRateWindows) if (window.resetAt <= now) localRateWindows.delete(key);
  let window = localRateWindows.get(clientKey);
  if (!window || window.resetAt <= now) {
    window = { count: 0, resetAt: now + windowSeconds * 1000 };
    localRateWindows.set(clientKey, window);
  }
  if (window.count >= limit) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)) };
  }
  window.count++;
  return { allowed: true, retryAfterSeconds: windowSeconds };
}
