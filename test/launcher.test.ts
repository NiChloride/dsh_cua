import { describe, expect, it } from 'vitest';
import { buildLauncherArgv, psQuote, resolvePowerShellPath } from '../src/launcher.js';

describe('launcher', () => {
  it('escapes single quotes in PowerShell literals', () => {
    expect(psQuote("C:\\Users\\O'Brien\\CuaNative.cs")).toBe("'C:\\Users\\O''Brien\\CuaNative.cs'");
  });

  it('resolves powershell.exe under SystemRoot when present', () => {
    const resolved = resolvePowerShellPath({
      env: { SystemRoot: 'C:\\Windows' },
      existsSync: (p) => p === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    });
    expect(resolved).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('falls back to PATH powershell.exe when SystemRoot binary missing', () => {
    const resolved = resolvePowerShellPath({
      env: { SystemRoot: 'C:\\Windows' },
      existsSync: () => false,
    });
    expect(resolved).toBe('powershell.exe');
  });

  it('builds -Command argv without -File or -ExecutionPolicy and reads csPath from disk', () => {
    const argv = buildLauncherArgv({
      csPath: 'D:\\workspace\\dsh-windows-cua\\native\\CuaNative.cs',
      yieldQuietMs: 2500,
      doubleEscWindowMs: 800,
      textEventIntervalMs: 2,
      powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    });

    expect(argv[0]).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(argv).toContain('-Command');
    expect(argv).not.toContain('-File');
    expect(argv).not.toContain('-ExecutionPolicy');
    const cmd = argv[argv.length - 1];
    expect(cmd).toContain('ReadAllText');
    expect(cmd).toContain('Add-Type');
    expect(cmd).toContain('[DshWindowsCua.CuaNative]::Run(2500, 800, 2)');
    expect(cmd.length).toBeLessThan(1500);
  });
});
