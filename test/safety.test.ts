import { describe, expect, it, vi } from 'vitest';
import { SafetyController } from '../src/safety.js';

describe('SafetyController', () => {
  it('blocks input when hooks are not installed (fail-closed)', async () => {
    const safety = new SafetyController({ yieldQuietMs: 2500 });
    const res = await safety.checkBeforeDispatch('click', { x: 1, y: 1 });
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.rejection.code).toBe('SAFETY_UNAVAILABLE');
      expect(res.rejection.dispatched).toBe(false);
    }
  });

  it('yields during quiet window with retryAfterMs and auto-recovers', async () => {
    let now = 10_000;
    const safety = new SafetyController({ yieldQuietMs: 2500, now: () => now });
    safety.markHooksInstalled(true);

    safety.recordUserInput(10_000);
    now = 11_000;

    const blocked = await safety.checkBeforeDispatch('click', { x: 50, y: 50 });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.rejection.code).toBe('USER_ACTIVE');
      expect(blocked.rejection.retryAfterMs).toBe(1500);
    }

    now = 12_600;
    const recovered = await safety.checkBeforeDispatch('click', { x: 50, y: 50 });
    expect(recovered.allowed).toBe(true);
  });

  it('latches emergency stop, aborts in-flight input signal, and allows read-only methods', async () => {
    const safety = new SafetyController({ yieldQuietMs: 2500 });
    safety.markHooksInstalled(true);

    const before = await safety.checkBeforeDispatch('click', { x: 1, y: 1 });
    expect(before.allowed).toBe(true);
    const inFlightSignal = before.allowed ? before.inputSignal : undefined;
    expect(inFlightSignal?.aborted).toBe(false);

    safety.triggerEmergencyStop('double-esc');
    expect(inFlightSignal?.aborted).toBe(true);

    const blockedInput = await safety.checkBeforeDispatch('mouseMove', { x: 2, y: 2 });
    expect(blockedInput.allowed).toBe(false);
    if (!blockedInput.allowed) {
      expect(blockedInput.rejection.code).toBe('EMERGENCY_STOP');
    }

    const readShot = await safety.checkBeforeDispatch('screenshot', {});
    expect(readShot.allowed).toBe(true);
    const readStatus = await safety.checkBeforeDispatch('status', {});
    expect(readStatus.allowed).toBe(true);
  });

  it('prioritizes emergency stop over sensitive confirmation', async () => {
    const confirmer = vi.fn(async () => ({ status: 'approved' as const }));
    const safety = new SafetyController({ yieldQuietMs: 2500, confirmer });
    safety.markHooksInstalled(true);
    safety.triggerEmergencyStop();

    const res = await safety.checkBeforeDispatch('typeText', { text: 'rm -rf /', sensitive: true });
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.rejection.code).toBe('EMERGENCY_STOP');
    }
    expect(confirmer).not.toHaveBeenCalled();
  });

  it('requires confirmation for sensitive actions: approve, reject, NO_PROVIDER fail-closed, abort passthrough', async () => {
    const approveCtrl = new SafetyController({
      yieldQuietMs: 2500,
      confirmer: async () => ({ status: 'approved' }),
    });
    approveCtrl.markHooksInstalled(true);
    const ok = await approveCtrl.checkBeforeDispatch('typeText', { text: '删除文件' });
    expect(ok.allowed).toBe(true);

    const rejectCtrl = new SafetyController({
      yieldQuietMs: 2500,
      confirmer: async () => ({ status: 'rejected', message: 'User clicked Reject' }),
    });
    rejectCtrl.markHooksInstalled(true);
    const rej = await rejectCtrl.checkBeforeDispatch('typeText', { text: '删除文件' });
    expect(rej.allowed).toBe(false);
    if (!rej.allowed) expect(rej.rejection.code).toBe('USER_REJECTED');

    const noProviderCtrl = new SafetyController({ yieldQuietMs: 2500 });
    noProviderCtrl.markHooksInstalled(true);
    const unavail = await noProviderCtrl.checkBeforeDispatch('typeText', { text: '删除文件' });
    expect(unavail.allowed).toBe(false);
    if (!unavail.allowed) expect(unavail.rejection.code).toBe('CONFIRMATION_UNAVAILABLE');

    const ac = new AbortController();
    const abortCtrl = new SafetyController({
      yieldQuietMs: 2500,
      confirmer: async ({ signal }) => {
        ac.abort(new DOMException('Caller aborted', 'AbortError'));
        if (signal?.aborted) throw signal.reason;
        return { status: 'approved' };
      },
    });
    abortCtrl.markHooksInstalled(true);
    await expect(
      abortCtrl.checkBeforeDispatch('typeText', { text: '删除文件' }, ac.signal),
    ).rejects.toThrow(/aborted/i);
  });

  it('requires confirmation card for resume and only clears latch after native ack', async () => {
    const confirmer = vi.fn(async () => ({ status: 'approved' as const }));
    const safety = new SafetyController({ yieldQuietMs: 2500, confirmer });
    safety.markHooksInstalled(true);
    safety.triggerEmergencyStop();

    const gate = await safety.checkBeforeDispatch('resume', {});
    expect(gate.allowed).toBe(true);
    expect(confirmer).toHaveBeenCalledTimes(1);
    expect(safety.getStatus().emergencyStopped).toBe(true);

    safety.clearEmergencyStopAfterNativeAck();
    expect(safety.getStatus().emergencyStopped).toBe(false);
  });

  it('feeds native rejection codes back into host state machine', () => {
    let now = 5000;
    const safety = new SafetyController({ yieldQuietMs: 2500, now: () => now });
    safety.markHooksInstalled(true);

    safety.applyNativeRejection('USER_ACTIVE', 1200);
    expect(safety.getStatus().userActive).toBe(true);
    expect(safety.getStatus().retryAfterMs).toBe(1200);

    safety.applyNativeRejection('DESKTOP_LOCKED');
    expect(safety.getStatus().desktopLocked).toBe(true);

    safety.applyNativeRejection('EMERGENCY_STOP');
    expect(safety.getStatus().emergencyStopped).toBe(true);

    safety.applyNativeRejection('SAFETY_UNAVAILABLE');
    expect(safety.getStatus().hooksInstalled).toBe(false);
  });

  it('blocks action if emergency stop latches while awaiting confirmation', async () => {
    let trigger!: () => void;
    const safety = new SafetyController({
      yieldQuietMs: 2500,
      confirmer: async () => {
        trigger();
        return { status: 'approved' };
      },
    });
    trigger = () => safety.triggerEmergencyStop('mid-confirm');
    safety.markHooksInstalled(true);

    const res = await safety.checkBeforeDispatch('typeText', { text: '删除数据' });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.rejection.code).toBe('EMERGENCY_STOP');
  });

  it('yields if real user input arrives while awaiting confirmation', async () => {
    let now = 20_000;
    let triggerInput!: () => void;
    const safety = new SafetyController({
      yieldQuietMs: 2500,
      now: () => now,
      confirmer: async () => {
        now = 20_500;
        triggerInput();
        return { status: 'approved' };
      },
    });
    triggerInput = () => safety.recordUserInput(20_500);
    safety.markHooksInstalled(true);

    const res = await safety.checkBeforeDispatch('click', { x: 10, y: 10, sensitive: true });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.rejection.code).toBe('USER_ACTIVE');
  });
});
