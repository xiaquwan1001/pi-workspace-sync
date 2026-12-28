// 迁移对拍：会话 JSONL 只读解析改由 pi-session-jsonl 提供后，本仓导出面与安全过滤/读窗参数语义不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { textOfContent as libraryTextOfContent } from 'pi-session-jsonl';
import sessionIndex from '../src/adapters/adapters/session-index.mjs';
import { newStats, textOfContent } from '../src/adapters/lib/scan.mjs';

test('scan.textOfContent is delegated to pi-session-jsonl', () => {
  assert.equal(textOfContent, libraryTextOfContent);
  assert.equal(textOfContent([{ type: 'text', text: 'a' }, 'b', { type: 'image', text: 'x' }]), 'a\nb');
  assert.equal(textOfContent('plain'), 'plain');
});

test('session-index listLocal uses library listing but keeps denylist/escape/symlink/empty filters', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pws-session-index-list-'));
  try {
    const sessions = path.join(home, '.pi', 'agent', 'sessions');
    const bucket = path.join(sessions, 'proj-alpha');
    fs.mkdirSync(path.join(bucket, 'subagent-artifacts'), { recursive: true });
    fs.mkdirSync(path.join(bucket, 'node_modules'), { recursive: true });
    const good = path.join(bucket, '2026-12-22T00-00-00-000Z_sess-good.jsonl');
    fs.writeFileSync(good, `${JSON.stringify({ type: 'session', id: 'sess-good', cwd: '/work' })}\n`);
    fs.writeFileSync(path.join(bucket, 'empty.jsonl'), '');
    fs.writeFileSync(path.join(bucket, 'upper.JSONL'), '{}\n');
    fs.writeFileSync(path.join(bucket, 'subagent-artifacts', 'sub.jsonl'), '{}\n');
    fs.writeFileSync(path.join(bucket, 'node_modules', 'dep.jsonl'), '{}\n');
    fs.symlinkSync(good, path.join(bucket, 'link.jsonl'));
    fs.symlinkSync(bucket, path.join(sessions, 'link-dir'));

    const stats = newStats();
    const entries = await sessionIndex.listLocal({ roots: { home }, stats });
    assert.deepEqual(entries.map((entry) => entry.path), [path.resolve(good)]);
    assert.equal(entries[0].name, path.basename(good));
    assert.equal(stats.skipped_type >= 2, true, `skipped_type=${stats.skipped_type}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session-index forwards maxBytes/tailBytes to reduceSessionSummary and falls back to filename sessionId', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pws-session-index-tail-'));
  try {
    const sessions = path.join(home, '.pi', 'agent', 'sessions', 'proj-alpha');
    fs.mkdirSync(sessions, { recursive: true });
    const file = path.join(sessions, '2026-12-22T00-00-00-000Z_sess-tailopt.jsonl');
    const assistantLine = JSON.stringify({
      type: 'message',
      timestamp: '2026-12-22T00:03:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'late answer' }] },
    });
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session', id: 'sess-tailopt', cwd: '/work/proj-alpha', timestamp: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-22T00:01:00.000Z', message: { role: 'user', content: 'early question' } }),
      assistantLine,
      '',
    ].join('\n'));

    const objects = await sessionIndex.toObjects({
      roots: { home },
      deviceId: 'dev-test',
      now: '2026-12-22T04:00:00.000Z',
      limits: { sessionFileMaxBytes: 1, sessionTailBytes: Buffer.byteLength(assistantLine, 'utf8') + 2 },
    });
    assert.equal(objects.length, 1);
    assert.equal(objects[0].key, 'sess-tailopt');
    assert.equal(objects[0].value.messages, 1);
    assert.equal(objects[0].value.firstUserText, '');
    assert.equal(objects[0].value.last_user, '');
    assert.equal(objects[0].value.last_assistant, 'late answer');
    assert.equal(objects[0].value.lastActivity, '2026-12-22T00:03:00.000Z');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
