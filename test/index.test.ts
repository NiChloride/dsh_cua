import { describe, expect, it, vi } from 'vitest';
import { apply, inject, name, SYSTEM_PROMPT_GUIDANCE } from '../src/index.js';

describe('plugin apply() host wiring (§5.5 & §11 regressions)', () => {
  it('registers windows_cua tool and calls systemPrompt.section with object {name, order, text}', () => {
    const registeredTools: any[] = [];
    const promptSections: any[] = [];
    const disposers: Array<() => void> = [];

    const getSectionOrder = vi.fn(() => 42);
    const section = vi.fn((arg: unknown) => {
      promptSections.push(arg);
    });

    const fakeCtx: any = {
      tools: {
        register: vi.fn((tool: unknown) => {
          registeredTools.push(tool);
        }),
      },
      subprocess: {
        spawn: vi.fn(),
      },
      get: vi.fn((serviceName: string) => {
        if (serviceName === 'systemPrompt') {
          return { section, getSectionOrder };
        }
        return undefined;
      }),
      effect: vi.fn((cb: () => () => void) => {
        disposers.push(cb());
      }),
    };

    expect(name).toBe('dsh-windows-cua');
    expect(inject).toEqual(['tools', 'subprocess']);

    apply(fakeCtx, {
      yieldQuietMs: 2500,
      doubleEscWindowMs: 800,
      textEventIntervalMs: 2,
      connectTimeoutMs: 45000,
      opTimeoutMs: 15000,
      screenshotTimeoutMs: 30000,
      maxResponseBytes: 67108864,
      saveScreenshots: true,
      helperPath: '',
    });

    // 1. Tool registered with explicit object schema and 2-arg render
    expect(registeredTools).toHaveLength(1);
    expect(registeredTools[0].name).toBe('windows_cua');
    expect(registeredTools[0].parameters.type).toBe('object');
    expect('anyOf' in registeredTools[0].parameters).toBe(false);
    expect(registeredTools[0].output.render.length).toBe(2);

    // 2. systemPrompt.section called with single object argument { name, order, text: () => string }
    expect(getSectionOrder).toHaveBeenCalledWith('TOOL_COMPUTER_USE');
    expect(section).toHaveBeenCalledTimes(1);
    expect(section.mock.calls[0]).toHaveLength(1);
    expect(promptSections[0].name).toBe('computer-use:dsh-windows-cua');
    expect(promptSections[0].order).toBe(42);
    expect(typeof promptSections[0].text).toBe('function');
    expect(promptSections[0].text()).toBe(SYSTEM_PROMPT_GUIDANCE);

    // 3. Disposer executes cleanly
    expect(disposers).toHaveLength(1);
    expect(() => disposers[0]()).not.toThrow();
  });
});
