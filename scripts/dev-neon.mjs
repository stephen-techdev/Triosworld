/**
 * Run the whole local stack: Neon gateway + Vite.
 *
 *   npm run dev:neon
 *
 * The gateway listens on http://localhost:54321 and speaks the Supabase URL
 * shapes the app already uses. Vite starts in `neon.local` mode so it loads
 * .env.neon.local (VITE_SUPABASE_URL points at the gateway).
 *
 * If a healthy gateway is already running it is reused and left running when
 * Vite exits; a gateway started by this script is stopped with it.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvFile } from '../local/env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = readEnvFile(resolve(root, '.env.neon.local'));
const base = String(env.LOCAL_SUPABASE_URL || 'http://localhost:54321').replace(/\/+$/, '');
const port = Number(env.LOCAL_PORT || 54321);

if (!env.DATABASE_URL) {
  console.error('Missing DATABASE_URL in .env.neon.local.');
  process.exit(1);
}

const children = [];
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

function run(label, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    ...options,
  });
  child.on('error', (error) => {
    console.error(`[${label}] failed to start:`, error.message);
    stop(1);
  });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    console.error(`[${label}] exited (${signal ?? code}).`);
    stop(code ?? 1);
  });
  children.push(child);
  return child;
}

async function gatewayHealthy() {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.service === 'triosworld-local-gateway';
  } catch {
    return false;
  }
}

async function waitForGateway(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await gatewayHealthy()) return true;
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

const alreadyRunning = await gatewayHealthy();
if (alreadyRunning) {
  console.log(`Reusing local gateway at ${base}`);
} else {
  console.log(`Starting local gateway at ${base} (port ${port})`);
  run('gateway', process.execPath, [resolve(root, 'local', 'server.mjs')]);
  if (!(await waitForGateway())) {
    console.error(`Gateway did not become healthy at ${base}/health.`);
    stop(1);
  } else {
    console.log('Gateway ready.');
  }
}

const viteBin = resolve(root, 'node_modules', 'vite', 'bin', 'vite.js');
if (!existsSync(viteBin)) {
  console.error('Vite is not installed. Run npm install first.');
  stop(1);
} else {
  run('vite', process.execPath, [viteBin, '--mode', 'neon.local']);
}
