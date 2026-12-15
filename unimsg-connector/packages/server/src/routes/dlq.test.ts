/**
 * 死信队列接口（P1-3）：列表（按账号隔离）+ 重试（权限校验、还原 compose、成功后移出死信）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Platform, MsgStatus } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from '../services/llm';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { MessageService } from '../services/message';
import { dlqRouter } from './dlq';
import { config, type MailAccount } from '../config';

function acct(key: string, ownerId?: string): MailAccount {
  return {
    key, label: key, address: `${key}@qq.com`, authCode: 'code', provider: 'qq',
    imapHost: 'imap.qq.com', imapPort: 993, imapSecure: true,
    smtpHost: 'smtp.qq.com', smtpPort: 465, smtpSecure: true, folders: ['INBOX'],
    ...(ownerId ? { ownerId } : {}),
  };
}

test('DLQ：列表成员只见自己的、主人看全部；重试他人死信 403、重试自己死信成功并移出队列', async () => {
  const saved = [...config.mail.accounts];
  config.mail.accounts.splice(0, config.mail.accounts.length, acct('memberbox', 'member-1'));
  const repo = new InMemoryRepository();
  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {});
  svc.setDefaultOwner('owner-1');
  const now = new Date().toISOString();
  repo.pushDlq({
    id: 'trace-dlq-member', platform: Platform.MAIL,
    payload: {
      traceId: 'trace-dlq-member', platform: Platform.MAIL,
      conversation: { id: 'friend@qq.com', type: 'p2p', title: '朋友' },
      reply: '重试正文', body: '重试正文', mailMeta: { account: 'memberbox', inReplyTo: '', subject: '重试正文' },
      ownerId: 'member-1', status: MsgStatus.FAILED,
    },
    reason: '原始错误', at: now, ownerId: 'member-1',
  });
  repo.pushDlq({
    id: 'trace-dlq-legacy', platform: Platform.FEISHU,
    payload: { traceId: 'trace-dlq-legacy', platform: Platform.FEISHU, conversation: { id: 'oc_x' }, reply: '旧失败' },
    reason: '旧错误', at: now,
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.headers['x-test-user'];
    if (typeof id === 'string' && id) (req as unknown as { user?: { id: string } }).user = { id };
    next();
  });
  app.use('/api', dlqRouter(svc));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // 成员只看自己的 1 条
    const memberList: any = await (await fetch(`${base}/api/dlq`, { headers: { 'x-test-user': 'member-1' } })).json();
    assert.equal(memberList.data.total, 1);
    assert.equal(memberList.data.items[0].id, 'trace-dlq-member');
    assert.equal(memberList.data.items[0].preview, '朋友 · 重试正文');

    // 主人看全部 2 条
    const ownerList: any = await (await fetch(`${base}/api/dlq`, { headers: { 'x-test-user': 'owner-1' } })).json();
    assert.equal(ownerList.data.total, 2);

    // 另一个成员重试别人的死信 → 403
    const forbidden = await fetch(`${base}/api/dlq/trace-dlq-member/retry`, { method: 'POST', headers: { 'x-test-user': 'member-2' } });
    assert.equal(forbidden.status, 403);
    assert.equal(repo.listDlq().length, 2, '被拒绝的重试不能改动死信队列');

    // 不存在的条目 → 404
    const missing = await fetch(`${base}/api/dlq/no-such/retry`, { method: 'POST', headers: { 'x-test-user': 'owner-1' } });
    assert.equal(missing.status, 404);

    // 成员重试自己的 → 202，生成新消息并移出死信
    const retry = await fetch(`${base}/api/dlq/trace-dlq-member/retry`, { method: 'POST', headers: { 'x-test-user': 'member-1' } });
    assert.equal(retry.status, 202, await retry.clone().text());
    const retryBody: any = await retry.json();
    assert.ok(retryBody.data.traceId);
    const created = repo.get(retryBody.data.traceId)!;
    assert.equal(created.reply, '重试正文');
    assert.equal(created.conversation?.id, 'friend@qq.com');
    assert.equal(created.ownerId, 'member-1');
    assert.equal(repo.listDlq().some((d) => d.id === 'trace-dlq-member'), false, '重试入队后应从死信移除');
    assert.equal(repo.listDlq().length, 1, '历史无归属那条仍在');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    config.mail.accounts.splice(0, config.mail.accounts.length, ...saved);
  }
});
