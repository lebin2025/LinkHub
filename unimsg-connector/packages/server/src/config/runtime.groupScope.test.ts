/**
 * FEISHU_USER_GROUP_SCOPE：飞书本人身份下「群聊收哪些消息」。
 *
 * 默认值是 **all**（收群里全部消息）：这是统一收件箱，用户的心智是
 * 「群里发生的事我能看到」。曾经默认 mention，导致同事在群里说话、LinkHub 一片空白。
 * mention 降级为可选（怕吵的人显式打开）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeishuGroupScope, resolveIdentityConfig } from './runtime';

test('解析：默认 all（统一收件箱要看得见群消息），不写这个变量不产生告警', () => {
  const warnings: string[] = [];
  assert.equal(parseFeishuGroupScope(undefined, warnings), 'all');
  assert.equal(parseFeishuGroupScope('', warnings), 'all');
  assert.deepEqual(warnings, []);
});

test('解析：all 及其常见写法都归一为 all（大小写/空白容忍）', () => {
  for (const raw of ['all', 'ALL', ' all ', 'all-group', 'group']) {
    assert.equal(parseFeishuGroupScope(raw), 'all', `${raw} 应归一为 all`);
  }
});

test('解析：mention 的等价写法归一为 mention（想安静时的显式选择）', () => {
  for (const raw of ['mention', 'at', 'at-me', 'AT']) {
    assert.equal(parseFeishuGroupScope(raw), 'mention', `${raw} 应归一为 mention`);
  }
});

test('解析：非法值回退 all（默认口径），并给出可操作告警', () => {
  const warnings: string[] = [];
  assert.equal(parseFeishuGroupScope('everything', warnings), 'all');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /FEISHU_USER_GROUP_SCOPE=everything 不是合法值/);
});

test('接入身份配置：groupScope 落在 feishu 段，默认 all', () => {
  assert.equal(resolveIdentityConfig({}, []).feishu.groupScope, 'all');
  assert.equal(
    resolveIdentityConfig({ FEISHU_USER_GROUP_SCOPE: 'mention' }, []).feishu.groupScope,
    'mention',
  );
});