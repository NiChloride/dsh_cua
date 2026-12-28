import { HelperClient, type HelperProcessLike } from './helper-client.js';
import {
  INPUT_METHODS,
  NATIVE_GATE_CODES,
  NativeMethodError,
  WINDOWS_CUA_TOOL_PARAMETERS,
  isTransportError,
  parseToolArguments,
  type CuaMethod,
  type GateRejectionCode,
  type GateRejectionResult,
  type WindowsCuaToolParametersSchema,
} from './protocol.js';
import {
  SafetyController,
  type ConfirmationOutcome,
  type ConfirmationRequest,
  type ConfirmerFn,
} from './safety.js';
import {
  processScreenshotResult,
  renderToolOutput,
  type AdmitEncodedImagesFn,
  type AgentContextLike,
  type AttachmentServiceLike,
  type LlmServiceLike,
  type RawScreenshotPayload,
  type ToolRenderBlock,
} from './screenshot.js';

export interface UserQuestionsServiceLike {
  ask(request: {
    questions: Array<{
      id: string;
      header: string;
      question: string;
      detail: string;
      options: Array<{ label: string }>;
      intent: { kind: 'approval'; approve: string; reject: string };
    }>;
    agent?: any;
    signal?: AbortSignal;
  }): Promise<{
    answers: Array<{ id: string; selected: string[] }>;
  }>;
}

export interface CuaPluginConfig {
  yieldQuietMs: number;
  doubleEscWindowMs: number;
  textEventIntervalMs: number;
  connectTimeoutMs: number;
  opTimeoutMs: number;
  screenshotTimeoutMs: number;
  maxResponseBytes: number;
  saveScreenshots: boolean;
  helperPath: string;
}

export interface ToolExecContext {
  agent?: AgentContextLike;
  signal?: AbortSignal;
  callId?: string;
}

export interface CreateCuaToolOptions {
  config: CuaPluginConfig;
  spawnHelper: () => HelperProcessLike;
  getAttachments?: () => AttachmentServiceLike | undefined;
  getLlm?: () => LlmServiceLike | undefined;
  getUserQuestions?: () => UserQuestionsServiceLike | undefined;
  admitEncodedImagesFn?: AdmitEncodedImagesFn;
  screenshotDir?: string;
  now?: () => number;
  confirmerOverride?: ConfirmerFn;
  onTransportFailure?: (err: Error) => void;
}

export interface WindowsCuaRuntime {
  tool: {
    name: string;
    description: string;
    parameters: WindowsCuaToolParametersSchema;
    output: {
      schema: Record<string, unknown>;
      render: (args: unknown, value: any) => ToolRenderBlock[];
    };
    execute: (args: unknown, exec?: ToolExecContext) => Promise<Record<string, unknown>>;
  };
  safety: SafetyController;
  dispose: () => Promise<void>;
}

/**
 * Exact §5.5 userQuestions.ask approval contract:
 * single question id='confirm', header, question, detail,
 * options=[{label:'Approve'},{label:'Reject'}],
 * intent={kind:'approval', approve:'Approve', reject:'Reject'},
 * NO wait, NO multiSelect, fail-closed on NO_PROVIDER / DELEGATED_CALLER.
 */
export function createUserQuestionsConfirmer(
  getUserQuestions: () => UserQuestionsServiceLike | undefined,
  getAgent: () => unknown,
): ConfirmerFn {
  return async (req: ConfirmationRequest): Promise<ConfirmationOutcome> => {
    const uq = getUserQuestions();
    if (!uq) {
      return {
        status: 'unavailable',
        code: 'NO_PROVIDER',
        message: 'userQuestions service is not registered; sensitive action denied (fail-closed).',
      };
    }

    try {
      const ans = await uq.ask({
        questions: [
          {
            id: 'confirm',
            header: req.header,
            question: req.question,
            detail: req.detail,
            options: [{ label: req.approveLabel }, { label: req.rejectLabel }],
            intent: {
              kind: 'approval',
              approve: req.approveLabel,
              reject: req.rejectLabel,
            },
          },
        ],
        agent: getAgent(),
        signal: req.signal,
      });

      const approved =
        ans.answers.find((a) => a.id === 'confirm')?.selected.includes(req.approveLabel) === true;

      if (approved) {
        return { status: 'approved' };
      }
      return {
        status: 'rejected',
        message: `User rejected ${req.method} approval request.`,
      };
    } catch (err) {
      if (req.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      const code = typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : undefined;
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'unavailable',
        code,
        message: `userQuestions approval unavailable (${code ?? 'ERROR'}): ${message}`,
      };
    }
  };
}

