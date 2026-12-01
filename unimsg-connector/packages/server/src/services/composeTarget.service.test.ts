/**
 * 主动发送「按人投递」的落库契约（层次 3）。
 *
 * 这是最容易出错、又最不容易被单测发现的一段：目标人 ID 进了消息记录以后，
 *  - conversation.id 必须等于这个人的 ID（会话列表按它归并，否则每发一次多一个空会话）；
 *  - conversation.type 必须是 p2p（否则群聊视图里会多出一个人）；
 *  - 顶层 targetUserId 必须保留（适配器靠它决定 open_id / --user，而不是当会话 ID 用）。
 *
 * 全程 mock 模式：不联网、不调用任何真实平台。
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from '@unimsg/shared';
import { config } from '../config';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';

const originalRuntime = {
  feishu: { ...config.runtime[Platform.FEISHU] },
  dingtalk: { ...config.runtime[Platform.DINGTALK] },
};

beforeEach(() => {
  // 强制 mock：本机 .env 里可能配着真实飞书/钉钉凭据，单测绝不能外呼
  config.runtime[Platform.FEISHU] = { ...originalRuntime.feishu, mode: 'mock', policy: 'mock' };
  config.runtime[Platform.DINGTALK] = { ...originalRuntime.dingtalk, mode: 'mock', policy: 'mock' };
});

after(() => {
  config.runtime[Platform.FEISHU] = originalRuntime.feishu;
  config.runtime[Platform.DINGTALK] = originalRuntime.dingtalk;
});

function makeSvc(): MessageService {
  return new MessageService(
    new InMemoryRepository(), connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
}

test('飞书：给 open_id 发消息 → 会话按人归并，标为单聊，并保留 targetUserId', async () => {
  const svc = makeSvc();
  const ack = await svc.compose({
    platform: Platform.FEISHU,
    targetUserId: 'ou_test_person',
    conversationTitle: '杨老师',
    text: '杨老师好，这是 LinkHub 发的第一条消息',
  });

  const m = ack.message;
  assert.equal(m.conversation?.id, 'ou_test_person');
  assert.equal(m.conversation?.type, 'p2p');
  assert.equal(m.conversation?.title, '杨老师');
  assert.equal(m.targetUserId, 'ou_test_person');
  // 这条是我们发出的，不是收到的新来信
  assert.equal(m.direction, 'out');
});

test('钉钉：给 userId 发消息 → 同样按人归并，不复用「最近一条会话」', async () => {
  const svc = makeSvc();

  // 先制造一条无关的已有会话，验证不会被「最近会话」抢走
  await svc.compose({ platform: Platform.DINGTALK, conversationId: 'cid_unrelated', text: '先发到别的会话' });

  const ack = await svc.compose({
    platform: Platform.DINGTALK,
    targetUserId: 'dt_user_42',
    conversationTitle: '杨老师',
    text: '从通讯录发起',
  });

  assert.equal(ack.message.conversation?.id, 'dt_user_42');
  assert.equal(ack.message.targetUserId, 'dt_user_42');
});