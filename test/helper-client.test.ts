import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { HelperClient, type HelperProcessLike } from '../src/helper-client.js';
import { HelperTransportError, NativeMethodError } from '../src/protocol.js';

function createFakeProcess() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveDone!: (code: number | null) => void;
  const done = new Promise<number | null>((r) => { resolveDone = r; });
  const written: string[] = [];

  stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) written.push(line.trim());
    }
  });

  const proc: HelperProcessLike = {
    stdin,
    stdout,
    stderr,
    done,
    terminate: vi.fn(() => {
      resolveDone(0);
    }),
  };

  return { proc, stdin, stdout, written, exitWith: (code: number | null) => resolveDone(code) };
}

describe('HelperClient', () => {
  it('parses ready event, forwards events, and handles split JSONL chunks', async () => {
    const fake = createFakeProcess();
    const events: string[] = [];
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 1024 * 1024,
      onEvent: (e) => events.push(e.event),
    });

    const readyPromise = client.whenReady(2000);
    fake.stdout.write('{"type":"event","event":"rea');
    fake.stdout.write('dy","hooksInstalled":true}\r\n');
    const ready = await readyPromise;
    expect(ready.hooksInstalled).toBe(true);

    fake.stdout.write('{"type":"event","event":"user-input","timestampMs":123}\n');
    expect(events).toEqual(['ready', 'user-input']);
    await client.dispose();
  });

  it('serializes concurrent requests and resolves native results/errors', async () => {
    const fake = createFakeProcess();
    const client = new HelperClient({ process: fake.proc, maxResponseBytes: 1024 * 1024 });
    fake.stdout.write('{"type":"event","event":"ready","hooksInstalled":true}\n');
    await client.whenReady(2000);

    const p1 = client.request('status', {}, { timeoutMs: 2000 });
    const p2 = client.request('listWindows', {}, { timeoutMs: 2000 });

    await new Promise((r) => setTimeout(r, 15));
    expect(fake.written.length).toBe(1);
    const req1 = JSON.parse(fake.written[0]);
    fake.stdout.write(JSON.stringify({ id: req1.id, result: { ok: 1 } }) + '\n');
    expect(await p1).toEqual({ ok: 1 });

    await new Promise((r) => setTimeout(r, 15));
    expect(fake.written.length).toBe(2);
    const req2 = JSON.parse(fake.written[1]);
    fake.stdout.write(JSON.stringify({ id: req2.id, error: { code: 'DESKTOP_LOCKED', message: 'Locked' } }) + '\n');
    await expect(p2).rejects.toBeInstanceOf(NativeMethodError);

    await client.dispose();
  });

  it('sends cancel on timeout, rejects with HELPER_TIMEOUT, and drops late responses', async () => {
    const fake = createFakeProcess();
    const onTransportFailure = vi.fn();
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 1024 * 1024,
      onTransportFailure,
    });
    fake.stdout.write('{"type":"event","event":"ready","hooksInstalled":true}\n');
    await client.whenReady(2000);

    const p = client.request('status', {}, { timeoutMs: 40 });
    await expect(p).rejects.toMatchObject({ code: 'HELPER_TIMEOUT' });
    expect(onTransportFailure).toHaveBeenCalledTimes(1);
    expect(fake.written.some((w) => JSON.parse(w).type === 'cancel')).toBe(true);

    const req1 = JSON.parse(fake.written[0]);
    expect(() => fake.stdout.write(JSON.stringify({ id: req1.id, result: { late: true } }) + '\n')).not.toThrow();
  });

  it('sends cancel on AbortSignal without breaking transport', async () => {
    const fake = createFakeProcess();
    const onTransportFailure = vi.fn();
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 1024 * 1024,
      onTransportFailure,
    });
    fake.stdout.write('{"type":"event","event":"ready","hooksInstalled":true}\n');
    await client.whenReady(2000);

    const ac = new AbortController();
    const p = client.request('click', { x: 1, y: 1 }, { timeoutMs: 2000, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort(new DOMException('Stopped', 'AbortError'));
    await expect(p).rejects.toThrow(/Stopped/);
    expect(fake.written.some((w) => JSON.parse(w).type === 'cancel')).toBe(true);
    expect(onTransportFailure).not.toHaveBeenCalled();

    const req1 = JSON.parse(fake.written[0]);
    fake.stdout.write(JSON.stringify({ id: req1.id, result: { stale: true } }) + '\n');
    const p2 = client.request('status', {}, { timeoutMs: 2000 });
    await new Promise((r) => setTimeout(r, 10));
    const req2 = JSON.parse(fake.written[fake.written.length - 1]);
    fake.stdout.write(JSON.stringify({ id: req2.id, result: { fresh: true } }) + '\n');
    expect(await p2).toEqual({ fresh: true });
    await client.dispose();
  });

  it('fails transport when response exceeds maxResponseBytes', async () => {
    const fake = createFakeProcess();
    const onTransportFailure = vi.fn();
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 64,
      onTransportFailure,
    });

    const readyP = client.whenReady(2000);
    fake.stdout.write('x'.repeat(120) + '\n');
    await expect(readyP).rejects.toBeInstanceOf(HelperTransportError);
    expect(onTransportFailure).toHaveBeenCalledTimes(1);
    expect(onTransportFailure.mock.calls[0][0].code).toBe('HELPER_RESPONSE_TOO_LARGE');
  });

  it('fails transport on unexpected helper process exit', async () => {
    const fake = createFakeProcess();
    const onTransportFailure = vi.fn();
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 1024,
      onTransportFailure,
    });
    const readyP = client.whenReady(2000);
    fake.exitWith(1);
    await expect(readyP).rejects.toMatchObject({ code: 'HELPER_EXITED' });
    expect(onTransportFailure).toHaveBeenCalledTimes(1);
  });

  it('treats fatal event from helper as HELPER_FATAL transport failure', async () => {
    const fake = createFakeProcess();
    const onTransportFailure = vi.fn();
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 1024,
      onTransportFailure,
    });
    const readyP = client.whenReady(2000);
    fake.stdout.write('{"type":"event","event":"fatal","message":"ConstrainedLanguage blocked Add-Type"}\n');
    await expect(readyP).rejects.toMatchObject({ code: 'HELPER_FATAL' });
    expect(onTransportFailure).toHaveBeenCalledTimes(1);
  });

  it('treats malformed JSONL line as HELPER_PROTOCOL_ERROR transport failure', async () => {
    const fake = createFakeProcess();
    const onTransportFailure = vi.fn();
    const client = new HelperClient({
      process: fake.proc,
      maxResponseBytes: 1024,
      onTransportFailure,
    });
    const readyP = client.whenReady(2000);
    fake.stdout.write('{not valid json\n');
    await expect(readyP).rejects.toMatchObject({ code: 'HELPER_PROTOCOL_ERROR' });
    expect(onTransportFailure).toHaveBeenCalledTimes(1);
  });
});
