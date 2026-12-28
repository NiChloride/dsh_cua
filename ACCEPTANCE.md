# Acceptance & Self-Check Record (`dsh-windows-cua` v2)

> **Environment Note**: Authored in an offline Linux Python sandbox with **no `node`, `pnpm`, `tsc`, network egress, Windows desktop, or DSH host**. Per §0 and §12, only checks actually executed here are marked verified; all Node/Windows/DSH runtime checks are explicitly listed as **Pending Local Execution**.

## §11 Forbidden-Regression Static Verification (Executed in Sandbox)
1. **Package names (§2.5)**: PASS (static) — `package.json` & all imports use `@deepseek-ai/dsh-attachment`, `@deepseek-ai/schemastery`, `@deepseek-ai/cordis`; zero bare `cordis`/`schemastery` or plural `dsh-attachments`. (`pnpm install` pending on networked Windows host.)
2. **`admitEncodedImages`**: PASS (static) — 2-arg call `(attachments, [{ data: base64String, mediaType: 'image/png' }])`, base64 string only, no Buffer, no 3rd `signal` arg; covered by unit regression in `test/screenshot.test.ts`.
3. **`systemPrompt.section`**: PASS (static) — single object `{ name: 'computer-use:dsh-windows-cua', order: sp.getSectionOrder('TOOL_COMPUTER_USE'), text: () => SYSTEM_PROMPT_GUIDANCE }`; covered by `test/index.test.ts`.
4. **`output.render`**: PASS (static) — 2-arg `render(_args, value)` reading 2nd param `value`; emits `[text, image]` for screenshots; covered by `test/screenshot.test.ts`, `test/tool.test.ts`, and `test/index.test.ts`.
5. **`parameters`**: PASS (static) — explicit object schema with `method` enum (13 methods) and `params` object, zero root `anyOf`/`oneOf`; covered by `test/protocol.test.ts` and `test/tool.test.ts`.
6. **`open`**: PASS (static) — `ShellExecuteEx(fMask=0)` in `native/CuaNative.cs`; zero `Process.Start` calls.
7. **`GetMessage` P/Invoke**: PASS (static) — `private static extern int GetMessage(...)` looped on `> 0`.
8. **Launcher**: PASS (static) — `-NoProfile -NonInteractive -Command` reading `CuaNative.cs` from disk; no `-File`, no `-ExecutionPolicy`, C# source not inlined in argv.
9. **UIA / PowerShell**: PASS (static) — `scripts/uia-responder.ps1` uses code-point Chinese constants, `@(...)` array wrapping, `InvokePattern.Invoke` on `RadioButton`, and `— DeepSeek Harness$` suffix regex.

## §12 & §8 Target Windows 11 Verification (Pending Local Run)
- [ ] `pnpm install` (verify §2.5 resolution from npmjs)
- [ ] `pnpm run build` (`tsc` 0 errors)
- [ ] `pnpm test` (66 hermetic Vitest tests pass)
- [ ] `node scripts/smoke-helper.mjs` on interactive Windows 11 desktop
- [ ] `git init` (`.gitignore`-only initial commit) + plugin commit
- [ ] `dsh plugin --profile web add link:<绝对路径>` + enable + new session
- [ ] Browser search demo (`demo-output/browser-search-results.png`)
- [ ] Unattended root-session sensitive confirmation & double-Esc demo via `scripts/uia-responder.ps1`
