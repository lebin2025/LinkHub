/**
 * 主动发送：以「通讯录里的人」为目标（层次 3）的入参校验。
 *
 * 这条链路的特殊性：它是**第一个不依赖已有会话**的发送入口。
 * 校验不严会出现两种坏结果——把 userId 当会话 ID 发到错误对象，
 * 或者在不支持按人投递的平台上假装成功。下面每条都对应一个具体失败场景。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from '@unimsg/shared';
import { InvalidOutboundRequest, normalizeCompose } from './outbound';

test('飞书 / 钉钉：给 targetUserId 就可以不传 conversationId', () => {
  const feishu = normalizeCompose({
    platform: Platform.FEISHU,
    targetUserId: 'ou_abc',
    conversationTitle: '杨老师',
    text: '杨老师好',
  });
  assert.equal(feishu.targetUserId, 'ou_abc');
  assert.equal(feishu.conversationId, undefined);
  assert.equal(feishu.conversationTitle, '杨老师');

  const ding = normalizeCompose({ platform: Platform.DINGTALK, targetUserId: 'user-1', text: 'hi' });
  assert.equal(ding.targetUserId, 'user-1');
});

test('邮箱 / 微信：没有「按人投递」语义，显式拒绝而不是悄悄发到某个会话', () => {
  for (const platform of [Platform.MAIL, Platform.WECHAT]) {
    assert.throws(
      () => normalizeCompose({ platform, targetUserId: 'x-1', text: 'hi' }),
      (e: unknown) => e instanceof InvalidOutboundRequest && /仅适用于飞书 \/ 钉钉/.test(e.message),
    );
  }
});

test('targetUserId 必须是字符串、且有长度上限（防脏数据进消息记录）', () => {
  assert.throws(
    () => normalizeCompose({ platform: Platform.FEISHU, targetUserId: 123, text: 'hi' }),
    (e: unknown) => e instanceof InvalidOutboundRequest && /必须是字符串/.test(e.message),
  );
  assert.throws(
    () => normalizeCompose({ platform: Platform.FEISHU, targetUserId: 'x'.repeat(129), text: 'hi' }),
    (e: unknown) => e instanceof InvalidOutboundRequest && /最长 128/.test(e.message),
  );
});

test('空白 targetUserId 视为未提供，不会变成一个空白收件人', () => {
  const req = normalizeCompose({ platform: Platform.FEISHU, targetUserId: '   ', text: 'hi' });
  assert.equal(req.targetUserId, undefined);
});