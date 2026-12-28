import type { Readable, Writable } from 'node:stream';
import {
  HelperTransportError,
  NativeMethodError,
  type CuaMethod,
  type VirtualScreenRect,
  type WireCancel,
  type WireEvent,
  type WireRequest,
  type WireResponse,
} from './protocol.js';

export interface HelperProcessLike {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  done: Promise<unknown>;
  terminate(): Promise<void> | void;
}

export interface HelperClientOptions {
  process: HelperProcessLike;
  maxResponseBytes: number;
  onEvent?: (event: WireEvent) => void;
  onTransportFailure?: (error: HelperTransportError) => void;
}

export interface ReadyInfo {
  hooksInstalled: boolean;
  virtualScreen?: VirtualScreenRect;
}

export interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

interface PendingRequest {
  id: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export class HelperClient {
  private readonly proc: HelperProcessLike;
  private readonly maxResponseBytes: number;
  private readonly onEvent?: (event: WireEvent) => void;
  private readonly onTransportFailure?: (error: HelperTransportError) => void;

  private lineBuffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private serialTail: Promise<void> = Promise.resolve();
  private activePending: PendingRequest | null = null;
  private closed = false;
  private transportFailed = false;

  private readyInfo: ReadyInfo | null = null;
  private readyResolve: ((info: ReadyInfo) => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private readonly readyPromise: Promise<ReadyInfo>;

  constructor(options: HelperClientOptions) {
    this.proc = options.process;
    this.maxResponseBytes = options.maxResponseBytes;
    this.onEvent = options.onEvent;
    this.onTransportFailure = options.onTransportFailure;

    this.readyPromise = new Promise<ReadyInfo>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Prevent unhandled rejection if caller checks later
    this.readyPromise.catch(() => {});

    this.attachStreams();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private attachStreams(): void {
    this.proc.stdout.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      this.onStdoutChunk(buf);
    });

    this.proc.stdout.on('error', (err) => {
      this.failTransport(
        new HelperTransportError({
          code: 'HELPER_STDOUT_ERROR',
          message: `Helper stdout error: ${err.message}`,
          cause: err,
        }),
      );
    });

    this.proc.stdin.on('error', (err) => {
      this.failTransport(
        new HelperTransportError({
          code: 'HELPER_STDIN_ERROR',
          message: `Helper stdin error: ${err.message}`,
          cause: err,
        }),
      );
    });

    this.proc.done.then(
      (exitInfo) => {
        if (this.closed) return;
        const codeStr = typeof exitInfo === 'object' && exitInfo !== null
          ? String(
              (exitInfo as { code?: unknown; signal?: unknown }).code ??
              (exitInfo as { signal?: unknown }).signal ??
              'unknown',
            )
          : String(exitInfo ?? 'unknown');
        this.failTransport(
          new HelperTransportError({
            code: 'HELPER_EXITED',
            message: `Native helper exited unexpectedly (code=${codeStr})`,
          }),
        );
      },
      (err) => {
        if (this.closed) return;
        this.failTransport(
          new HelperTransportError({
            code: 'HELPER_EXITED',
            message: `Native helper process error: ${err instanceof Error ? err.message : String(err)}`,
            cause: err,
          }),
        );
      },
    );
  }

  private onStdoutChunk(chunk: Buffer): void {
    if (this.closed) return;

    this.lineBuffer = this.lineBuffer.length === 0
      ? chunk
      : Buffer.concat([this.lineBuffer, chunk]);

    while (true) {
      const nlIdx = this.lineBuffer.indexOf(0x0a); // LF
      if (nlIdx === -1) {
        if (this.lineBuffer.length > this.maxResponseBytes) {
          this.failTransport(
            new HelperTransportError({
              code: 'HELPER_RESPONSE_TOO_LARGE',
              message: `Helper frame exceeded maxResponseBytes (${this.maxResponseBytes})`,
            }),
          );
        }
        return;
      }

      if (nlIdx > this.maxResponseBytes) {
        this.failTransport(
          new HelperTransportError({
            code: 'HELPER_RESPONSE_TOO_LARGE',
            message: `Helper frame exceeded maxResponseBytes (${this.maxResponseBytes})`,
          }),
        );
        return;
      }

      const lineBytes = this.lineBuffer.subarray(0, nlIdx);
      this.lineBuffer = this.lineBuffer.subarray(nlIdx + 1);
      const line = lineBytes.toString('utf8').replace(/\r$/, '').trim();
      if (line.length === 0) continue;

      this.handleLine(line);
      if (this.closed) return;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.failTransport(
        new HelperTransportError({
          code: 'HELPER_PROTOCOL_ERROR',
          message: `Malformed JSONL frame from helper: ${line.slice(0, 120)}`,
          cause: err,
        }),
      );
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      this.failTransport(
        new HelperTransportError({
          code: 'HELPER_PROTOCOL_ERROR',
          message: 'Helper emitted non-object JSONL frame',
        }),
      );
      return;
    }

    const msg = parsed as Record<string, unknown>;

    if (msg.type === 'event' && typeof msg.event === 'string') {
      const evt = msg as unknown as WireEvent;
      this.onEvent?.(evt);

      if (evt.event === 'ready') {
        const info: ReadyInfo = {
          hooksInstalled: evt.hooksInstalled === true,
          virtualScreen: evt.virtualScreen,
        };
        this.readyInfo = info;
        this.readyResolve?.(info);
        this.readyResolve = null;
        this.readyReject = null;
      } else if (evt.event === 'fatal') {
        this.failTransport(
          new HelperTransportError({
            code: 'HELPER_FATAL',
            message: evt.message ?? 'Helper emitted fatal event',
          }),
        );
      }
      return;
    }

    if (typeof msg.id === 'string') {
      const resp = msg as unknown as WireResponse;
      const pending = this.activePending;
      // Drop late responses whose id does not match the current pending request
      if (!pending || pending.id !== resp.id) {
        return;
      }

      this.activePending = null;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();

      if (resp.error) {
        pending.reject(
          new NativeMethodError(
            resp.error.code || 'NATIVE_ERROR',
            resp.error.message || 'Native method failed',
            resp.error.retryAfterMs,
          ),
        );
      } else {
        pending.resolve(resp.result ?? {});
      }
      return;
    }

    this.failTransport(
      new HelperTransportError({
        code: 'HELPER_PROTOCOL_ERROR',
        message: 'Unrecognized JSONL frame shape from helper',
      }),
    );
  }

  async whenReady(timeoutMs: number, signal?: AbortSignal): Promise<ReadyInfo> {
    if (this.readyInfo) return this.readyInfo;
    if (this.closed) {
      throw new HelperTransportError({
        code: 'HELPER_CLOSED',
        message: 'Helper client is already closed',
      });
    }

    return new Promise<ReadyInfo>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        const err = new HelperTransportError({
          code: 'HELPER_CONNECT_TIMEOUT',
          message: `Timed out waiting for native helper ready event after ${timeoutMs}ms`,
        });
        this.failTransport(err);
        reject(err);
      }, timeoutMs);

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.readyPromise.then(
        (info) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(info);
        },
        (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  request(
    method: CuaMethod,
    params: Record<string, unknown>,
    options: RequestOptions,
  ): Promise<Record<string, unknown>> {
    const run = async (): Promise<Record<string, unknown>> => {
      if (this.closed) {
        throw new HelperTransportError({
          code: 'HELPER_CLOSED',
          message: 'Helper client is closed',
        });
      }
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      const id = `req-${this.nextId++}`;
      const frame: WireRequest = { id, method, params };

      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const settleReject = (err: Error) => {
          if (this.activePending?.id === id) {
            this.activePending = null;
          }
          clearTimeout(timer);
          cleanupAbort?.();
          reject(err);
        };

        const sendCancel = () => {
          const cancelFrame: WireCancel = { type: 'cancel', id };
          this.writeFrame(cancelFrame);
        };

        const timer = setTimeout(() => {
          sendCancel();
          const err = new HelperTransportError({
            code: 'HELPER_TIMEOUT',
            message: `Helper request ${method} (${id}) timed out after ${options.timeoutMs}ms`,
          });
          settleReject(err);
          this.failTransport(err);
        }, options.timeoutMs);

        let cleanupAbort: (() => void) | undefined;
        if (options.signal) {
          const onAbort = () => {
            sendCancel();
            settleReject(
              options.signal?.reason instanceof Error
                ? options.signal.reason
                : new DOMException('Aborted', 'AbortError'),
            );
          };
          options.signal.addEventListener('abort', onAbort, { once: true });
          cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort);
        }

        this.activePending = {
          id,
          resolve,
          reject,
          timer,
          cleanupAbort,
        };

        try {
          this.writeFrame(frame);
        } catch (err) {
          const transportErr = new HelperTransportError({
            code: 'HELPER_WRITE_ERROR',
            message: `Failed writing request to helper stdin: ${err instanceof Error ? err.message : String(err)}`,
            cause: err,
          });
          settleReject(transportErr);
          this.failTransport(transportErr);
        }
      });
    };

    const resultPromise = this.serialTail.then(run, run);
    this.serialTail = resultPromise.then(() => {}, () => {});
    return resultPromise;
  }

  private writeFrame(payload: WireRequest | WireCancel): void {
    if (this.closed) return;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  private failTransport(err: HelperTransportError): void {
    if (this.transportFailed) return;
    this.transportFailed = true;
    this.closed = true;

    if (this.readyReject) {
      const reject = this.readyReject;
      this.readyReject = null;
      this.readyResolve = null;
      reject(err);
    }

    if (this.activePending) {
      const pending = this.activePending;
      this.activePending = null;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.reject(err);
    }

    try {
      void this.proc.terminate();
    } catch {
      // ignore terminate error during teardown
    }

    this.onTransportFailure?.(err);
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const closeErr = new HelperTransportError({
      code: 'HELPER_CLOSED',
      message: 'Helper client disposed',
    });

    if (this.readyReject) {
      const reject = this.readyReject;
      this.readyReject = null;
      this.readyResolve = null;
      reject(closeErr);
    }

    if (this.activePending) {
      const pending = this.activePending;
      this.activePending = null;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.reject(closeErr);
    }

    try {
      await this.proc.terminate();
    } catch {
      // ignore teardown errors
    }
  }
}
