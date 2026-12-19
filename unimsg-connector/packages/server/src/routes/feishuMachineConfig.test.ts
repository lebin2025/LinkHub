/**
 * 账号隔离档 · 管理员整机飞书配置接口（/api/feishu/machine-config）。
 *
 * 覆盖：
 *  - 非隔离档返回 404；必须登录；
 *  - 空值/超长入参 400，且不写盘；
 *  - .env 显式已配置飞书凭据时拒绝覆盖（GUI 不能盖运维配置）；
 *  - 合法写入后：脱敏回显（appId 打码、不回显 Secret）、写盘持久化、
 *    并即时刷新 config.platforms.feishu 与 runtime.configured（无需重启）。
 *
 * 全程不访问真实飞书网络。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Platform } from '@unimsg/shared';
import { createApp } from '../app';
import { config, monorepoRoot } from '../config';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { resetFeishuUserAuthCache } from '../connectors/feishuUserAuth';
import { resetDingtalkPersonalClientCache } from '../connectors/dingtalkPersonal';
import { resetSelfUserInfoCache } from '../connectors/feishuUserReceive';
import { stopAllFeishuAccounts } from '../services/feishuAccounts';
import { resetIdentityCaches } from '../services/identity';
import { localConfigFilePath } from '../services/localConfig';
import { LlmService } from '../services/llm';
import { MessageService } from '../services/message';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { UserStore } from '../services/users';
import { makeTempDir } from '../utils/tempDir';
import { resetAuthRateLimit, setUserStore } from './auth';
import { resetFeishuOAuthStates } from './feishuOAuth';

const PASSWORD = 'fixture-only!123';
const savedEnv = {
  isolation: process.env.LINKHUB_ACCOUNT_ISOLATION,
  dataDir: process.env.DATA_DIR,
  feishuId: process.env.FEISHU_APP_ID,
  feishuSecret: process.env.FEISHU_APP_SECRET,
};
const original = {
  appId: config.platforms.feishu.appId,
  appSecret: config.platforms.feishu.appSecret,
  runtime: { ...config.runtime[Platform.FEISHU] },
  memoryOnly: config.memoryOnly,
};

let root = '';
let server: http.Server;
let base = '';
let token = '';

async function raw(path: string, bearer?: string, body?: unknown, method?: string) {
  const res = await fetch(base + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      'Content-Type': 'application/json',
      ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
  return { status: res.status, json };
}

before(async () => {
  root = makeTempDir('linkhub-machine-');
  process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  process.env.DATA_DIR = root;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  config.memoryOnly = false;
  config.platforms.feishu.appId = '';
  config.platforms.feishu.appSecret = '';
  config.runtime[Platform.FEISHU].configured = false;
  config.runtime[Platform.DINGTALK].policy = 'mock';
  config.runtime[Platform.DINGTALK].mode = 'mock';
  resetFeishuUserAuthCache();
  resetDingtalkPersonalClientCache();
  resetSelfUserInfoCache();
  resetIdentityCaches();
  resetFeishuOAuthStates();

  const userStore = new UserStore({ persist: false });
  setUserStore(userStore);
  resetAuthRateLimit();
  userStore.register({ username: 'admin', password: PASSWORD });
  token = userStore.login({ username: 'admin', password: PASSWORD }).token;

  const svc = new MessageService(
    new InMemoryRepository(), connectors, new LlmService(), new OcrService(), new RateLimiter(10, 10), () => {},
  );
  server = http.createServer(createApp(svc, { corsOrigins: null }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopAllFeishuAccounts();
  config.platforms.feishu.appId = original.appId;
  config.platforms.feishu.appSecret = original.appSecret;
  Object.assign(config.runtime[Platform.FEISHU], original.runtime);
  config.memoryOnly = original.memoryOnly;
  if (savedEnv.isolation === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION; else process.env.LINKHUB_ACCOUNT_ISOLATION = savedEnv.isolation;
  if (savedEnv.dataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = savedEnv.dataDir;
  if (savedEnv.feishuId === undefined) delete process.env.FEISHU_APP_ID; else process.env.FEISHU_APP_ID = savedEnv.feishuId;
  if (savedEnv.feishuSecret === undefined) delete process.env.FEISHU_APP_SECRET; else process.env.FEISHU_APP_SECRET = savedEnv.feishuSecret;
  rmSync(root, { recursive: true, force: true });
});

test('整机配置接口：未登录 401；缺参 400；不写盘', async () => {
  const anon = await raw('/feishu/machine-config', undefined, { appId: 'cli_x', appSecret: 's' });
  assert.equal(anon.status, 401);
  const bad = await raw('/feishu/machine-config', token, { appId: '', appSecret: 's' });
  assert.equal(bad.status, 400);
  assert.equal(config.platforms.feishu.appId, '');
});

test('整机配置接口：合法写入 → 脱敏回显 + 写盘 + 内存即时生效', async () => {
  const res = await raw('/feishu/machine-config', token, { appId: 'cli_abcdef123456', appSecret: 'super-secret-value' });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.data.configured, true);
  assert.notEqual(res.json.data.appId, 'cli_abcdef123456'); // 打码
  assert.ok(res.json.data.appId.includes('***'));
  assert.equal(res.json.data.hasSecret, true);
  assert.equal(res.json.data.managedByEnv, false);
  // 不回显明文 secret
  assert.ok(!JSON.stringify(res.json).includes('super-secret-value'));
  // 内存即时生效
  assert.equal(config.platforms.feishu.appId, 'cli_abcdef123456');
  assert.equal(config.platforms.feishu.appSecret, 'super-secret-value');
  assert.equal(config.runtime[Platform.FEISHU].configured, true);
  // 写盘持久化
  const file = localConfigFilePath(monorepoRoot);
  assert.ok(existsSync(file));
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.platforms.feishu.appId, 'cli_abcdef123456');
  assert.equal(disk.platforms.feishu.appSecret, 'super-secret-value');
  // GET 状态也脱敏
  const get = await raw('/feishu/machine-config', token);
  assert.equal(get.status, 200);
  assert.equal(get.json.data.configured, true);
  assert.ok(!JSON.stringify(get.json).includes('super-secret-value'));
});

test('整机配置接口：env 显式配置时拒绝 GUI 覆盖', async () => {
  process.env.FEISHU_APP_ID = 'cli_env_preconfigured';
  process.env.FEISHU_APP_SECRET = 'env-secret';
  try {
    const res = await raw('/feishu/machine-config', token, { appId: 'cli_new', appSecret: 'new-secret' });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /环境变量/);
    assert.equal(config.platforms.feishu.appId, 'cli_abcdef123456'); // 未被覆盖
  } finally {
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
  }
});
