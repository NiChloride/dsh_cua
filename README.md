# dsh-windows-cua

Windows desktop-wide Computer Use Agent (CUA) plugin for DeepSeek Harness (DSH `v0.2.2-rc.5`).

## Features

- **Whole Windows Desktop Scope**: Virtual desktop screenshot capture (`CopyFromScreen`, DPI-aware) and global mouse/keyboard synthesis (`SendInput` with synthetic marker `0x445348435541`).
- **Dual-Layer Safety Gates (Host + Native)**:
  1. **Sensitive Action Confirmation**: Destructive commands, send/delete/payment keywords, `Shift+Delete`, explicit `sensitive: true`, and `resume` require a DSH `userQuestions` approval card (`intent: { kind: 'approval', approve: 'Approve', reject: 'Reject' }`; fail-closed on `NO_PROVIDER` / `DELEGATED_CALLER`).
  2. **Double-Esc Emergency Stop**: Two real `Escape` presses within `doubleEscWindowMs` latch an emergency stop and abort in-flight input.
  3. **Real User Input Yield**: Low-level `WH_KEYBOARD_LL` / `WH_MOUSE_LL` hooks distinguish synthetic events from real user input and automatically yield control for `yieldQuietMs`.
- **Portable Windows 11 Execution**: Resolves `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` and runs an inline `-Command` launcher that compiles `native/CuaNative.cs` via `Add-Type`, avoiding `.ps1` ExecutionPolicy GPO restrictions.

## Install into DSH

```powershell
cd <绝对路径>
pnpm install
pnpm run build
pnpm test
pnpm run smoke

dsh plugin --profile web add link:<绝对路径>
```

Enable `dsh-windows-cua` in DSH Plugins UI or `plugin_manager`, and **open a new session** (tool schemas are frozen at session creation).

See `QUICKSTART.md` (中文快速上手), `DECISIONS.md`, and `ACCEPTANCE.md`.
