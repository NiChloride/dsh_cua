import { z } from 'zod';

export const CUA_METHODS = [
  'screenshot',
  'click',
  'mouseMove',
  'typeText',
  'pressKey',
  'scroll',
  'drag',
  'listWindows',
  'focusWindow',
  'open',
  'status',
  'resume',
  'simulateSafetyEvent',
] as const;

export type CuaMethod = (typeof CUA_METHODS)[number];

export const INPUT_METHODS: ReadonlySet<CuaMethod> = new Set<CuaMethod>([
  'click',
  'mouseMove',
  'typeText',
  'pressKey',
  'scroll',
  'drag',
  'focusWindow',
  'open',
]);

export const READ_ONLY_METHODS: ReadonlySet<CuaMethod> = new Set<CuaMethod>([
  'screenshot',
  'listWindows',
  'status',
  'resume',
  'simulateSafetyEvent',
]);

export const MODIFIER_KEYS = ['ctrl', 'alt', 'shift', 'win'] as const;
export const MOUSE_BUTTONS = ['left', 'right', 'middle'] as const;

export const MethodParamSchemas = {
  screenshot: z.object({
    monitor: z.number().int().min(0).optional(),
  }).strict(),

  click: z.object({
    x: z.number().int(),
    y: z.number().int(),
    button: z.enum(MOUSE_BUTTONS).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    holdMs: z.number().int().min(0).max(5000).optional(),
    sensitive: z.boolean().optional(),
  }).strict(),

  mouseMove: z.object({
    x: z.number().int(),
    y: z.number().int(),
  }).strict(),

  typeText: z.object({
    text: z.string().min(1).max(4000),
    sensitive: z.boolean().optional(),
  }).strict(),

  pressKey: z.object({
    key: z.string().min(1).max(64),
    modifiers: z.array(z.enum(MODIFIER_KEYS)).max(4).optional(),
    sensitive: z.boolean().optional(),
  }).strict(),

  scroll: z.object({
    x: z.number().int().optional(),
    y: z.number().int().optional(),
    deltaLinesX: z.number().int().min(-10).max(10).optional(),
    deltaLinesY: z.number().int().min(-10).max(10).optional(),
  }).strict(),

  drag: z.object({
    fromX: z.number().int(),
    fromY: z.number().int(),
    toX: z.number().int(),
    toY: z.number().int(),
    button: z.enum(MOUSE_BUTTONS).optional(),
    durationMs: z.number().int().min(20).max(10000).optional(),
    steps: z.number().int().min(2).max(200).optional(),
  }).strict(),

  listWindows: z.object({}).strict(),

  focusWindow: z.object({
    windowId: z.union([z.number().int().positive(), z.string().min(1)]),
  }).strict(),

  open: z.object({
    target: z.string().min(1).max(2048),
    sensitive: z.boolean().optional(),
  }).strict(),

  status: z.object({}).strict(),

  resume: z.object({}).strict(),

  simulateSafetyEvent: z.object({
    event: z.enum(['double-esc', 'user-input']),
  }).strict(),
} as const;

export type MethodParamsMap = {
  [K in CuaMethod]: z.infer<(typeof MethodParamSchemas)[K]>;
};

export interface ParsedToolCall<M extends CuaMethod = CuaMethod> {
  method: M;
  params: MethodParamsMap[M];
}

const EnvelopeSchema = z.object({
  method: z.enum(CUA_METHODS),
  params: z.record(z.string(), z.unknown()).default({}),
}).strict();

export function parseToolArguments(input: unknown): ParsedToolCall {
  const envelope = EnvelopeSchema.parse(input);
  const schema = MethodParamSchemas[envelope.method];
  const params = schema.parse(envelope.params);
  return {
    method: envelope.method,
    params,
  } as ParsedToolCall;
}

