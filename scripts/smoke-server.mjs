import { spawn } from 'node:child_process';

const port = 41000 + Math.floor(Math.random() * 15_000);
const baseUrl = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    PORT: String(port),
    NODE_ENV: 'test',
    SUPABASE_URL: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    APP_USERNAME: '',
    APP_PASSWORD: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let logs = '';
let spawnError = '';
child.on('error', (error) => { spawnError = error.message; });
child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
child.stderr.on('data', (chunk) => { logs += chunk.toString(); });

async function waitForServer() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (spawnError) throw new Error('Could not start the server process: ' + spawnError);
    if (child.exitCode !== null) throw new Error('Server exited before becoming ready.\n' + logs);
    try {
      const response = await fetch(baseUrl + '/api/health', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Server health check timed out.\n' + logs);
}

try {
  await waitForServer();

  const health = await fetch(baseUrl + '/api/health').then((response) => response.json());
  if (health.status !== 'ok') throw new Error('Health endpoint returned an unexpected response.');

  const runsResponse = await fetch(baseUrl + '/api/runs');
  if (!runsResponse.ok || !Array.isArray(await runsResponse.json())) throw new Error('Run list endpoint failed.');

  const invalidResponse = await fetch(baseUrl + '/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://localhost:4174' }),
  });
  if (invalidResponse.status !== 400) throw new Error('Private URL validation did not reject localhost.');

  console.log('Server health, report list, and private-URL rejection checks passed.');
} finally {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await stopped;
  }
}
