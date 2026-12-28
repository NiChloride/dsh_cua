import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { processScreenshotResult, renderToolOutput } from '../src/screenshot.js';

function makeFakePng(width: number, height: number): string {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

describe('screenshot admission & degradation', () => {
  it('calls 2-arg admitEncodedImages with base64 string (not Buffer) and renders dual blocks via 2-arg render(args, value)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cua-shot-'));
    const b64 = makeFakePng(1920, 1080);
    const ref = { id: 'att-1' };
    const readImageRequest = vi.fn(async () => ({ ok: true }));
    const resolveModelInfo = vi.fn(() => ({ inputModalities: ['text', 'image'] }));
    const imageRequestTarget = vi.fn(() => ({ target: 'vision' }));

    const admitCalls: unknown[][] = [];
    const admitEncodedImagesFn = vi.fn(async function (...args: unknown[]) {
      admitCalls.push(args);
      return [ref];
    });

    const attachmentsSvc = { readImageRequest };
    const res = await processScreenshotResult({
      payload: { base64: b64, width: 1920, height: 1080 },
      attachments: attachmentsSvc,
      llm: { resolveModelInfo, imageRequestTarget },
      agent: { options: { provider: 'deepseek', model: 'vision-test' } },
      saveScreenshots: true,
      screenshotDir: tmp,
      admitEncodedImagesFn: admitEncodedImagesFn as any,
    });

    // Strict §11 #2 regression: 2 args only, base64 string data, no Buffer, no 3rd signal arg
    expect(admitCalls).toHaveLength(1);
    expect(admitCalls[0]).toHaveLength(2);
    expect(admitCalls[0][0]).toBe(attachmentsSvc);
    const imagesArg = admitCalls[0][1] as Array<{ data: unknown; mediaType: string }>;
    expect(imagesArg).toHaveLength(1);
    expect(typeof imagesArg[0].data).toBe('string');
    expect(Buffer.isBuffer(imagesArg[0].data)).toBe(false);
    expect(imagesArg[0].data).toBe(b64);
    expect(imagesArg[0].mediaType).toBe('image/png');

    expect(res.meta.imageAdmitted).toBe(true);
    expect(res.meta.filePath).toBeTruthy();
    expect(res.attachment).toEqual(ref);
    expect(readImageRequest).toHaveBeenCalledTimes(1);

    // Strict §11 #4 regression: render(args, value) uses 2nd param, ignores 1st param
    const blocks = renderToolOutput(
      { method: 'screenshot', params: {} },
      { method: 'screenshot', dispatched: true, ...res.meta, attachment: res.attachment },
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe('text');
    expect(blocks[0].type === 'text' && JSON.parse(blocks[0].text)).not.toHaveProperty('attachment');
    expect(blocks[1]).toEqual({ type: 'image', attachment: ref });
  });

  it('degrades explicitly when model lacks image modality', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cua-shot-'));
    const res = await processScreenshotResult({
      payload: { base64: makeFakePng(800, 600), width: 800, height: 600 },
      attachments: { readImageRequest: async () => ({}) },
      llm: {
        resolveModelInfo: () => ({ inputModalities: ['text'] }),
        imageRequestTarget: () => ({}),
      },
      agent: { options: { provider: 'deepseek', model: 'text-only' } },
      saveScreenshots: true,
      screenshotDir: tmp,
    });

    expect(res.meta.imageAdmitted).toBe(false);
    expect(res.meta.imageError).toMatch(/image input modality/i);
    expect(res.meta.filePath).toBeTruthy();
  });

  it('degrades explicitly when attachments/llm services are missing', async () => {
    const res = await processScreenshotResult({
      payload: { base64: makeFakePng(800, 600), width: 800, height: 600 },
      saveScreenshots: false,
    });
    expect(res.meta.imageAdmitted).toBe(false);
    expect(res.meta.imageError).toMatch(/unavailable/i);
  });

  it('degrades explicitly when admission throws', async () => {
    const res = await processScreenshotResult({
      payload: { base64: makeFakePng(640, 480), width: 640, height: 480 },
      attachments: { readImageRequest: async () => ({}) },
      llm: {
        resolveModelInfo: () => ({ inputModalities: ['image'] }),
        imageRequestTarget: () => ({}),
      },
      agent: { options: { provider: 'p', model: 'm' } },
      saveScreenshots: false,
      admitEncodedImagesFn: async () => { throw new Error('disk full'); },
    });
    expect(res.meta.imageAdmitted).toBe(false);
    expect(res.meta.imageError).toContain('disk full');
  });

  it('degrades explicitly on PNG dimension mismatch', async () => {
    const res = await processScreenshotResult({
      payload: { base64: makeFakePng(100, 100), width: 200, height: 100 },
      attachments: { readImageRequest: async () => ({}) },
      llm: {
        resolveModelInfo: () => ({ inputModalities: ['image'] }),
        imageRequestTarget: () => ({}),
      },
      agent: { options: { provider: 'p', model: 'm' } },
      saveScreenshots: false,
    });
    expect(res.meta.imageAdmitted).toBe(false);
    expect(res.meta.imageError).toMatch(/dimension mismatch/i);
  });

  it('propagates AbortSignal immediately', async () => {
    const ac = new AbortController();
    ac.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(
      processScreenshotResult({
        payload: { base64: makeFakePng(100, 100), width: 100, height: 100 },
        saveScreenshots: false,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/Cancelled/);
  });
});