export function createWindowsCuaRuntime(options: CreateCuaToolOptions): WindowsCuaRuntime {
  let activeAgent: unknown = undefined;
  let client: HelperClient | null = null;
  let connectingPromise: Promise<HelperClient> | null = null;

  const confirmer: ConfirmerFn =
    options.confirmerOverride ??
    createUserQuestionsConfirmer(
      () => options.getUserQuestions?.(),
      () => activeAgent,
    );

  const safety = new SafetyController({
    yieldQuietMs: options.config.yieldQuietMs,
    now: options.now,
    confirmer,
  });

  const handleTransportFailure = (err: Error) => {
    client = null;
    connectingPromise = null;
    options.onTransportFailure?.(err);
  };

  async function ensureClient(signal?: AbortSignal): Promise<HelperClient> {
    if (client && !client.isClosed) {
      return client;
    }
    if (connectingPromise) {
      return connectingPromise;
    }

    let startPromise!: Promise<HelperClient>;
    startPromise = (async () => {
      const proc = options.spawnHelper();
      const nextClient = new HelperClient({
        process: proc,
        maxResponseBytes: options.config.maxResponseBytes,
        onEvent: (evt) => safety.applyNativeEvent(evt),
        onTransportFailure: (err) => {
          if (client === nextClient) {
            client = null;
          }
          handleTransportFailure(err);
        },
      });

      try {
        const ready = await nextClient.whenReady(options.config.connectTimeoutMs, signal);
        safety.markHooksInstalled(ready.hooksInstalled);
        client = nextClient;
        return nextClient;
      } catch (err) {
        await nextClient.dispose();
        if (isTransportError(err)) {
          handleTransportFailure(err);
        }
        throw err;
      } finally {
        if (connectingPromise === startPromise) {
          connectingPromise = null;
        }
      }
    })();

    connectingPromise = startPromise;
    return startPromise;
  }

  function timeoutFor(method: CuaMethod): number {
    return method === 'screenshot'
      ? options.config.screenshotTimeoutMs
      : options.config.opTimeoutMs;
  }

  async function execute(
    rawArgs: unknown,
    exec: ToolExecContext = {},
  ): Promise<Record<string, unknown>> {
    const parsed = parseToolArguments(rawArgs);
    const { method, params } = parsed;

    activeAgent = exec.agent;
    const helper = await ensureClient(exec.signal);

    const gate = await safety.checkBeforeDispatch(
      method,
      params as Record<string, unknown>,
      exec.signal,
    );

    if (!gate.allowed) {
      return gate.rejection as unknown as Record<string, unknown>;
    }

    try {
      const nativeResult = await helper.request(
        method,
        params as Record<string, unknown>,
        {
          timeoutMs: timeoutFor(method),
          signal: INPUT_METHODS.has(method) ? gate.inputSignal : exec.signal,
        },
      );

      if (method === 'resume') {
        safety.clearEmergencyStopAfterNativeAck();
      }

      if (method === 'status') {
        if (typeof nativeResult.hooksInstalled === 'boolean') {
          safety.markHooksInstalled(nativeResult.hooksInstalled);
        }
        if (typeof nativeResult.sessionLocked === 'boolean') {
          safety.markDesktopLocked(nativeResult.sessionLocked);
        }
        return {
          method,
          dispatched: true,
          ...nativeResult,
          hostSafety: safety.getStatus(),
        };
      }

      if (method === 'screenshot') {
        const processed = await processScreenshotResult({
          payload: nativeResult as unknown as RawScreenshotPayload,
          attachments: options.getAttachments?.(),
          llm: options.getLlm?.(),
          agent: exec.agent,
          signal: exec.signal,
          saveScreenshots: options.config.saveScreenshots,
          screenshotDir: options.screenshotDir,
          admitEncodedImagesFn: options.admitEncodedImagesFn,
        });

        return {
          method: 'screenshot',
          dispatched: true,
          ...processed.meta,
          ...(processed.attachment !== undefined
            ? { attachment: processed.attachment }
            : {}),
        };
      }

      return {
        method,
        dispatched: true,
        ...nativeResult,
      };
    } catch (err) {
      if (err instanceof NativeMethodError && NATIVE_GATE_CODES.has(err.code)) {
        safety.applyNativeRejection(err.code, err.retryAfterMs);
        const rejection: GateRejectionResult = {
          method,
          dispatched: false,
          code: err.code as GateRejectionCode,
          message: err.message,
          ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        };
        return rejection as unknown as Record<string, unknown>;
      }

      if (isTransportError(err)) {
        if (client === helper) {
          client = null;
        }
        throw err;
      }

      throw err;
    }
  }

  return {
    tool: {
      name: 'windows_cua',
      description:
        'Control and inspect the full Windows desktop (screenshot, click, mouseMove, typeText, pressKey, scroll, drag, listWindows, focusWindow, open, status, resume, simulateSafetyEvent) with dual-layer safety gates (sensitive confirmation, double-Esc emergency stop, and user-input yield).',
      parameters: WINDOWS_CUA_TOOL_PARAMETERS,
      output: {
        schema: {},
        render: renderToolOutput,
      },
      execute,
    },
    safety,
    dispose: async () => {
      const current = client;
      client = null;
      connectingPromise = null;
      if (current) {
        await current.dispose();
      }
    },
  };
}
