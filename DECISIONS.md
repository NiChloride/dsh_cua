# Architecture & Design Decisions (`dsh-windows-cua`)

## 1. Scoped `@deepseek-ai/*` Dependencies & Singular `@deepseek-ai/dsh-attachment`
- **Decision**: Bind exact v0.2.2-rc.5 package names (`@deepseek-ai/dsh-attachment`, `@deepseek-ai/schemastery`, `@deepseek-ai/cordis`) in `dependencies`/`peerDependencies`/`devDependencies`.
- **Rationale**: Upstream `cordis` lacks `~4.1.0`, bare `schemastery` diverges from DSH's scoped runtime, and `@deepseek-ai/dsh-attachments` (plural) does not exist. Duplicating peers in `devDependencies` guarantees local `node_modules` resolution under `link:` realpath ESM loading.

## 2. Exact DSH Host API Contracts (§5.5)
- **Decision**:
  - `output.render(args, value)` reads the 2nd parameter (`value`) and emits `[{ type: 'text', text: JSON.stringify(meta) }, { type: 'image', attachment }]` when `value.method === 'screenshot' && value.attachment`.
  - `admitEncodedImages(attachments, [{ data: base64String, mediaType: 'image/png' }])` passes strictly 2 arguments and base64 string data (no Buffer, no 3rd signal argument).
  - `systemPrompt.section({ name: 'computer-use:dsh-windows-cua', order: sp.getSectionOrder('TOOL_COMPUTER_USE'), text: () => SYSTEM_PROMPT_GUIDANCE })`.
  - `userQuestions.ask` passes `{ id: 'confirm', header, question, detail, options: [{ label: 'Approve' }, { label: 'Reject' }], intent: { kind: 'approval', approve: 'Approve', reject: 'Reject' } }`.
- **Rationale**: Eliminates the 4 runtime/schema incompatibilities uncovered in v1 against DSH `v0.2.2-rc.5`.

## 3. Explicit Object Tool Parameter Schema (No Root `anyOf`)
- **Decision**: Expose `{ method: enum, params: object }` in `WINDOWS_CUA_TOOL_PARAMETERS` and run strict per-method Zod validation inside `execute()`.
- **Rationale**: DSH's model-facing schema projection flattens root-level `anyOf` discriminated unions into `{ "properties": {} }`.

## 4. Inline `-Command` Launcher Reading `CuaNative.cs` From Disk
- **Decision**: Resolve `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` and invoke `-NoProfile -NonInteractive -Command` to read `native/CuaNative.cs` and compile via `Add-Type`.
- **Rationale**: Avoids `AllSigned` `.ps1` ExecutionPolicy GPO blocks while keeping argv short.

## 5. `ShellExecuteEx` (`fMask=0`) for `open`
- **Decision**: Use Win32 `ShellExecuteEx` instead of `Process.Start(UseShellExecute=true)`.
- **Rationale**: Prevents stdout pipe handle inheritance leaks to long-lived GUI processes that otherwise deadlock the JSONL channel.

## 6. Dual-Layer Safety Gate + Transport Auto-Respawn
- **Decision**: Return gate rejections as normal `{ dispatched: false, code, ... }` results while throwing only on `HELPER_*` transport failures (which trigger client discard & respawn).
- **Rationale**: Models can cleanly retry after `USER_ACTIVE` or handle `EMERGENCY_STOP`/`DESKTOP_LOCKED`, while pipe hangs or crashes self-heal automatically.
