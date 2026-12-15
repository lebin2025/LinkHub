/**
 * 文件快照单测：独立部署后「重启仍可回放」的底线。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Platform, MsgStatus } from '@unimsg/shared';
import { InMemoryRepository } from './repository';
import { makeTempDir } from '../utils/tempDir';

function message(traceId: string): Parameters<InMemoryRepository['save']>[0] {
  const now = new Date().toISOString();
  return {
    traceId,
    platform: Platform.FEISHU,
    externalId: `ext_${traceId}`,
    sender: { id: 'u1', name: '张三' },
    type: 'text',
    body: '周五前交周报',
    status: MsgStatus.RECEIVED,
    createdAt: now,
    updatedAt: now,
  };
}

test('纯内存模式（默认）不产生任何文件副作用', () => {
  const repo = new InMemoryRepository();
  repo.save(message('t1'));
  assert.equal(repo.list().length, 1);
});

test('快照：消息 / trace / DLQ / 幂等表重启后完整恢复', () => {
  const dir = makeTempDir('linkhub-repo-');
  const file = join(dir, 'state.json');
  try {
    const a = new InMemoryRepository(file);
    a.save(message('trace-1'));
    a.appendTrace({
      traceId: 'trace-1', platform: Platform.FEISHU, status: MsgStatus.RECEIVED,
      event: 'received', at: new Date().toISOString(),
    });
    a.update('trace-1', { status: MsgStatus.SYNCED, reply: '收到' });
    a.pushDlq({ platform: Platform.FEISHU, payload: {}, reason: 'demo', at: new Date().toISOString() });
    assert.equal(readFileSync(file, 'utf8').includes('trace-1'), true);

    const b = new InMemoryRepository(file);
    assert.equal(b.get('trace-1')?.status, MsgStatus.SYNCED);
    assert.equal(b.get('trace-1')?.reply, '收到');
    assert.equal(b.findByExternal(Platform.FEISHU, 'ext_trace-1')?.traceId, 'trace-1');
    assert.equal(b.getLoopLog('trace-1').length, 1);
    assert.equal(b.listDlq().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('快照损坏时不阻断启动，退回空状态', () => {
  const dir = makeTempDir('linkhub-repo-');
  const file = join(dir, 'state.json');
  try {
    writeFileSync(file, '{ broken json', 'utf8');
    const repo = new InMemoryRepository(file);
    assert.equal(repo.list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('update：touchUpdatedAt=false 保留 updatedAt（改优先级不是消息更新）', () => {
  const repo = new InMemoryRepository();
  const saved = { ...message('t-meta'), updatedAt: '2020-01-01T00:00:00.000Z' };
  repo.save(saved);

  const patched = repo.update('t-meta', { priority: 'urgent' }, { touchUpdatedAt: false })!;
  assert.equal(patched.priority, 'urgent');
  assert.equal(patched.updatedAt, '2020-01-01T00:00:00.000Z');

  // 默认仍会刷新更新时间：正文/状态变更必须能被「最近更新」看见
  const touched = repo.update('t-meta', { body: '改了正文' })!;
  assert.notEqual(touched.updatedAt, '2020-01-01T00:00:00.000Z');
});

test('F5 历史修复：加载快照时压缩重复 redelivered 并回写', () => {
  const dir = makeTempDir('linkhub-repo-');
  const file = join(dir, 'state.json');
  const now = new Date().toISOString();
  const msg = { ...message('trace-bloated'), ownerId: 'owner-x', externalId: 'om_x' };
  const entries = [
    { traceId: 'trace-bloated', platform: Platform.FEISHU, status: MsgStatus.RECEIVED, event: 'received', at: now },
    ...Array.from({ length: 2906 }, () => ({
      traceId: 'trace-bloated', platform: Platform.FEISHU, status: MsgStatus.RECEIVED,
      event: 'redelivered', detail: '平台重复推送，幂等忽略', at: now,
    })),
    { traceId: 'trace-bloated', platform: Platform.FEISHU, status: MsgStatus.RECEIVED, event: 'intent', at: now },
  ];
  const snapshot = {
    version: 1,
    savedAt: now,
    messages: [msg],
    externals: [['feishu:owner-x:om_x', 'trace-bloated']],
    traces: [['trace-bloated', entries]],
    dlq: [],
  };
  writeFileSync(file, JSON.stringify(snapshot), 'utf8');

  try {
    const repo = new InMemoryRepository(file);
    const log = repo.getLoopLog('trace-bloated');
    assert.equal(log.filter((e) => e.event === 'redelivered').length, 1, '重复 redelivered 应压缩为 1 条');
    assert.equal(log.length, 3, 'received / 1 条 redelivered / intent 均应保留');
    assert.ok(repo.get('trace-bloated'), '消息本体不受影响');

    // 压缩结果已回写快照：不再包含 2906 条重复
    const rewritten = JSON.parse(readFileSync(file, 'utf8'));
    const rewrittenLog = rewritten.traces[0][1];
    assert.equal(rewrittenLog.filter((e: { event: string }) => e.event === 'redelivered').length, 1);
    assert.ok(readFileSync(file, 'utf8').length < JSON.stringify(snapshot).length, '落盘文件应小于压缩前');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
