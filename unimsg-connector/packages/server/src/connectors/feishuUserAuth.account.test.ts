/**
 * 飞书令牌的账号隔离（产品化的地基）。
 *
 * 以前整个进程只有一个令牌文件，等价于「一台机器只能是一个飞书用户」——
 * 多用户产品从存储层就不成立。这里钉死三条：
 *  1. 默认槽位仍用旧路径（存量部署零迁移）；
 *  2. 其它账号各写各的目录，互不覆盖；
 *  3. 账号 ID 会被当成目录名，必须白名单化（挡住 `../` 这类穿越）。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { makeTempDir } from '../utils/tempDir';
import {
  FeishuUserAuth,
  feishuTokenFileFor,
  feishuUserAuthFor,
  feishuUserStateFileFor,
  resetFeishuUserAuthCache,
  type FeishuUserAuthOptions,
} from './feishuUserAuth';

const dirs: string[] = [];
function tempFile(name = 'token.json'): string {
  const dir = makeTempDir('linkhub-feishu-acct-');
  dirs.push(dir);
  return join(dir, name);
}

after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetFeishuUserAuthCache();
});

test('默认槽位：不传账号 → 沿用旧路径，存量部署零迁移', () => {
  const legacy = tempFile();
  assert.equal(feishuTokenFileFor(legacy, undefined), legacy);
});

test('接收水位也按账号隔离：和令牌分开存，重新授权不丢已读进度', () => {
  const legacyState = tempFile('state.json');
  assert.equal(feishuUserStateFileFor(legacyState, undefined), legacyState);
  const a = feishuUserStateFileFor(legacyState, 'acc-a');
  assert.equal(a, join(dirname(legacyState), 'feishu-user-state', 'acc-a.json'));
  assert.notEqual(a, feishuTokenFileFor(legacyState, 'acc-a'), '水位与令牌不能是同一个文件');
  assert.notEqual(a, feishuUserStateFileFor(legacyState, 'acc-b'));
});

test('账号槽位：每个账号一个目录，互不覆盖', () => {
  const legacy = tempFile();
  const a = feishuTokenFileFor(legacy, 'acc-a');
  const b = feishuTokenFileFor(legacy, 'acc-b');
  assert.notEqual(a, b);
  assert.equal(a, join(dirname(legacy), 'feishu-users', 'acc-a', 'token.json'));
  assert.equal(basename(b), 'token.json');
  // 账号目录在旧文件所在目录之下，随 DATA_DIR 一起持久化
  assert.ok(a.startsWith(dirname(legacy)));
});

test('账号 ID 白名单化：挡住路径穿越与超长名', () => {
  const legacy = tempFile();
  const evil = feishuTokenFileFor(legacy, '../../etc/passwd');
  const root = join(dirname(legacy), 'feishu-users');
  assert.ok(evil.startsWith(root), `穿越路径必须被限制在账号目录内，实际：${evil}`);
  assert.ok(!evil.includes('..'), '清洗后不允许残留 ..');
  assert.equal(basename(evil), 'token.json');

  const long = feishuTokenFileFor(legacy, 'x'.repeat(200));
  assert.ok(basename(dirname(long)).length <= 64, '目录名要做长度限制');
});

test('两个账号的授权各自落盘，状态互不影响（不联网，注入 fetch）', async () => {
  const FIXED = 1_700_000_000_000;
  const fakeFetch = async () => new Response(JSON.stringify({
    code: 0,
    data: {
      access_token: 'u-token',
      refresh_token: 'u-refresh',
      expires_in: 7200,
      refresh_token_expires_in: 2_592_000,
      scope: 'im:message',
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const make = (accountId: string): FeishuUserAuth => {
    const legacy = tempFile(`base-${accountId}.json`);
    const opts: FeishuUserAuthOptions = {
      appId: 'cli_test',
      appSecret: 'secret',
      accountsBaseUrl: 'https://open.feishu.cn',
      tokenFile: feishuTokenFileFor(legacy, accountId),
      redirectUri: 'http://127.0.0.1:3001/api/feishu/oauth/callback',
      scopes: ['im:message'],
      sendAs: 'auto',
      now: () => FIXED,
      fetchImpl: fakeFetch as unknown as typeof fetch,
    };
    return new FeishuUserAuth(opts);
  };

  const a = make('acc-a');
  const b = make('acc-b');
  // 授权前都是「未连接」
  assert.equal(a.status().state, 'none');
  assert.equal(b.status().state, 'none');

  await a.exchange('code-a');
  assert.equal(a.status().state, 'active');
  assert.equal(b.status().state, 'none', 'A 授权不能把 B 也变成已连接');
  assert.ok(existsSync(a.tokenFile));

  await b.exchange('code-b');
  assert.equal(b.status().state, 'active');
  assert.notEqual(a.tokenFile, b.tokenFile);
  assert.ok(!a.tokenFile.includes(basename(dirname(b.tokenFile))), '两个账号的文件必须不同');
});

test('工厂：同一账号复用实例，不同账号互不串台', () => {
  resetFeishuUserAuthCache();
  const a1 = feishuUserAuthFor('acc-a');
  const a2 = feishuUserAuthFor('acc-a');
  const b = feishuUserAuthFor('acc-b');
  const owner = feishuUserAuthFor();
  assert.equal(a1, a2, '同一账号应复用同一个实例（共享刷新单飞）');
  assert.notEqual(a1, b);
  assert.notEqual(a1.tokenFile, b.tokenFile);
  assert.notEqual(owner.tokenFile, a1.tokenFile, '默认槽位与账号槽位必须是不同文件');
});