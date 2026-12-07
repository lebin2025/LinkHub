/**
 * 回声登记必须按账号隔离。
 *
 * 曾经用一张全局表：A 账号在 LinkHub 里发消息 → 登记 message_id →
 * B 账号的轮询读到同一条 → 也命中登记表 → 被判成回声丢掉。
 * 结果就是「两个账号互相看不到对方在 LinkHub 里发的内容」。
 *
 * 正确语义：只有「发出这条消息的那个账号」认它为回声；别的账号要把它当新消息收。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSelfEcho,
  rememberOutboundMessageId,
  resetFeishuEchoRegistry,
} from './feishu';

const polled = (id: string) => ({ message_id: id, msg_type: 'text' });

beforeEach(() => {
  resetFeishuEchoRegistry();
});

test('默认槽位发出的消息：默认槽位的轮询认作回声', () => {
  rememberOutboundMessageId('om_1', undefined);
  assert.equal(isSelfEcho(polled('om_1'), undefined), true);
});

test('别的账号读到同一条：不算回声，必须入库', () => {
  rememberOutboundMessageId('om_1', 'acc-a');
  assert.equal(isSelfEcho(polled('om_1'), 'acc-a'), true, '同一账号要认');
  assert.equal(isSelfEcho(polled('om_1'), 'acc-b'), false, '另一个账号不能把它的消息当回声丢掉');
  assert.equal(isSelfEcho(polled('om_1'), undefined), false);
});

test('未登记过的消息（例如手机发的）：任何账号都不算回声', () => {
  assert.equal(isSelfEcho(polled('om_phone'), 'acc-a'), false);
  assert.equal(isSelfEcho(polled('om_phone'), undefined), false);
});