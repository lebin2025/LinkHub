/**
 * 账号页按「当前登录用户」显示飞书身份。
 *
 * 多账号场景下，如果账号页永远显示机器主人那一份状态，第二个用户会看到
 * 「本人已连接」——他既没有授权过，也发不出消息，但界面告诉他一切正常。
 * 这比不显示更糟：它会让人以为问题出在别处。
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Platform } from '@unimsg/shared';
import { config } from '../config';
import { resolveIdentity } from './identity';
import { listAccounts } from './account';
import { feishuTokenFileFor, resetFeishuUserAuthCache } from '../connectors/feishuUserAuth';
import { collectOnboardingDeps } from '../routes/onboarding';
import { makeTempDir } from '../utils/tempDir';

const dirs: string[] = [];
const original = {
  tokenFile: config.feishuAuth.tokenFile,
  policy: config.identity.feishu.policy,
  runtime: { ...config.runtime[Platform.FEISHU] },
};

function tempFile(): string {
  const dir = makeTempDir('linkhub-identity-acct-');
  dirs.push(dir);
  return join(dir, 'feishu-token.json');
}

/** 写一份「当前有效」的令牌（机器主人已授权） */
function writeActiveToken(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const now = Date.now();
  writeFileSync(file, JSON.stringify({
    appId: config.platforms.feishu.appId,
    accessToken: 'u-secret',
    refreshToken: 'r-secret',
    accessExpiresAt: now + 3_600_000,
    refreshExpiresAt: now + 86_400_000,
    authorizedAt: new Date(now).toISOString(),
  }), 'utf8');
}

beforeEach(() => {
  // 真实模式才谈得上「本人身份」
  Object.assign(config.runtime[Platform.FEISHU], { mode: 'real', policy: 'real', configured: true });
  config.identity.feishu.policy = 'auto';
  resetFeishuUserAuthCache();
});

after(() => {
  config.feishuAuth.tokenFile = original.tokenFile;
  config.identity.feishu.policy = original.policy;
  Object.assign(config.runtime[Platform.FEISHU], original.runtime);
  resetFeishuUserAuthCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('默认视图看到主人的授权；账号视图看到自己的（未授权 → 不显示已连接）', () => {
  const legacy = tempFile();
  config.feishuAuth.tokenFile = legacy;
  writeActiveToken(legacy);
  resetFeishuUserAuthCache();

  const owner = resolveIdentity(Platform.FEISHU);
  assert.equal(owner.user.state, 'linked', '机器主人应显示已连接');

  const colleague = resolveIdentity(Platform.FEISHU, { accountId: 'acc-colleague' });
  assert.notEqual(colleague.user.state, 'linked', '没授权过的账号不能显示已连接');
  assert.equal(colleague.user.linked, false);
  // 提示要能指导他去授权，而不是让他以为哪里坏了
  assert.ok(colleague.user.hint.length > 0);
});

test('账号自己授权后，账号视图显示已连接（与主人互不影响）', () => {
  const legacy = tempFile();
  config.feishuAuth.tokenFile = legacy;
  writeActiveToken(legacy);
  writeActiveToken(feishuTokenFileFor(legacy, 'acc-colleague'));
  resetFeishuUserAuthCache();

  const colleague = resolveIdentity(Platform.FEISHU, { accountId: 'acc-colleague' });
  assert.equal(colleague.user.state, 'linked');
  // 主人的状态不受影响
  assert.equal(resolveIdentity(Platform.FEISHU).user.state, 'linked');
});

test('listAccounts：普通成员看到的是「自己的飞书 + 不可用的机器级平台」', () => {
  const legacy = tempFile();
  config.feishuAuth.tokenFile = legacy;
  writeActiveToken(legacy);
  resetFeishuUserAuthCache();

  const forOwner = listAccounts();
  const feishuOwner = forOwner.find((a) => a.platform === Platform.FEISHU)!;
  assert.equal(feishuOwner.identity?.user.state, 'linked');
  assert.equal(feishuOwner.usableByViewer, true);

  const forColleague = listAccounts({ accountId: 'acc-colleague' });
  const feishuColleague = forColleague.find((a) => a.platform === Platform.FEISHU)!;
  assert.notEqual(feishuColleague.identity?.user.state, 'linked', '成员没授权就不能显示已连接');

  // 钉钉/微信/邮箱是机器级连接：成员既用不了，也不能显示「已连接本人账号」
  for (const platform of [Platform.DINGTALK, Platform.WECHAT, Platform.MAIL]) {
    const mine = forColleague.find((a) => a.platform === platform)!;
    assert.equal(mine.ownerScope, 'machine');
    assert.equal(mine.usableByViewer, false, `${platform} 不该对成员可用`);
    assert.equal(mine.canSend, false);
    assert.equal(mine.canReceive, false);
    assert.match(mine.reason, /机器主人/);
  }

  // 邮箱账号列表不能把主人的邮箱泄露给成员
  const mailColleague = forColleague.find((a) => a.platform === Platform.MAIL)!;
  assert.deepEqual(mailColleague.accounts ?? [], []);

  // 本人视角下钉钉仍是可用的（主人能用）
  const dingtalkOwner = forOwner.find((a) => a.platform === Platform.DINGTALK)!;
  assert.equal(dingtalkOwner.usableByViewer, true);
});

test('连接账号页（onboarding）也按账号取飞书视图：新账号没授权就不能显示已就绪', async () => {
  const legacy = tempFile();
  config.feishuAuth.tokenFile = legacy;
  writeActiveToken(legacy);
  resetFeishuUserAuthCache();

  const ownerDeps = await collectOnboardingDeps();
  assert.equal(ownerDeps.feishu.view.user.state, 'linked', '主人应显示已连接');

  // 刚注册、从未授权过的账号：必须显示「未连接」，否则用户会以为已经通了
  const newbieDeps = await collectOnboardingDeps({ accountId: 'acc-brand-new' });
  assert.notEqual(newbieDeps.feishu.view.user.state, 'linked');
  assert.equal(newbieDeps.feishu.view.user.linked, false);
});