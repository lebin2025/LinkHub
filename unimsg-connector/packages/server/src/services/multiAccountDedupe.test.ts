/**
 * 多账号去重语义：同一个群消息，每个账号都该在自己的收件箱看到。
 *
 * 背景：多账号部署时，同一条群消息会被**多个**账号的飞书轮询读回来。
 * 幂等键过去只有 (platform, externalId)，第一个入库的账号独占这条消息，
 * 另一个账号读到时被判成「重复推送」直接丢掉——于是两个人在同一个群里，
 * 只有一个人的 LinkHub 能看到那条消息（实测踩到）。
 *
 * 现在幂等键是 (platform, ownerId, externalId)：
 *  - 同一账号重复收到 → 仍是重复（平台重推必须去重）；
 *  - 不同账号收到同一条 → 各存一份（各自的收件箱都能看到）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, type UnifiedMessage } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { MsgStatus } from '@unimsg/shared';

function makeSvc() {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService(), new OcrService(), new RateLimiter(50, 50), () => {},
  );
  svc.setDefaultOwner('owner-1');
  return { repo, svc };
}

/** 造一条「同一个群消息」的入站事件（externalId 相同 = 平台侧同一条） */
function groupMessage(): UnifiedMessage {
  const now = new Date().toISOString();
  return {
    traceId: `t-${Math.random()}`,
    platform: Platform.FEISHU,
    externalId: 'om_group_1',
    sender: { id: 'ou_other', name: '郑友佳-test' },
    conversation: { id: 'oc_group', type: 'group', title: '测试企业 - LinkHub 测试' },
    type: 'text',
    body: '1',
    direction: 'in',
    status: MsgStatus.RECEIVED,
    createdAt: now,
    updatedAt: now,
  } as UnifiedMessage;
}

test('同一账号重复收到同一条：仍然去重（平台重推不会重复入库）', async () => {
  const { svc } = makeSvc();
  const first = await svc.ingestUnified(Platform.FEISHU, groupMessage(), 'account-a');
  const again = await svc.ingestUnified(Platform.FEISHU, groupMessage(), 'account-a');
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
});

test('两个账号收到同一条群消息：各存一份，两个收件箱都能看到', async () => {
  const { svc, repo } = makeSvc();
  const a = await svc.ingestUnified(Platform.FEISHU, groupMessage(), 'account-a');
  const b = await svc.ingestUnified(Platform.FEISHU, groupMessage(), 'account-b');

  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, false, '第二个账号不能被判成重复推送，否则它永远看不到这条消息');
  assert.notEqual(a.message.traceId, b.message.traceId, '两条记录必须各自独立');

  const mine = repo.list({ platform: Platform.FEISHU }).filter((m) => m.externalId === 'om_group_1');
  assert.equal(mine.length, 2);
  assert.deepEqual(mine.map((m) => m.ownerId).sort(), ['account-a', 'account-b']);
});

test('没传归属时落到机器主人：与旧行为一致，不会因为加了一段键而丢消息', async () => {
  const { svc } = makeSvc();
  const r = await svc.ingestUnified(Platform.FEISHU, groupMessage());
  assert.equal(r.duplicate, false);
  assert.equal(r.message.ownerId, 'owner-1');
  const again = await svc.ingestUnified(Platform.FEISHU, groupMessage());
  assert.equal(again.duplicate, true, '同一条无主消息仍然只能入库一次');
});