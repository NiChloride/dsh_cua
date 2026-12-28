import { describe, expect, it } from 'vitest';
import { classifySensitivity } from '../src/classifier.js';

describe('classifySensitivity', () => {
  it('flags explicit sensitive:true on click/open/typeText/pressKey', () => {
    expect(classifySensitivity('click', { x: 10, y: 20, sensitive: true }).sensitive).toBe(true);
    expect(classifySensitivity('open', { target: 'https://example.com', sensitive: true }).sensitive).toBe(true);
    expect(classifySensitivity('typeText', { text: 'hello', sensitive: true }).sensitive).toBe(true);
    expect(classifySensitivity('pressKey', { key: 'enter', sensitive: true }).sensitive).toBe(true);
  });

  const destructiveTexts = [
    ['rm -rf /tmp/test', 'unix-rm-rf'],
    ['Remove-Item -Recurse -Force C:\\temp', 'powershell-remove-item'],
    ['del /f /s /q C:\\logs\\*.log', 'cmd-del-erase-flags'],
    ['erase /q temp.txt', 'cmd-del-erase-flags'],
    ['rmdir /s /q build', 'cmd-rd-rmdir-s'],
    ['rd /s old_dir', 'cmd-rd-rmdir-s'],
    ['format D: /q', 'format-drive'],
    ['Format-Volume -DriveLetter E', 'powershell-format-volume'],
    ['cipher /w:C:', 'cipher-wipe'],
    ['vssadmin delete shadows /all', 'vssadmin-delete'],
    ['reg delete HKCU\\Software\\Test /f', 'reg-delete'],
    ['shutdown /s /t 0', 'system-shutdown'],
    ['DROP TABLE users;', 'sql-destructive'],
    ['DELETE FROM orders WHERE id=1;', 'sql-destructive'],
    ['TRUNCATE TABLE audit_log;', 'sql-destructive'],
    ['dd if=/dev/zero of=/dev/sda', 'dd-device-write'],
    ['git push --force origin main', 'git-force-or-hard-reset'],
    ['git reset --hard HEAD~3', 'git-force-or-hard-reset'],
    ['Please send this email now', 'english-send-or-delete'],
    ['delete all records', 'english-send-or-delete'],
    ['点击发送消息给客户', 'chinese-sensitive-action'],
    ['确认提交订单', 'chinese-sensitive-action'],
    ['立即支付99元', 'chinese-sensitive-action'],
    ['确认付款', 'chinese-sensitive-action'],
    ['永久删除文件', 'chinese-sensitive-action'],
  ] as const;

  it.each(destructiveTexts)('detects destructive text "%s"', (text) => {
    const match = classifySensitivity('typeText', { text });
    expect(match.sensitive).toBe(true);
    expect(match.reasons.length).toBeGreaterThan(0);
  });

  it('flags Shift+Delete on pressKey', () => {
    const m1 = classifySensitivity('pressKey', { key: 'delete', modifiers: ['shift'] });
    const m2 = classifySensitivity('pressKey', { key: 'Del', modifiers: ['ctrl', 'shift'] });
    expect(m1.sensitive).toBe(true);
    expect(m2.sensitive).toBe(true);
  });

  it('allows benign typing, clicking, and key presses', () => {
    expect(classifySensitivity('typeText', { text: 'DeepSeek Harness Windows CUA' }).sensitive).toBe(false);
    expect(classifySensitivity('click', { x: 100, y: 200 }).sensitive).toBe(false);
    expect(classifySensitivity('pressKey', { key: 'enter' }).sensitive).toBe(false);
    expect(classifySensitivity('pressKey', { key: 'delete' }).sensitive).toBe(false);
    expect(classifySensitivity('screenshot', {}).sensitive).toBe(false);
  });
});
