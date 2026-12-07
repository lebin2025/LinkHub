/**
 * 多账号发送：谁的消息用谁的平台授权。
 *
 * 这是「每个人用自己的飞书号收发」的最后一段线：令牌已经按账号落盘，
 * 但如果发送时仍然只读默认槽位，第二个用户发出的消息会变成机器主人的身份——
 * 在飞书那边看起来就是「你替他发了言」，属于严重错误。
 *
 * 这里钉死三条口径：
 *  1. 机器主人 / 无归属 → 默认槽位（undefined，沿用旧令牌文件，零迁移）；
 *  2. 其他账号 → 自己的槽位（传自己的 ownerId）；
 *  3. 归属必须在 compose 时就写进消息，不能等事后 assignOwner（那时已经发完了）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, type PlatformConnector, type UnifiedMessage, type SendOptions } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { config, forceMode } from '../config';

const wait = (ms = 120) => new Promise((r) => setTimeout(r, ms));

interface Captured {
  msg: UnifiedMessage;
  opts?: SendOptions;
}

/** 记录「发送时服务层传了哪个授权槽位」的假连接器 */
function makeSvc(captured: Captured[]) {
  const repo = new InMemoryRepository();
  const feishu: PlatformConnector = {
    verify: () => true,
    receive: () => { throw new Error('unused'); },
    convert: () => ({}),
    send: async (msg, _attachments, opts) => {
      captured.push({ msg, ...(opts ? { opts } : {}) });
      return { ok: true, mode: 'mock' } as never;
    },
  };
  const connectors = {
    [Platform.FEISHU]: feishu,
    [Platform.DINGTALK]: feishu,
    [Platform.MAIL]: feishu,
    [Platform.WECHAT]: feishu,
  } as Record<Platform, PlatformConnector>;
  const svc = new MessageService(
    repo, connectors, new LlmService(), new OcrService(), new RateLimiter(50, 50), () => {},
  );
  return { repo, svc };
}

const MODES = Object.values(Platform).map((p) => [p, { ...config.runtime[p] }] as const);

function withMockModes(): () => void {
  for (const p of Object.values(Platform)) forceMode(p, 'mock');
  return () => {
    for (const [p, rt] of MODES) config.runtime[p] = rt;
  };
}

test('机器主人发消息：走默认槽位（不传 tokenAccount）', async () => {
  const restore = withMockModes();
  const captured: Captured[] = [];
  try {
    const { svc } = makeSvc(captured);
    svc.setDefaultOwner('user-owner');

    await svc.compose(
      { platform: Platform.FEISHU, conversationId: 'oc_x', text: '主人发的' },
      { ownerId: 'user-owner' },
    );
    await wait();

    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.opts?.tokenAccount, undefined, '机器主人必须沿用默认槽位');
    assert.equal(captured[0]!.msg.ownerId, 'user-owner');
  } finally {
    restore();
  }
});

test('其他账号发消息：tokenAccount = 自己的账号，不会冒用主人的授权', async () => {
  const restore = withMockModes();
  const captured: Captured[] = [];
  try {
    const { svc } = makeSvc(captured);
    svc.setDefaultOwner('user-owner');

    await svc.compose(
      { platform: Platform.FEISHU, conversationId: 'oc_x', text: '同事发的' },
      { ownerId: 'user-colleague' },
    );
    await wait();

    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.opts?.tokenAccount, 'user-colleague');
    assert.equal(captured[0]!.msg.ownerId, 'user-colleague');
  } finally {
    restore();
  }
});

test('无归属（部署令牌 / 演示）：仍走默认槽位，不凭空造账号槽位', async () => {
  const restore = withMockModes();
  const captured: Captured[] = [];
  try {
    const { svc } = makeSvc(captured);
    svc.setDefaultOwner('user-owner');

    await svc.compose({ platform: Platform.FEISHU, conversationId: 'oc_x', text: '匿名' });
    await wait();

    assert.equal(captured[0]!.opts?.tokenAccount, undefined);
    assert.equal(captured[0]!.msg.ownerId, undefined);
  } finally {
    restore();
  }
});

test('归属在 compose 返回时就已落库（而不是发送完成后才补）', async () => {
  const restore = withMockModes();
  const captured: Captured[] = [];
  try {
    const { svc, repo } = makeSvc(captured);
    svc.setDefaultOwner('user-owner');

    const ack = await svc.compose(
      { platform: Platform.FEISHU, conversationId: 'oc_x', text: '立即归属' },
      { ownerId: 'user-colleague' },
    );
    // 不等待异步发送，立刻检查：归属必须已经在消息上
    assert.equal(repo.get(ack.taskId)?.ownerId, 'user-colleague');
  } finally {
    restore();
  }
});