export interface WindowsCuaToolParametersSchema {
  type: 'object';
  additionalProperties: boolean;
  properties: {
    method: {
      type: 'string';
      enum: string[];
      description: string;
    };
    params: {
      type: 'object';
      additionalProperties: boolean;
      description: string;
    };
  };
  required: string[];
}

/**
 * Explicit object JSON Schema (NO root-level anyOf) so DSH model projection
 * preserves all argument fields reliably.
 */
export const WINDOWS_CUA_TOOL_PARAMETERS: WindowsCuaToolParametersSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    method: {
      type: 'string',
      enum: [...CUA_METHODS],
      description: 'The Windows desktop Computer Use method to invoke.',
    },
    params: {
      type: 'object',
      additionalProperties: true,
      description: [
        'Method-specific parameters (coordinates are virtual desktop physical pixels; origin may be negative):',
        '- screenshot: { monitor?: number }',
        '- click: { x: int, y: int, button?: "left"|"right"|"middle", clickCount?: 1..3, holdMs?: 0..5000, sensitive?: boolean }',
        '- mouseMove: { x: int, y: int }',
        '- typeText: { text: string (<=4000 chars), sensitive?: boolean }',
        '- pressKey: { key: string, modifiers?: ("ctrl"|"alt"|"shift"|"win")[], sensitive?: boolean }',
        '- scroll: { x?: int, y?: int, deltaLinesX?: -10..10, deltaLinesY?: -10..10 }',
        '- drag: { fromX: int, fromY: int, toX: int, toY: int, button?: "left"|"right"|"middle", durationMs?: int, steps?: int }',
        '- listWindows: {}',
        '- focusWindow: { windowId: number | string }',
        '- open: { target: string, sensitive?: boolean }',
        '- status: {}',
        '- resume: {}',
        '- simulateSafetyEvent: { event: "double-esc" | "user-input" } (only restricts; never unlocks)',
      ].join('\n'),
    },
  },
  required: ['method', 'params'],
};

export interface WireRequest {
  id: string;
  method: CuaMethod;
  params: Record<string, unknown>;
}

export interface WireCancel {
  type: 'cancel';
  id: string;
}

export interface WireErrorPayload {
  code: string;
  message: string;
  retryAfterMs?: number;
}

export interface WireResponse {
  id: string;
  result?: Record<string, unknown>;
  error?: WireErrorPayload;
}

export type WireEventName =
  | 'ready'
  | 'user-input'
  | 'emergency-stop'
  | 'resumed'
  | 'fatal'
  | 'protocol-error';

export interface VirtualScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WireEvent {
  type: 'event';
  event: WireEventName;
  hooksInstalled?: boolean;
  virtualScreen?: VirtualScreenRect;
  timestampMs?: number;
  source?: string;
  message?: string;
}

export type GateRejectionCode =
  | 'EMERGENCY_STOP'
  | 'SAFETY_UNAVAILABLE'
  | 'DESKTOP_LOCKED'
  | 'USER_ACTIVE'
  | 'USER_REJECTED'
  | 'CONFIRMATION_UNAVAILABLE';

export const NATIVE_GATE_CODES: ReadonlySet<string> = new Set([
  'EMERGENCY_STOP',
  'SAFETY_UNAVAILABLE',
  'DESKTOP_LOCKED',
  'USER_ACTIVE',
]);

export interface GateRejectionResult {
  method?: CuaMethod;
  dispatched: false;
  code: GateRejectionCode;
  message: string;
  retryAfterMs?: number;
}

export interface HelperTransportErrorOptions {
  code: string;
  message: string;
  cause?: unknown;
}

export class HelperTransportError extends Error {
  readonly code: string;

  constructor(options: HelperTransportErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'HelperTransportError';
    this.code = options.code;
  }
}

export class NativeMethodError extends Error {
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(code: string, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'NativeMethodError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isTransportError(err: unknown): err is HelperTransportError {
  return err instanceof HelperTransportError || (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string' &&
    (err as { code: string }).code.startsWith('HELPER_')
  );
}
