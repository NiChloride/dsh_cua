import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HelperClient } from '../lib/helper-client.js';
import { buildLauncherArgv } from '../lib/launcher.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const csPath = path.join(pkgRoot, 'native', 'CuaNative.cs');
const outDir = path.join(pkgRoot, 'demo-output');

function assert(cond, msg) {
  if (!cond) throw new Error(`Smoke assertion failed: ${msg}`);
}

async function main() {
  const argv = buildLauncherArgv({
    csPath,
    yieldQuietMs: 1200,
    doubleEscWindowMs: 800,
    textEventIntervalMs: 2,
  });

  const child = spawn(argv[0], argv.slice(1), {
    cwd: pkgRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const done = new Promise((resolve) => {
    child.once('exit', (code) => resolve(code));
  });

  const events = [];
  const client = new HelperClient({
    process: {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      done,
      terminate: () => {
        if (!child.killed) child.kill();
      },
    },
    maxResponseBytes: 64 * 1024 * 1024,
    onEvent: (evt) => events.push(evt),
  });

  try {
    console.log('[smoke] waiting for ready...');
    const ready = await client.whenReady(45000);
    console.log('[smoke] ready:', ready);
    assert(ready.hooksInstalled === true, 'hooksInstalled must be true on interactive Windows desktop');

    const status = await client.request('status', {}, { timeoutMs: 15000 });
    console.log('[smoke] status:', status);

    const wins = await client.request('listWindows', {}, { timeoutMs: 15000 });
    console.log('[smoke] listWindows count:', Array.isArray(wins.windows) ? wins.windows.length : 0);

    try {
      const shot = await client.request('screenshot', {}, { timeoutMs: 30000 });
      await fs.mkdir(outDir, { recursive: true });
      const pngPath = path.join(outDir, 'smoke-desktop.png');
      await fs.writeFile(pngPath, Buffer.from(String(shot.base64), 'base64'));
      console.log(`[smoke] screenshot saved (${shot.width}x${shot.height}) -> ${pngPath}`);
    } catch (err) {
      console.log('[smoke] screenshot failed (expected if session is locked):', err.message);
    }

    // 1. Simulate double-Esc emergency stop -> verify click rejected (no real input injected)
    await client.request('simulateSafetyEvent', { event: 'double-esc' }, { timeoutMs: 15000 });
    let stopRejected = false;
    try {
      await client.request('click', { x: 10, y: 10 }, { timeoutMs: 15000 });
    } catch (err) {
      stopRejected = err.code === 'EMERGENCY_STOP';
      console.log('[smoke] click during emergency-stop rejected as expected:', err.code);
    }
    assert(stopRejected, 'click must be rejected with EMERGENCY_STOP');

    // Resume
    await client.request('resume', {}, { timeoutMs: 15000 });
    const afterResume = await client.request('status', {}, { timeoutMs: 15000 });
    assert(afterResume.emergencyStopped === false, 'emergencyStopped must clear after resume');

    // 2. Simulate user-input yield -> verify click rejected -> wait for quiet recovery
    await client.request('simulateSafetyEvent', { event: 'user-input' }, { timeoutMs: 15000 });
    let yieldRejected = false;
    try {
      await client.request('click', { x: 10, y: 10 }, { timeoutMs: 15000 });
    } catch (err) {
      yieldRejected = err.code === 'USER_ACTIVE' || err.code === 'DESKTOP_LOCKED';
      console.log('[smoke] click during yield rejected as expected:', err.code, err.retryAfterMs);
    }
    assert(yieldRejected, 'click must be rejected with USER_ACTIVE (or DESKTOP_LOCKED)');

    await new Promise((r) => setTimeout(r, 1400));
    const afterQuiet = await client.request('status', {}, { timeoutMs: 15000 });
    assert(afterQuiet.userActive === false, 'userActive should auto-recover after quiet window');
    console.log('[smoke] ALL SMOKE CHECKS PASSED');
  } finally {
    await client.dispose();
  }
}

main().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
