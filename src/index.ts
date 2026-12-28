import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Schema from '@deepseek-ai/schemastery';
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-subprocess';
import type {} from '@deepseek-ai/dsh-user-questions';
import type {} from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { buildLauncherArgv } from './launcher.js';
import {
  createWindowsCuaRuntime,
  type CuaPluginConfig,
  type UserQuestionsServiceLike,
} from './tool.js';
import type { HelperProcessLike } from './helper-client.js';
import type { AttachmentServiceLike, LlmServiceLike } from './screenshot.js';

export const name = 'dsh-windows-cua';
export const inject = ['tools', 'subprocess'];

export const Config = Schema.object({
  yieldQuietMs: Schema.number().default(2500).description('Quiet window (ms) after real user input before synthetic input resumes.'),
  doubleEscWindowMs: Schema.number().default(800).description('Max interval (ms) between two real Escape presses to latch emergency stop.'),
  textEventIntervalMs: Schema.number().default(2).description('Delay (ms) between Unicode character events in typeText.'),
  connectTimeoutMs: Schema.number().default(45000).description('Timeout (ms) waiting for native helper ready event (includes initial Add-Type compile).'),
  opTimeoutMs: Schema.number().default(15000).description('Default timeout (ms) for input and window operations.'),
  screenshotTimeoutMs: Schema.number().default(30000).description('Timeout (ms) for desktop screenshot capture.'),
  maxResponseBytes: Schema.number().default(67108864).description('Maximum JSONL response size in bytes (default 64MB).'),
  saveScreenshots: Schema.boolean().default(true).description('Persist PNG copies to %TEMP%\\dsh-windows-cua (keeps latest 50).'),
  helperPath: Schema.string().default('').description('Optional override path to CuaNative.cs.'),
});

export const SYSTEM_PROMPT_GUIDANCE = [
  'Windows Desktop Computer Use (`windows_cua`) safety & usage rules:',
  '1. Coordinates are virtual desktop physical pixels (origin may be negative on multi-monitor layouts).',
  '2. Sensitive actions (sending messages, deleting files, submitting payments/forms, destructive commands) MUST set `sensitive: true` so the user approval card is presented before execution.',
  '3. If a call returns `{ dispatched: false, code: "USER_ACTIVE", retryAfterMs }`, wait at least `retryAfterMs` before retrying; never fight the user for mouse/keyboard control.',
  '4. If a call returns `{ dispatched: false, code: "EMERGENCY_STOP" }`, stop input attempts and only call `resume` when the user wants automation to continue (which also triggers an approval card).',
  '5. If a call returns `{ dispatched: false, code: "DESKTOP_LOCKED" }`, the Windows session is locked; input is fail-closed and screenshots may fail until unlocked.',
  '6. `simulateSafetyEvent` only triggers restrictions (`double-esc` / `user-input`) for testing and can never bypass or clear safety gates.',
  '7. LATENCY: minimize model round-trips. Do NOT insert verification screenshots between click -> typeText -> pressKey; chain them and verify once at the end. Trust `dispatched:true`.',
  '8. LATENCY: prefer `screenshot {monitor:n}` (single monitor) over the full virtual desktop to halve image/vision cost; use full-desktop only when both screens matter.',
  '9. LATENCY: judge page-load with a single screenshot poll instead of stacking fixed sleeps; avoid redundant waits.',
  '10. `focusWindow` returns a settled `focused`/`foregroundChanged` (sampled after the shell settles); trust it and do not add extra re-screenshot/retry solely for focus.',
].join('\n');

function defaultCsPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'native', 'CuaNative.cs');
}

export function apply(ctx: Context, config: CuaPluginConfig): void {
  const csPath = config.helperPath && config.helperPath.trim().length > 0
    ? path.resolve(config.helperPath.trim())
    : defaultCsPath();

  const runtime = createWindowsCuaRuntime({
    config,
    spawnHelper: (): HelperProcessLike => {
      const argv = buildLauncherArgv({
        csPath,
        yieldQuietMs: config.yieldQuietMs,
        doubleEscWindowMs: config.doubleEscWindowMs,
        textEventIntervalMs: config.textEventIntervalMs,
      });

      const h = ctx.subprocess.spawn({
        argv,
        cwd: path.dirname(csPath),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 3000,
      });

      if (!h.stdin || !h.stdout) {
        throw new Error('subprocess.spawn did not expose piped stdin/stdout streams');
      }

      return {
        stdin: h.stdin,
        stdout: h.stdout,
        stderr: h.stderr ?? undefined,
        done: h.done,
        terminate: () => h.terminate(),
      };
    },
    getAttachments: () => ctx.get('attachments') as AttachmentServiceLike | undefined,
    getLlm: () => ctx.get('llm') as LlmServiceLike | undefined,
    getUserQuestions: () => ctx.get('userQuestions') as UserQuestionsServiceLike | undefined,
    // Exact §5.5 contract: 2-arg admitEncodedImages(attachments, [{ data: base64String, mediaType }])
    admitEncodedImagesFn: (attachments, images) => admitEncodedImages(attachments, images),
  });

  const unregisterTool: unknown = ctx.tools.register(runtime.tool as any);

  // Exact §5.5 contract: systemPrompt.section({ name, order, text: () => GUIDANCE })
  const sp = ctx.get('systemPrompt');
  const unregisterPrompt: unknown = sp?.section({
    name: 'computer-use:dsh-windows-cua',
    order: sp.getSectionOrder('TOOL_COMPUTER_USE'),
    text: () => SYSTEM_PROMPT_GUIDANCE,
  });

  ctx.effect(() => () => {
    if (typeof unregisterPrompt === 'function') {
      (unregisterPrompt as () => void)();
    }
    if (typeof unregisterTool === 'function') {
      (unregisterTool as () => void)();
    }
    void runtime.dispose();
  });
}

export * from './protocol.js';
export * from './classifier.js';
export * from './safety.js';
export * from './launcher.js';
export * from './helper-client.js';
export * from './screenshot.js';
export * from './tool.js';
