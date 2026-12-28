import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createWindowsCuaRuntime, type CuaPluginConfig } from '../src/tool.js';
import type { HelperProcessLike } from '../src/helper-client.js';

const DEFAULT_CONFIG: CuaPluginConfig = {
  yieldQuietMs: 2500,
  doubleEscWindowMs: 800,
  textEventIntervalMs: 2,
  connectTimeoutMs: 2000,
  opTimeoutMs: 500,
  screenshotTimeoutMs: 1000,
  maxResponseBytes: 1024 * 1024,
  saveScreenshots: false,
  helperPath: '',
};

function makeScriptedHelper(
  handler: (req: { id: string; method: string; params: Record<string, unknown> }, emit: (obj: unknown) => void) => void,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveDone!: (code: number | null) => void;
  const done = new Promise<number | null>((r) => { resolveDone = r; });

  const emit = (obj: unknown) => {
    stdout.write(JSON.stringify(obj) + '\n');
  };

  let buf = '';
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && msg.method) {
        handler(msg, emit);
      }
    }
  });

  queueMicrotask(() => {
    emit({ type: 'event', event: 'ready', hooksInstalled: true, virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 } });
  });

  const proc: HelperProcessLike = {
    stdin,
    stdout,
    stderr,
    done,
    terminate: () => resolveDone(0),
  };

  return { proc, emit, crash: () => resolveDone(1) };
}

function makeFakePngBase64(w: number, h: number): string {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  return buf.toString('base64');
}

