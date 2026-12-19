import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Platform } from '@unimsg/shared';
import { createApp } from '../app';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { MessageService } from '../services/message';
import { LlmService } from '../services/llm';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { UserStore } from '../services/users';
import { setUserStore } from './auth';
import { makeTempDir } from '../utils/tempDir';
import { usableIsolatedMail } from '../services/isolatedMailAccounts';
import type { MailAccountInput } from '../config/runtime';
import { config } from '../config';

test('same HTTP server: two self-provisioned mail accounts, distinct scoped messages and send identity; no cross-tenant access', async () => {
  const original = {
    LINKHUB_ACCOUNT_ISOLATION: process.env.LINKHUB_ACCOUNT_ISOLATION,
    DATA_DIR: process.env.DATA_DIR,
    mailEnabled: config.mail.enabled,
    mailEnabledExplicit: config.mail.enabledExplicit,
    memoryOnly: config.memoryOnly,
  };
  process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  process.env.DATA_DIR = makeTempDir('linkhub-account-iso-');
  config.memoryOnly = false;
  config.mail.enabled = true;
  config.mail.enabledExplicit = true;
  const users = new UserStore({ persist: false });
  setUserStore(users);
  const saves: MailAccountInput[] = [];
  const sent: Array<{ owner?: string; from?: string; to?: string }> = [];
  const svc = new MessageService(new InMemoryRepository(), {
    ...connectors,
    [Platform.MAIL]: {
      ...connectors[Platform.MAIL],
      send: async (message) => {
        const sender = usableIsolatedMail(message.ownerId).find((entry) => entry.key === message.mailMeta?.account);
        assert.ok(sender);
        sent.push({ owner: message.ownerId, from: sender.address, to: message.conversation?.id });
        return { ok: true, mode: 'real', platformReply: 'fixture only' };
      },
    },
  }, new LlmService({ mode: 'mock' }), new OcrService(), new RateLimiter(0, 1), () => undefined);
  const app = createApp(svc, {
    corsOrigins: null,
    mailAccounts: { testAccount: async (input) => {
      saves.push(input);
      return { result: { ok: true, provider: 'qq', address: 'm***@qq.com', checkedAt: new Date().toISOString(),
        imap: { ok: true, detail: 'fixture' }, smtp: { ok: true, detail: 'fixture' } } };
    } },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function call(path: string, token?: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch(base + '/api' + path, { method, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() };
  }
  try {
    assert.equal((await call('/mail/accounts', 'dev-token')).status, 401);
    const [a, b] = await Promise.all(['judge-a', 'judge-b'].map(async (username) => {
      const registered = await call('/auth/register', undefined, { username, password: 'fixture-only!123' });
      assert.equal(registered.status, 201);
      return registered.json.data as { token: string; user: { id: string } };
    }));
    const [saveA, saveB] = await Promise.all([[a, 'mailer-a'], [b, 'mailer-b']].map(async ([reviewer, local]) => {
      const { token } = reviewer as typeof a;
      return call('/mail/accounts', token, { provider: 'qq', key: 'shared', address: local + '@qq.com',
        authCode: 'secret-' + local, imapHost: 'untrusted.invalid', smtpPort: 2525, verify: true });
    }));
    assert.equal(saveA.status, 201);
    assert.equal(saveB.status, 201);
    assert.equal(saves.length, 2);
    assert.ok(saves.every((entry) => !entry.imapHost && !entry.smtpPort));
    const keyA = saveA.json.data.account.key;
    const keyB = saveB.json.data.account.key;
    assert.notEqual(keyA, keyB);
    assert.equal((await call('/mail/accounts', b.token)).json.data.accounts[0].key, keyB);
    assert.doesNotMatch(JSON.stringify(await call('/mail/accounts', b.token)), /secret-mailer|untrusted\.invalid|shared/);
    assert.equal((await call('/mail/accounts/' + keyA, b.token, undefined, 'DELETE')).status, 404);
    assert.equal((await call('/mail/accounts/' + keyA + '/verify', b.token, {})).status, 404);
    assert.equal((await call('/mail/accounts/test', b.token, { provider: 'custom', address: 'test@example.invalid',
      authCode: 'fixture', imapHost: 'untrusted.invalid' })).status, 400);
    assert.equal(saves.length, 2, 'custom endpoints and cross-tenant verification never run a probe');
    // 2026-12-19：隔离档恢复「高级配置」，/api/app-config 允许读写；其余整机接口仍然 403。
    assert.equal((await call('/app-config', b.token, { modes: { mail: 'real' } }, 'PUT')).status, 200);
    // 2026-12-19：隔离档恢复「连接诊断」——/api/doctor 按当前账号返回只读自检结果；其它整机接口仍 403。
    const doctor = await call('/doctor', b.token);
    assert.equal(doctor.status, 200);
    assert.ok(Array.isArray(doctor.json.data.checks) && doctor.json.data.checks.length > 0);
    assert.equal((await call('/auto-rules', b.token)).status, 403);
    const mail = (account: string, subject: string) => ({ source: 'imap', folder: 'INBOX', uid: 42, account,
      from: { address: 'sender@example.invalid', name: 'fixture sender' }, subject, text: subject, messageId: '<fixture>' });
    const [aIn, bIn] = await Promise.all([
      svc.ingest(Platform.MAIL, mail(keyA, 'private A'), a.user.id, 'real'),
      svc.ingest(Platform.MAIL, mail(keyB, 'private B'), b.user.id, 'real'),
    ]);
    await assert.rejects(svc.ingest(Platform.MAIL, mail(keyA, 'no owner')), /未指定/);
    assert.equal((await svc.ingest(Platform.MAIL, mail(keyA, 'retry'), a.user.id, 'real')).duplicate, true);
    assert.notEqual(aIn.message.traceId, bIn.message.traceId);
    const bInbox = JSON.stringify(await call('/messages', b.token));
    assert.match(bInbox, /private B/);
    assert.doesNotMatch(bInbox, /private A/);
    assert.equal((await call('/messages/' + aIn.message.traceId, b.token)).status, 404);
    const compose = (token: string, mailAccount: string) => call('/messages/compose', token, {
      platform: 'mail', mailAccount, conversationId: 'fixture-recipient@example.invalid', text: 'fixture',
    });
    assert.notEqual((await compose(b.token, keyA)).status, 202);
    assert.equal(sent.length, 0);
    const [outA, outB] = await Promise.all([compose(a.token, keyA), compose(b.token, keyB)]);
    assert.equal(outA.status, 202);
    assert.equal(outB.status, 202);
    for (let i = 0; i < 100 && sent.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(new Map(sent.map(({ owner, from }) => [owner, from])),
      new Map([[a.user.id, 'mailer-a@qq.com'], [b.user.id, 'mailer-b@qq.com']]));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of ['DATA_DIR', 'LINKHUB_ACCOUNT_ISOLATION'] as const) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    config.memoryOnly = original.memoryOnly;
    config.mail.enabled = original.mailEnabled;
    config.mail.enabledExplicit = original.mailEnabledExplicit;
    setUserStore(new UserStore({ persist: false }));
  }
});
