import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeSendFailure } from './failureReason';

test('describeSendFailure：飞书原始英文报错压成中文摘要并保留错误码', () => {
  const raw = 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id HTTP 400: {"code":230001,"msg":"Your request contains an invalid request parameter, ext=invalid receive_id","error":{"log_id":"2abc"}}';
  const out = describeSendFailure('feishu', raw);
  assert.match(out, /飞书拒绝发送/);
  assert.match(out, /230001/);
  assert.match(out, /目标会话不存在/);
  assert.doesNotMatch(out, /open\.feishu\.cn|log_id|invalid request parameter/, '不应把原始 URL/英文 JSON 直接给用户');
});

test('describeSendFailure：飞书 token / 限流 / 机器人不在群 映射', () => {
  assert.match(describeSendFailure('feishu', '{"code":99991663,"msg":"invalid access token"}'), /授权已失效|重新授权/);
  assert.match(describeSendFailure('feishu', 'HTTP 429 rate limit'), /限流/);
  const bot = describeSendFailure('feishu', '飞书拒绝发送：机器人不在这个会话里（code 230002）');
  assert.match(bot, /230002/);
  assert.match(bot, /机器人不在该会话/);
});

test('describeSendFailure：邮箱认证/连不上 与 未知中文原因', () => {
  assert.match(describeSendFailure('mail', 'Error: 535 AUTHENTICATIONFAILED'), /邮箱认证失败/);
  assert.match(describeSendFailure('mail', 'connect ECONNREFUSED smtp.qq.com:465'), /连不上邮箱服务器/);
  assert.equal(describeSendFailure('feishu', '缺少目标会话'), '缺少目标会话', '未知的中文原因原样保留');
  assert.match(describeSendFailure('feishu', ''), /未返回原因/);
});
