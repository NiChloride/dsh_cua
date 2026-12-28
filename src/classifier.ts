import type { CuaMethod } from './protocol.js';

export interface SensitivityMatch {
  sensitive: boolean;
  reasons: string[];
}

const DESTRUCTIVE_TEXT_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'unix-rm-rf', pattern: /\brm\s+-[a-z]*[rf][a-z]*\b/i },
  { label: 'powershell-remove-item', pattern: /\bremove-item\b/i },
  { label: 'cmd-del-erase-flags', pattern: /\b(?:del|erase)\b[^\r\n]*\/[fsq]\b/i },
  { label: 'cmd-rd-rmdir-s', pattern: /\b(?:rd|rmdir)\b[^\r\n]*\/s\b/i },
  { label: 'format-drive', pattern: /\bformat\s+[a-z]:/i },
  { label: 'powershell-format-volume', pattern: /\bformat-volume\b/i },
  { label: 'cipher-wipe', pattern: /\bcipher\s+\/w\b/i },
  { label: 'vssadmin-delete', pattern: /\bvssadmin\s+delete\b/i },
  { label: 'reg-delete', pattern: /\breg\s+delete\b/i },
  { label: 'system-shutdown', pattern: /\bshutdown\b/i },
  { label: 'sql-destructive', pattern: /\b(?:drop\s+(?:table|database|schema)|delete\s+from|truncate\s+table?)\b/i },
  { label: 'dd-device-write', pattern: /\bdd\b[^\r\n]*\bof=\/dev\//i },
  { label: 'git-force-or-hard-reset', pattern: /\bgit\s+(?:push\b[^\r\n]*(?:--force|-f\b)|reset\s+--hard)\b/i },
  { label: 'english-send-or-delete', pattern: /\b(?:send|delete|submit\s+payment|pay\s+now|checkout|wire\s+transfer)\b/i },
  { label: 'chinese-sensitive-action', pattern: /(?:发送|提交|支付|付款|删除)/ },
];

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

export function classifySensitivity(
  method: CuaMethod,
  params: Record<string, unknown>,
): SensitivityMatch {
  const reasons: string[] = [];

  if (params.sensitive === true) {
    reasons.push('explicit-sensitive-flag');
  }

  if (method === 'typeText' && typeof params.text === 'string') {
    for (const rule of DESTRUCTIVE_TEXT_RULES) {
      if (rule.pattern.test(params.text)) {
        reasons.push(`text:${rule.label}`);
      }
    }
  }

  if (method === 'pressKey' && typeof params.key === 'string') {
    const key = normalizeKey(params.key);
    const modifiers = Array.isArray(params.modifiers)
      ? params.modifiers.map((m) => String(m).toLowerCase())
      : [];
    const isDeleteKey = key === 'delete' || key === 'del';
    if (isDeleteKey && modifiers.includes('shift')) {
      reasons.push('key:shift-delete');
    }
  }

  return {
    sensitive: reasons.length > 0,
    reasons,
  };
}
