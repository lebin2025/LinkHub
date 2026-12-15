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


test('DLQ：历史死信里的原始英文报错在列表转成中文摘要；同 traceId 重复失败只保留一条死信', async () => {
  const repo = new InMemoryRepository();
  const now = new Date().toISOString();
  const raw = 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id HTTP 400: {"code":230001,"msg":"invalid receive_id","error":{"log_id":"x"}}';
  repo.pushDlq({ id: 't-dup', platform: Platform.FEISHU, payload: { traceId: 't-dup' }, reason: raw, at: now });
  repo.pushDlq({ id: 't-dup', platform: Platform.FEISHU, payload: { traceId: 't-dup' }, reason: raw, at: now + '1' });
  assert.equal(repo.listDlq().length, 1, '同一条消息重复进死信只保留一条');

  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {});
  const app = express();
  app.use('/api', dlqRouter(svc));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const list: any = await (await fetch(`${base}/api/dlq`)).json();
    assert.equal(list.data.total, 1);
    assert.match(list.data.items[0].reason, /飞书拒绝发送/, '列表不应继续显示原始英文报错');
    assert.match(list.data.items[0].reason, /230001/, '应保留错误码便于排查');
    assert.doesNotMatch(list.data.items[0].reason, /open\.feishu\.cn|log_id/, '不应把原始 URL / JSON 直接给用户');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('DLQ 重试：原失败消息存在时原地重试（同 traceId、不新增消息），死信被清空且最终发送成功', async () => {
  const saved = [...config.mail.accounts];
  config.mail.accounts.splice(0, config.mail.accounts.length, acct('memberbox', 'member-1'));
  const repo = new InMemoryRepository();
  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {});
  svc.setDefaultOwner('owner-1');
  const now = new Date().toISOString();
  const msg = {
    traceId: 'trace-fail-inplace',
    platform: Platform.MAIL,
    externalId: 'mail:INBOX:501',
    sender: { id: 'friend@qq.com', name: '朋友' },
    conversation: { id: 'friend@qq.com', type: 'p2p' as const },
    type: 'text' as const,
    body: '原正文',
    reply: '重试正文',
    status: MsgStatus.FAILED,
    failureReason: '旧失败',
    direction: 'in' as const,
    ownerId: 'member-1',
    mailMeta: { account: 'memberbox', inReplyTo: '', subject: '原正文' },
    createdAt: now,
    updatedAt: now,
  };
  repo.save(msg as never);
  repo.pushDlq({
    id: msg.traceId,
    platform: Platform.MAIL,
    payload: msg as never,
    reason: '旧失败',
    at: now,
    ownerId: 'member-1',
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
    const retry = await fetch(`${base}/api/dlq/${msg.traceId}/retry`, {
      method: 'POST',
      headers: { 'x-test-user': 'member-1' },
    });
    assert.equal(retry.status, 202, await retry.clone().text());
    const body: any = await retry.json();
    assert.equal(body.data.traceId, msg.traceId, '原地重试复用同一条消息与 traceId，不新增记录');
    assert.equal(repo.list().length, 1, '收件箱里不应出现一失败一成功两条重复消息');
    assert.equal(repo.listDlq().length, 0, '重试入队后死信应被清除');

    // 等异步发送完成：最终状态应成功，且死信不会再次出现
    for (let i = 0; i < 80; i += 1) {
      const cur = repo.get(msg.traceId);
      if (cur?.status === MsgStatus.SYNCED || cur?.status === MsgStatus.SENT) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const after = repo.get(msg.traceId)!;
    assert.equal(after.ownerId, 'member-1', '归属不变');
    assert.equal(after.reply, '重试正文');
    assert.ok([MsgStatus.SENT, MsgStatus.SYNCED].includes(after.status), `重试应成功，实际=${after.status}`);
    assert.equal(after.failureReason, undefined, '重试成功后旧失败原因应清掉');
    assert.equal(repo.listDlq().length, 0, '成功后死信队列保持为空');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    config.mail.accounts.splice(0, config.mail.accounts.length, ...saved);
  }
});
