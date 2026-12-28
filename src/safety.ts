import { classifySensitivity } from './classifier.js';
import {
  INPUT_METHODS,
  type CuaMethod,
  type GateRejectionCode,
  type GateRejectionResult,
  type WireEvent,
} from './protocol.js';

export interface ConfirmationRequest {
  header: string;
  question: string;
  detail: string;
  approveLabel: string;
  rejectLabel: string;
  method: CuaMethod;
  reasons: string[];
  signal?: AbortSignal;
}

export type ConfirmationOutcome =
  | { status: 'approved' }
  | { status: 'rejected'; message?: string }
  | { status: 'unavailable'; code?: string; message: string };

export type ConfirmerFn = (req: ConfirmationRequest) => Promise<ConfirmationOutcome>;

export interface SafetyControllerOptions {
  yieldQuietMs: number;
  now?: () => number;
  confirmer?: ConfirmerFn;
}

export interface SafetyStatusSnapshot {
  emergencyStopped: boolean;
  hooksInstalled: boolean;
  desktopLocked: boolean;
  userActive: boolean;
  retryAfterMs: number;
  lastUserInputMs: number | null;
}

export interface GateCheckSuccess {
  allowed: true;
  inputSignal: AbortSignal;
  confirmed: boolean;
  reasons: string[];
}

export interface GateCheckBlocked {
  allowed: false;
  rejection: GateRejectionResult;
}

export type GateCheckResult = GateCheckSuccess | GateCheckBlocked;

export class SafetyController {
  private readonly yieldQuietMs: number;
  private readonly now: () => number;
  private readonly confirmer?: ConfirmerFn;

  private emergencyStopped = false;
  private hooksInstalled = false;
  private desktopLocked = false;
  private lastUserInputMs: number | null = null;
  private stopAbortController = new AbortController();

  constructor(options: SafetyControllerOptions) {
    this.yieldQuietMs = Math.max(0, options.yieldQuietMs);
    this.now = options.now ?? (() => Date.now());
    this.confirmer = options.confirmer;
  }

  get stopSignal(): AbortSignal {
    return this.stopAbortController.signal;
  }

  getStatus(): SafetyStatusSnapshot {
    const retryAfterMs = this.computeYieldRetryAfterMs();
    return {
      emergencyStopped: this.emergencyStopped,
      hooksInstalled: this.hooksInstalled,
      desktopLocked: this.desktopLocked,
      userActive: retryAfterMs > 0,
      retryAfterMs,
      lastUserInputMs: this.lastUserInputMs,
    };
  }

  markHooksInstalled(installed: boolean): void {
    this.hooksInstalled = installed;
  }

  markDesktopLocked(locked: boolean): void {
    this.desktopLocked = locked;
  }

  triggerEmergencyStop(reason = 'Emergency stop triggered (double-Esc)'): void {
    this.emergencyStopped = true;
    if (!this.stopAbortController.signal.aborted) {
      this.stopAbortController.abort(new Error(reason));
    }
  }

  recordUserInput(timestampMs?: number): void {
    const ts = typeof timestampMs === 'number' && Number.isFinite(timestampMs)
      ? timestampMs
      : this.now();
    if (this.lastUserInputMs === null || ts >= this.lastUserInputMs) {
      this.lastUserInputMs = ts;
    }
  }

  applyNativeEvent(event: WireEvent): void {
    switch (event.event) {
      case 'ready':
        this.hooksInstalled = event.hooksInstalled === true;
        break;
      case 'user-input':
        this.recordUserInput(event.timestampMs);
        break;
      case 'emergency-stop':
        this.triggerEmergencyStop(event.message ?? 'Emergency stop received from native helper');
        break;
      case 'resumed':
        this.clearEmergencyStopAfterNativeAck();
        break;
      default:
        break;
    }
  }

