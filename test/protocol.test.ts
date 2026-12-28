import { describe, expect, it } from 'vitest';
import {
  CUA_METHODS,
  WINDOWS_CUA_TOOL_PARAMETERS,
  parseToolArguments,
} from '../src/protocol.js';

describe('protocol schema & validation', () => {
  it('exposes explicit object schema without root anyOf (anti-flattening regression)', () => {
    expect(WINDOWS_CUA_TOOL_PARAMETERS.type).toBe('object');
    expect('anyOf' in WINDOWS_CUA_TOOL_PARAMETERS).toBe(false);
    expect('oneOf' in WINDOWS_CUA_TOOL_PARAMETERS).toBe(false);
    expect(WINDOWS_CUA_TOOL_PARAMETERS.required).toEqual(['method', 'params']);
    expect(WINDOWS_CUA_TOOL_PARAMETERS.properties.method.enum).toEqual([...CUA_METHODS]);
    expect(WINDOWS_CUA_TOOL_PARAMETERS.properties.params.type).toBe('object');
  });

  it('accepts valid arguments across methods including negative virtual desktop coords', () => {
    expect(parseToolArguments({ method: 'screenshot', params: {} })).toEqual({
      method: 'screenshot',
      params: {},
    });
    expect(parseToolArguments({ method: 'click', params: { x: -400, y: 120, clickCount: 2 } })).toEqual({
      method: 'click',
      params: { x: -400, y: 120, clickCount: 2 },
    });
    expect(parseToolArguments({ method: 'scroll', params: { deltaLinesY: -5 } })).toEqual({
      method: 'scroll',
      params: { deltaLinesY: -5 },
    });
    expect(parseToolArguments({ method: 'simulateSafetyEvent', params: { event: 'double-esc' } })).toEqual({
      method: 'simulateSafetyEvent',
      params: { event: 'double-esc' },
    });
  });

  it('rejects invalid method names, unknown keys, and out-of-range parameters', () => {
    expect(() => parseToolArguments({ method: 'unknownOp', params: {} })).toThrow();
    expect(() => parseToolArguments({ method: 'typeText', params: { text: 'a'.repeat(4001) } })).toThrow();
    expect(() => parseToolArguments({ method: 'scroll', params: { deltaLinesY: 20 } })).toThrow();
    expect(() => parseToolArguments({ method: 'click', params: { x: 1, y: 2, extra: true } })).toThrow();
    expect(() => parseToolArguments({ method: 'simulateSafetyEvent', params: { event: 'resume' } })).toThrow();
  });

  it('validates drag, focusWindow, open, and pressKey modifier bounds', () => {
    expect(
      parseToolArguments({
        method: 'drag',
        params: { fromX: 0, fromY: 0, toX: 100, toY: 200, steps: 10, durationMs: 300 },
      }).method,
    ).toBe('drag');
    expect(
      parseToolArguments({ method: 'focusWindow', params: { windowId: 12345 } }).method,
    ).toBe('focusWindow');
    expect(
      parseToolArguments({ method: 'open', params: { target: 'https://www.bing.com' } }).method,
    ).toBe('open');
    expect(() =>
      parseToolArguments({ method: 'pressKey', params: { key: 'a', modifiers: ['hyper'] } }),
    ).toThrow();
  });
});
