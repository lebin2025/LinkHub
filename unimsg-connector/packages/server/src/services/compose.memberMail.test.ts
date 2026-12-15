/**
 * 多账号（P0-1 邮箱账号级）：成员只能用自己名下的邮箱主动发送。
 * 主人/机器级(.env)邮箱不能被成员冒用；成员没有自己的邮箱时给出可操作中文提示。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { config, type MailAccount } from '../config';

function acct(key: string, address: string, ownerId?: string): MailAccount {
  return {
    key, label: key, address, authCode: 'code', provider: 'qq',
    imapHost: 'imap.qq.com', imapPort: 993, imapSecure: true,
    smtpHost: 'smtp.qq.com', smtpPort: 465, smtpSecure: true,
    folders: ['INBOX'],
    ...(ownerId ? { ownerId } : {}),
  };
}

function makeSvc() {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  return { repo, svc };
}

test('成员不能用主人/机器级邮箱主动发送；用自己名下的邮箱可以发送且归属正确', async () => {
  const saved = [...config.mail.accounts];
  config.mail.accounts.splice(0, config.mail.accounts.length,
    acct('envbox', 'env@qq.com'),                 // .env 机器级（无 ownerId）
    acct('ownerbox', 'owner@qq.com', 'owner-1'),  // 主人私有
    acct('memberbox', 'member@qq.com', 'member-1'), // 成员自己的
  );
  try {
    const { repo, svc } = makeSvc();
    svc.setDefaultOwner('owner-1');

    // 1) 成员冒用主人邮箱 → 拒绝
    await assert.rejects(
      () => svc.compose({ platform: Platform.MAIL, mailAccount: 'ownerbox', conversationId: 'x@qq.com', text: 'hi' }, { ownerId: 'member-1' }),
      /不属于当前登录账号/,
    );
    // 2) 成员冒用机器级 .env 邮箱 → 拒绝
    await assert.rejects(
      () => svc.compose({ platform: Platform.MAIL, mailAccount: 'envbox', conversationId: 'x@qq.com', text: 'hi' }, { ownerId: 'member-1' }),
      /不属于当前登录账号/,
    );
    // 3) 成员不指定账号：自动选用自己的邮箱（不能回落到 config 里第一个主人账号）
    const ack = await svc.compose(
      { platform: Platform.MAIL, conversationId: 'friend@qq.com', text: '成员用自己邮箱发信' },
      { ownerId: 'member-1' },
    );
    assert.equal(ack.message.mailMeta?.account, 'memberbox', '必须用成员自己的邮箱发件');
    assert.equal(ack.message.ownerId, 'member-1');
    assert.equal(repo.get(ack.taskId)?.externalId.startsWith('memberbox:compose:'), true);

    // 4) 主人仍可用机器级 / 自己邮箱
    const ownerAck = await svc.compose(
      { platform: Platform.MAIL, mailAccount: 'envbox', conversationId: 'x@qq.com', text: '主人发信' },
      { ownerId: 'owner-1' },
    );
    assert.equal(ownerAck.message.mailMeta?.account, 'envbox');

    // 5) 没加任何邮箱的成员 → 明确中文提示
    await assert.rejects(
      () => svc.compose({ platform: Platform.MAIL, conversationId: 'x@qq.com', text: 'hi' }, { ownerId: 'member-2' }),
      /还没有可用的邮箱账号/,
    );
  } finally {
    config.mail.accounts.splice(0, config.mail.accounts.length, ...saved);
  }
});