describe('windows_cua tool end-to-end', () => {
  it('returns gate rejection as normal result and feeds native gate codes back to host state', async () => {
    const helper = makeScriptedHelper((req, emit) => {
      if (req.method === 'click') {
        emit({ id: req.id, error: { code: 'USER_ACTIVE', message: 'Yielding', retryAfterMs: 1800 } });
      }
    });

    const onTransportFailure = vi.fn();
    const runtime = createWindowsCuaRuntime({
      config: DEFAULT_CONFIG,
      spawnHelper: () => helper.proc,
      onTransportFailure,
    });

    const res = await runtime.tool.execute({ method: 'click', params: { x: 10, y: 20 } });
    expect(res).toMatchObject({ dispatched: false, code: 'USER_ACTIVE', retryAfterMs: 1800 });
    expect(runtime.safety.getStatus().userActive).toBe(true);
    expect(onTransportFailure).not.toHaveBeenCalled();

    await runtime.dispose();
  });

  it('triggers onTransportFailure & auto-respawns on HELPER_* error, but NOT on ordinary native error', async () => {
    let spawnCount = 0;
    const onTransportFailure = vi.fn();

    const runtime = createWindowsCuaRuntime({
      config: { ...DEFAULT_CONFIG, opTimeoutMs: 60 },
      spawnHelper: () => {
        spawnCount++;
        const currentSpawn = spawnCount;
        return makeScriptedHelper((req, emit) => {
          if (currentSpawn === 1 && req.method === 'open') {
            emit({ id: req.id, error: { code: 'OPEN_FAILED', message: 'Not found' } });
            return;
          }
          if (currentSpawn === 1 && req.method === 'status') {
            return; // hang -> HELPER_TIMEOUT
          }
          if (currentSpawn === 2 && req.method === 'status') {
            emit({ id: req.id, result: { emergencyStopped: false, hooksInstalled: true, sessionLocked: false } });
          }
        }).proc;
      },
      onTransportFailure,
    });

    await expect(
      runtime.tool.execute({ method: 'open', params: { target: 'missing.exe' } }),
    ).rejects.toMatchObject({ code: 'OPEN_FAILED' });
    expect(onTransportFailure).not.toHaveBeenCalled();
    expect(spawnCount).toBe(1);

    await expect(
      runtime.tool.execute({ method: 'status', params: {} }),
    ).rejects.toMatchObject({ code: 'HELPER_TIMEOUT' });
    expect(onTransportFailure).toHaveBeenCalledTimes(1);

    const recovered = await runtime.tool.execute({ method: 'status', params: {} });
    expect(spawnCount).toBe(2);
    expect(recovered.dispatched).toBe(true);

    await runtime.dispose();
  });

  it('uses exact §5.5 userQuestions approval card shape and handles Approve / Reject / DELEGATED_CALLER', async () => {
    const helper = makeScriptedHelper((req, emit) => {
      emit({ id: req.id, result: { typedLength: 10 } });
    });

    const askMock = vi.fn(async (req) => {
      expect(req.questions).toHaveLength(1);
      const q = req.questions[0];
      expect(q.id).toBe('confirm');
      expect(typeof q.header).toBe('string');
      expect(typeof q.question).toBe('string');
      expect(q.detail.length).toBeGreaterThan(0);
      expect(q.intent).toEqual({ kind: 'approval', approve: 'Approve', reject: 'Reject' });
      expect(q.options).toEqual([{ label: 'Approve' }, { label: 'Reject' }]);
      expect('wait' in q).toBe(false);
      expect('multiSelect' in q).toBe(false);
      return { answers: [{ id: 'confirm', selected: ['Approve'] }] };
    });

    const runtime = createWindowsCuaRuntime({
      config: DEFAULT_CONFIG,
      spawnHelper: () => helper.proc,
      getUserQuestions: () => ({ ask: askMock }),
    });

    const approved = await runtime.tool.execute({ method: 'typeText', params: { text: 'rm -rf demo', sensitive: true } });
    expect(approved.dispatched).toBe(true);
    expect(askMock).toHaveBeenCalledTimes(1);

    askMock.mockResolvedValueOnce({ answers: [{ id: 'confirm', selected: ['Reject'] }] });
    const rejected = await runtime.tool.execute({ method: 'typeText', params: { text: 'rm -rf demo', sensitive: true } });
    expect(rejected).toMatchObject({ dispatched: false, code: 'USER_REJECTED' });

    askMock.mockRejectedValueOnce(Object.assign(new Error('Delegated caller cannot ask'), { code: 'DELEGATED_CALLER' }));
    const blocked = await runtime.tool.execute({ method: 'typeText', params: { text: 'rm -rf demo', sensitive: true } });
    expect(blocked).toMatchObject({ dispatched: false, code: 'CONFIRMATION_UNAVAILABLE' });

    await runtime.dispose();
  });

  it('renders screenshot result via 2-arg output.render(args, value) with text + image blocks', async () => {
    const helper = makeScriptedHelper((req, emit) => {
      if (req.method === 'screenshot') {
        emit({ id: req.id, result: { base64: makeFakePngBase64(320, 200), width: 320, height: 200, x: 0, y: 0 } });
      }
    });

    const ref = { id: 'img-ref-42' };
    const runtime = createWindowsCuaRuntime({
      config: DEFAULT_CONFIG,
      spawnHelper: () => helper.proc,
      getAttachments: () => ({ readImageRequest: async () => ({}) }),
      getLlm: () => ({
        resolveModelInfo: () => ({ inputModalities: ['text', 'image'] }),
        imageRequestTarget: () => ({}),
      }),
      admitEncodedImagesFn: async () => [ref],
    });

    const callArgs = { method: 'screenshot', params: {} };
    const out = await runtime.tool.execute(
      callArgs,
      { agent: { options: { provider: 'deepseek', model: 'vl' } } },
    );
    expect(runtime.tool.output.render.length).toBe(2);
    const rendered = runtime.tool.output.render(callArgs, out);
    expect(rendered).toHaveLength(2);
    expect(rendered[0].type).toBe('text');
    expect(rendered[1]).toEqual({ type: 'image', attachment: ref });

    const statusRendered = runtime.tool.output.render({ method: 'status', params: {} }, { method: 'status', dispatched: true });
    expect(statusRendered).toHaveLength(1);
    expect(statusRendered[0].type).toBe('text');

    await runtime.dispose();
  });

  it('regression: tool parameters schema is explicit object without root anyOf', () => {
    const runtime = createWindowsCuaRuntime({
      config: DEFAULT_CONFIG,
      spawnHelper: () => makeScriptedHelper(() => {}).proc,
    });
    expect(runtime.tool.parameters.type).toBe('object');
    expect('anyOf' in runtime.tool.parameters).toBe(false);
    expect(runtime.tool.parameters.required).toEqual(['method', 'params']);
  });

  it('requires confirmation on resume and only clears emergency stop latch after native ack', async () => {
    let allowNativeResume = false;
    const helper = makeScriptedHelper((req, emit) => {
      if (req.method === 'simulateSafetyEvent') {
        emit({ type: 'event', event: 'emergency-stop', message: 'simulated' });
        emit({ id: req.id, result: { emergencyStopped: true } });
        return;
      }
      if (req.method === 'resume') {
        if (!allowNativeResume) {
          emit({ id: req.id, error: { code: 'NATIVE_EXCEPTION', message: 'busy' } });
          return;
        }
        emit({ type: 'event', event: 'resumed' });
        emit({ id: req.id, result: { emergencyStopped: false } });
      }
    });

    const confirmer = vi.fn(async () => ({ status: 'approved' as const }));
    const runtime = createWindowsCuaRuntime({
      config: DEFAULT_CONFIG,
      spawnHelper: () => helper.proc,
      confirmerOverride: confirmer,
    });

    await runtime.tool.execute({ method: 'simulateSafetyEvent', params: { event: 'double-esc' } });
    expect(runtime.safety.getStatus().emergencyStopped).toBe(true);

    await expect(runtime.tool.execute({ method: 'resume', params: {} })).rejects.toThrow(/busy/);
    expect(runtime.safety.getStatus().emergencyStopped).toBe(true);

    allowNativeResume = true;
    const ok = await runtime.tool.execute({ method: 'resume', params: {} });
    expect(ok.dispatched).toBe(true);
    expect(runtime.safety.getStatus().emergencyStopped).toBe(false);
    expect(confirmer).toHaveBeenCalledTimes(2);

    await runtime.dispose();
  });
});
