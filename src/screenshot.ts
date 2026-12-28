import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface AttachmentServiceLike {
  readImageRequest(ref: any, target: any, signal?: AbortSignal): Promise<any>;
}

export interface LlmServiceLike {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): { inputModalities?: string[] } | Promise<{ inputModalities?: string[] } | undefined> | undefined;
  imageRequestTarget(provider: string, model: string, ref: any): any;
}

export interface AgentContextLike {
  options?: { provider?: string; model?: string };
  session?: {
    requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined;
  };
}

export interface RawScreenshotPayload {
  base64: string;
  width: number;
  height: number;
  x?: number;
  y?: number;
  monitor?: number;
}

export type AdmitEncodedImagesFn = (
  attachments: any,
  images: Array<{ data: string; mediaType: 'image/png' }>,
) => Promise<readonly any[]>;

export interface ScreenshotProcessOptions {
  payload: RawScreenshotPayload;
  attachments?: AttachmentServiceLike;
  llm?: LlmServiceLike;
  agent?: AgentContextLike;
  signal?: AbortSignal;
  saveScreenshots: boolean;
  screenshotDir?: string;
  maxSavedScreenshots?: number;
  admitEncodedImagesFn?: AdmitEncodedImagesFn;
}

export interface ScreenshotProcessResult {
  meta: {
    width: number;
    height: number;
    x: number;
    y: number;
    monitor?: number;
    filePath?: string;
    imageAdmitted: boolean;
    imageError?: string;
  };
  attachment?: any;
}

export type ToolRenderBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: any };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

export async function persistScreenshotPng(
  pngBuffer: Buffer,
  dir: string,
  maxKeep = 50,
): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(dir, `screenshot-${stamp}-${Math.random().toString(36).slice(2, 8)}.png`);
  await fs.writeFile(filePath, pngBuffer);

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const pngs = entries
      .filter((e) => e.isFile() && e.name.endsWith('.png'))
      .map((e) => e.name)
      .sort();
    if (pngs.length > maxKeep) {
      const toDelete = pngs.slice(0, pngs.length - maxKeep);
      await Promise.all(
        toDelete.map((name) => fs.rm(path.join(dir, name), { force: true })),
      );
    }
  } catch {
    // Cleanup failure should not fail the screenshot call
  }

  return filePath;
}

export async function processScreenshotResult(
  options: ScreenshotProcessOptions,
): Promise<ScreenshotProcessResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
  }

  const { payload } = options;
  const base64String = String(payload.base64 ?? '');
  const pngBuffer = Buffer.from(base64String, 'base64');
  const dims = readPngDimensions(pngBuffer);

  let filePath: string | undefined;
  if (options.saveScreenshots) {
    const dir = options.screenshotDir ?? path.join(os.tmpdir(), 'dsh-windows-cua');
    filePath = await persistScreenshotPng(pngBuffer, dir, options.maxSavedScreenshots ?? 50);
  }

  const baseMeta = {
    width: payload.width,
    height: payload.height,
    x: payload.x ?? 0,
    y: payload.y ?? 0,
    ...(payload.monitor !== undefined ? { monitor: payload.monitor } : {}),
    ...(filePath ? { filePath } : {}),
  };

  if (!dims) {
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: 'Decoded payload is not a valid PNG image.',
      },
    };
  }

  if (dims.width !== payload.width || dims.height !== payload.height) {
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: `PNG dimension mismatch: metadata=${payload.width}x${payload.height}, png=${dims.width}x${dims.height}.`,
      },
    };
  }

  if (!options.attachments || !options.llm) {
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: 'Host attachments or llm service unavailable; degraded to disk PNG + metadata.',
      },
    };
  }

  const reqConfig = options.agent?.session?.requestHeader?.()?.config ?? options.agent?.options;
  const provider = reqConfig?.provider;
  const model = reqConfig?.model;

  if (!provider || !model) {
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: 'Active model provider/model metadata unavailable; degraded to text + disk PNG.',
      },
    };
  }

  let modelInfo: { inputModalities?: string[] } | undefined;
  try {
    modelInfo = await options.llm.resolveModelInfo(provider, model, options.signal);
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: `Failed resolving model info: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const modalities = modelInfo?.inputModalities ?? [];
  if (!modalities.includes('image')) {
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: `Model ${provider}/${model} does not declare image input modality; degraded to text + disk PNG.`,
      },
    };
  }

  if (!options.admitEncodedImagesFn) {
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: 'admitEncodedImages function unavailable; degraded to disk PNG.',
      },
    };
  }

  try {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    // Exact §5.5 contract: 2 arguments only, data is base64 string (NO Buffer, NO 3rd signal arg)
    const refs = await options.admitEncodedImagesFn(
      options.attachments,
      [{ data: base64String, mediaType: 'image/png' }],
    );
    const ref = refs?.[0];
    if (!ref) {
      return {
        meta: {
          ...baseMeta,
          imageAdmitted: false,
          imageError: 'Image admission returned no attachment reference.',
        },
      };
    }

    const target = options.llm.imageRequestTarget(provider, model, ref);
    await options.attachments.readImageRequest(ref, target, options.signal);

    return {
      meta: {
        ...baseMeta,
        imageAdmitted: true,
      },
      attachment: ref,
    };
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    return {
      meta: {
        ...baseMeta,
        imageAdmitted: false,
        imageError: `Image admission failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

/**
 * Exact §5.5 contract: two-parameter render(args, value); second parameter is the tool result.
 */
export function renderToolOutput(_args: unknown, value: any): ToolRenderBlock[] {
  if (value?.method === 'screenshot' && value?.attachment) {
    const { attachment, ...meta } = value;
    return [
      { type: 'text', text: JSON.stringify(meta) },
      { type: 'image', attachment },
    ];
  }
  return [{ type: 'text', text: JSON.stringify(value) }];
}
