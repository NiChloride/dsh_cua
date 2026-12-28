import fs from 'node:fs';
import path from 'node:path';

export interface ResolvePowerShellOptions {
  env?: NodeJS.ProcessEnv;
  existsSync?: (target: string) => boolean;
}

export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function resolvePowerShellPath(options: ResolvePowerShellOptions = {}): string {
  const env = options.env ?? process.env;
  const existsSync = options.existsSync ?? fs.existsSync;
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR;

  if (systemRoot && systemRoot.trim().length > 0) {
    const candidate = path.win32.join(
      systemRoot.trim(),
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return 'powershell.exe';
}

export interface LauncherArgvOptions {
  csPath: string;
  yieldQuietMs: number;
  doubleEscWindowMs: number;
  textEventIntervalMs: number;
  powershellPath?: string;
  env?: NodeJS.ProcessEnv;
  existsSync?: (target: string) => boolean;
}

/**
 * Builds an inline -Command launcher that compiles CuaNative.cs from disk via
 * Add-Type without executing any .ps1 file (avoids AllSigned ExecutionPolicy GPOs)
 * and without embedding the full C# source in argv (avoids command-line limits).
 */
export function buildLauncherArgv(options: LauncherArgvOptions): string[] {
  const psExe = options.powershellPath ?? resolvePowerShellPath({
    env: options.env,
    existsSync: options.existsSync,
  });

  const quotedCsPath = psQuote(options.csPath);
  const yieldMs = Math.max(0, Math.trunc(options.yieldQuietMs));
  const doubleEscMs = Math.max(100, Math.trunc(options.doubleEscWindowMs));
  const textIntervalMs = Math.max(0, Math.trunc(options.textEventIntervalMs));

  const inlineScript = [
    "$ErrorActionPreference = 'Stop';",
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8;',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    'try {',
    `  $src = [System.IO.File]::ReadAllText(${quotedCsPath}, [System.Text.Encoding]::UTF8);`,
    "  $refs = @('System.Drawing.dll','System.Windows.Forms.dll','System.Web.Extensions.dll');",
    '  Add-Type -TypeDefinition $src -Language CSharp -ReferencedAssemblies $refs;',
    `  [DshWindowsCua.CuaNative]::Run(${yieldMs}, ${doubleEscMs}, ${textIntervalMs});`,
    '} catch {',
    '  $msg = $_.Exception.Message;',
    '  if ($_.Exception.InnerException) { $msg = $msg + ": " + $_.Exception.InnerException.Message; }',
    "  $payload = @{ type = 'event'; event = 'fatal'; message = $msg } | ConvertTo-Json -Compress;",
    '  [Console]::Out.WriteLine($payload);',
    '  [Console]::Out.Flush();',
    '  exit 1;',
    '}',
  ].join(' ');

  return [
    psExe,
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    inlineScript,
  ];
}