  applyNativeRejection(code: string, retryAfterMs?: number): void {
    switch (code) {
      case 'EMERGENCY_STOP':
        this.triggerEmergencyStop('Native helper reported EMERGENCY_STOP');
        break;
      case 'SAFETY_UNAVAILABLE':
        this.hooksInstalled = false;
        break;
      case 'DESKTOP_LOCKED':
        this.desktopLocked = true;
        break;
      case 'USER_ACTIVE': {
        const nowMs = this.now();
        if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
          this.lastUserInputMs = nowMs - Math.max(0, this.yieldQuietMs - retryAfterMs);
        } else {
          this.lastUserInputMs = nowMs;
        }
        break;
      }
      default:
        break;
    }
  }

  clearEmergencyStopAfterNativeAck(): void {
    this.emergencyStopped = false;
    this.stopAbortController = new AbortController();
  }

  private computeYieldRetryAfterMs(): number {
    if (this.lastUserInputMs === null) return 0;
    const elapsed = this.now() - this.lastUserInputMs;
    if (elapsed < 0) return this.yieldQuietMs;
    const remaining = this.yieldQuietMs - elapsed;
    return remaining > 0 ? Math.ceil(remaining) : 0;
  }

  private reject(
    method: CuaMethod,
    code: GateRejectionCode,
    message: string,
    retryAfterMs?: number,
  ): GateCheckBlocked {
    const rejection: GateRejectionResult = {
      method,
      dispatched: false,
      code,
      message,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
    return { allowed: false, rejection };
  }

  async checkBeforeDispatch(
    method: CuaMethod,
    params: Record<string, unknown>,
    execSignal?: AbortSignal,
  ): Promise<GateCheckResult> {
    const isInput = INPUT_METHODS.has(method);

    if (method === 'resume') {
      return this.requestConfirmation({
        header: 'Windows CUA Resume',
        question: 'Resume Windows desktop automation?',
        detail: 'Confirm resuming automated mouse and keyboard input after an emergency stop.',
        approveLabel: 'Approve',
        rejectLabel: 'Reject',
        method,
        reasons: ['resume-after-stop'],
        signal: execSignal,
      });
    }

    if (isInput) {
      if (this.emergencyStopped) {
        return this.reject(
          method,
          'EMERGENCY_STOP',
          'Emergency stop is active (double-Esc latched). Call resume (with user confirmation) to re-enable input.',
        );
      }

      if (!this.hooksInstalled) {
        return this.reject(
          method,
          'SAFETY_UNAVAILABLE',
          'Native low-level keyboard/mouse safety hooks are not installed; input is fail-closed.',
        );
      }

      const retryAfterMs = this.computeYieldRetryAfterMs();
      if (retryAfterMs > 0) {
        return this.reject(
          method,
          'USER_ACTIVE',
          `User input detected recently; yielding desktop control for ${retryAfterMs}ms.`,
          retryAfterMs,
        );
      }
    }

    const sensitivity = classifySensitivity(method, params);
    if (sensitivity.sensitive) {
      const summary = summarizeSensitiveAction(method, params, sensitivity.reasons);
      const confirmResult = await this.requestConfirmation({
        header: 'Windows CUA Sensitive Action',
        question: `Approve sensitive Windows action (${method})?`,
        detail: summary,
        approveLabel: 'Approve',
        rejectLabel: 'Reject',
        method,
        reasons: sensitivity.reasons,
        signal: execSignal,
      });

      if (!confirmResult.allowed) {
        return confirmResult;
      }

      // Re-check emergency stop / yield after waiting on confirmation UI
      if (isInput && this.emergencyStopped) {
        return this.reject(
          method,
          'EMERGENCY_STOP',
          'Emergency stop was triggered while awaiting confirmation.',
        );
      }
      if (isInput) {
        const postConfirmRetry = this.computeYieldRetryAfterMs();
        if (postConfirmRetry > 0) {
          return this.reject(
            method,
            'USER_ACTIVE',
            `User input occurred during confirmation; yielding for ${postConfirmRetry}ms.`,
            postConfirmRetry,
          );
        }
      }

      return {
        allowed: true,
        inputSignal: combineSignals(execSignal, this.stopAbortController.signal),
        confirmed: true,
        reasons: sensitivity.reasons,
      };
    }

    return {
      allowed: true,
      inputSignal: isInput
        ? combineSignals(execSignal, this.stopAbortController.signal)
        : (execSignal ?? new AbortController().signal),
      confirmed: false,
      reasons: [],
    };
  }

  private async requestConfirmation(req: ConfirmationRequest): Promise<GateCheckResult> {
    if (req.signal?.aborted) {
      throw req.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    if (!this.confirmer) {
      return this.reject(
        req.method,
        'CONFIRMATION_UNAVAILABLE',
        'No confirmation provider (userQuestions) is available; sensitive action blocked (fail-closed).',
      );
    }

    let outcome: ConfirmationOutcome;
    try {
      outcome = await this.confirmer(req);
    } catch (err) {
      if (req.signal?.aborted || isAbortError(err)) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return this.reject(
        req.method,
        'CONFIRMATION_UNAVAILABLE',
        `Confirmation failed (fail-closed): ${message}`,
      );
    }

    if (outcome.status === 'approved') {
      return {
        allowed: true,
        inputSignal: combineSignals(req.signal, this.stopAbortController.signal),
        confirmed: true,
        reasons: req.reasons,
      };
    }

    if (outcome.status === 'rejected') {
      return this.reject(
        req.method,
        'USER_REJECTED',
        outcome.message ?? `User rejected ${req.method} confirmation.`,
      );
    }

    return this.reject(
      req.method,
      'CONFIRMATION_UNAVAILABLE',
      outcome.message || 'Confirmation unavailable (fail-closed).',
    );
  }
}

function summarizeSensitiveAction(
  method: CuaMethod,
  params: Record<string, unknown>,
  reasons: string[],
): string {
  const snippet = (() => {
    if (method === 'typeText' && typeof params.text === 'string') {
      const preview = params.text.length > 160 ? `${params.text.slice(0, 160)}...` : params.text;
      return `text=${JSON.stringify(preview)}`;
    }
    if (method === 'pressKey') {
      const mods = Array.isArray(params.modifiers) ? params.modifiers.join('+') : '';
      return `key=${mods ? `${mods}+` : ''}${String(params.key ?? '')}`;
    }
    if (method === 'open') {
      return `target=${JSON.stringify(String(params.target ?? ''))}`;
    }
    return JSON.stringify(params);
  })();

  return `Action: ${method} (${snippet})\nTriggers: ${reasons.join(', ')}`;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal {
  if (a && b) {
    return AbortSignal.any([a, b]);
  }
  return a ?? b ?? new AbortController().signal;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}
