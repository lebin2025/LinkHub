/**
 * FEISHU_USER_GROUP_SCOPE：飞书本人身份下「群聊收哪些消息」。
 *
 * 这条配置直接决定赛题层次 2 的验证能不能过——老师的口径是
 * 「把杨老师拉进群，能看到杨老师说话」，而群里正常发言通常不带 @。
 * 所以三件事必须钉死：默认不改变既有口径、all 能开、写错回退到安全的 mention。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeishuGroupScope, resolveIdentityConfig } from './runtime';

test('解析：默认 mention，不写这个变量不产生告警', () => {
  const warnings: string[] = [];
  assert.equal(parseFeishuGroupScope(undefined, warnings), 'mention');
  assert.equal(parseFeishuGroupScope('', warnings), 'mention');
  assert.deepEqual(warnings, []);
});

test('解析：all 及其常见写法都归一为 all（大小写/空白容忍）', () => {
  for (const raw of ['all', 'ALL', ' all ', 'all-group', 'group']) {
    assert.equal(parseFeishuGroupScope(raw), 'all', `${raw} 应归一为 all`);
  }
});

test('解析：mention 的等价写法保持 mention', () => {
  for (const raw of ['mention', 'at', 'at-me', 'AT']) {
    assert.equal(parseFeishuGroupScope(raw), 'mention', `${raw} 应归一为 mention`);
  }
});

test('解析：非法值回退 mention 并给出可操作告警（绝不能变成「什么都收」）', () => {
  const warnings: string[] = [];
  assert.equal(parseFeishuGroupScope('everything', warnings), 'mention');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /FEISHU_USER_GROUP_SCOPE=everything 不是合法值/);
  assert.match(warnings[0]!, /mention\/all/);
});

test('接入身份配置：groupScope 落在 feishu 段，默认 mention', () => {
  assert.equal(resolveIdentityConfig({}, []).feishu.groupScope, 'mention');
  assert.equal(
    resolveIdentityConfig({ FEISHU_USER_GROUP_SCOPE: 'all' }, []).feishu.groupScope,
    'all',
  );
});