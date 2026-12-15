/**
 * LinkHub 真实接口验收测试（无 mock / 无桩函数 / 无伪造数据 / 无模拟响应）
 * ============================================================================
 *
 * 做法：
 *   - 数据源：复制本机 `unimsg-connector/data/` 下的真实运行数据
 *     （users.json / linkhub-state.json / mail-accounts.json）到临时目录 `.tmp-acceptance-*`；
 *     真实目录只读，不修改、不写回（after 钩子用 sha256 校验真实文件未被改动）。
 *   - 服务：以真实入口 `packages/server/src/index.ts` 启动独立服务端进程（随机空闲端口、127.0.0.1）；
 *     测试只发真实 HTTP 请求、只断言真实响应与真实数据文件内容。
 *   - 不 import 任何业务模块、不替换任何依赖、不构造接口假响应。
 *   - 第二个“全新空数据目录”的真实服务实例用于验证零账号首启边界（不写入任何种子数据）。
 *
 * 数据前置条件（缺失时 before 钩子会明确失败并说明）：
 *   1. 当前工作副本已运行过真实实例，存在：
 *        unimsg-connector/data/users.json             （至少有 1 个真实账号）
 *        unimsg-connector/data/linkhub-state.json     （至少有 1 条有归属的真实消息）
 *        unimsg-connector/data/mail-accounts.json     （用于邮箱越权边界，缺失时该用例会 skip 说明）
 *   2. unimsg-connector/.env 存在（脚本只检查存在，不读取内容、不修改）；
 *   3. 已执行 `pnpm install`（tsx 等依赖就绪）；Node.js ≥ 20（本机实测 v22）。
 *
 * 环境配置（脚本通过子进程 env 覆盖，不改 .env）：
 *   SERVER_HOST=127.0.0.1 / SERVER_PORT=<随机空闲端口>
 *   DATA_DIR / DATA_FILE / USERS_FILE        → 指向临时数据副本
 *   API_TOKEN=<每次运行随机>                  → 仅用于验证「有账号时部署令牌无效」等边界
 *   MAIL_ENABLED=false、FEISHU_STREAM=false、DINGTALK_STREAM=false、
 *   FEISHU_USER_RECEIVE=off、DINGTALK_USER_RECEIVE=off
 *     → 仅关闭入站轮询/长连接，避免测试期间访问真实邮箱/钉钉或拉起 dws 子进程；
 *       不改变路由、鉴权、仓储或任何被测业务逻辑。
 *   子进程会移除 NODE_TEST_CONTEXT，确保服务以正常模式启动（不是 underTest 的内存/Mock 模式）。
 *
 * 预期验证结果：
 *   - 全部“正常/异常/边界”用例 PASS，进程退出码 0（无 todo）；
 *   - 原 F1/F3/F5 缺陷用例已转正为回归用例。
 *
 * 运行：cd unimsg-connector && pnpm run test:acceptance
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  http,
  makeTempDataDir,
  removeTempDir,
  startRealServer,
  uniqueUsername,
} from './harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const connectorRoot = resolve(__dirname, '..', '..');
const realDataDir = join(connectorRoot, 'data');
const envFile = join(connectorRoot, '.env');

const REQUIRED_DATA = ['users.json', 'linkhub-state.json', 'mail-accounts.json'];
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const ctx = {
  main: null,
  fresh: null,
  tempMain: '',
  tempFresh: '',
  hadMailAccounts: false,
  hashesBefore: {},
  snapshot: null,
  sample: null,
  users: [],
};

before(async () => {
  // ---------- 数据前置条件 ----------
  const missing = REQUIRED_DATA.filter((f) => !existsSync(join(realDataDir, f)));
  if (!existsSync(envFile)) {
    throw new Error(`前置条件缺失：找不到 ${envFile}。请先在真实环境完成一次配置/启动后再运行验收测试。`);
  }
  if (missing.length > 0) {
    throw new Error(
      `前置条件缺失：真实数据目录 ${realDataDir} 缺少 ${missing.join('、')}。\n` +
      '请先在该工作区正常启动过一次真实实例（pnpm --filter @unimsg/server start），' +
      '并确认用的是真实配置的 data/ 目录，再运行 pnpm run test:acceptance。',
    );
  }
  ctx.snapshot = JSON.parse(readFileSync(join(realDataDir, 'linkhub-state.json'), 'utf8'));
  const realUsers = JSON.parse(readFileSync(join(realDataDir, 'users.json'), 'utf8'));
  ctx.users = Array.isArray(realUsers) ? realUsers : (realUsers.users ?? []);
  if (!Array.isArray(ctx.snapshot.messages) || ctx.snapshot.messages.length === 0) {
    throw new Error('前置条件缺失：真实快照 linkhub-state.json 中没有任何消息，无法验证数据隔离。');
  }
  if (ctx.users.length === 0) {
    throw new Error('前置条件缺失：真实 users.json 中没有任何账号（本测试要求“已有账号”的真实部署）。');
  }
  const owned = ctx.snapshot.messages.find((m) => m && m.ownerId && m.traceId);
  if (!owned) {
    throw new Error('前置条件缺失：真实快照中没有带归属（ownerId）的消息，无法验证跨账号读取边界。');
  }
  ctx.sample = { traceId: owned.traceId, platform: owned.platform, ownerId: owned.ownerId };

  // 记录真实文件指纹：after 钩子校验它们未被测试改动
  for (const f of REQUIRED_DATA) ctx.hashesBefore[f] = sha256(join(realDataDir, f));

  // ---------- 临时副本 + 真实服务端 ×2 ----------
  ctx.tempMain = makeTempDataDir(connectorRoot);
  for (const f of REQUIRED_DATA) copyFileSync(join(realDataDir, f), join(ctx.tempMain, f));

  ctx.tempFresh = makeTempDataDir(connectorRoot); // 完全空的数据目录：用于零账号首启边界

  const [main, fresh] = await Promise.all([
    startRealServer({
      connectorRoot,
      dataDir: ctx.tempMain,
      apiToken: `acc-main-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      label: 'real-data',
    }),
    startRealServer({
      connectorRoot,
      dataDir: ctx.tempFresh,
      apiToken: `acc-fresh-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      label: 'fresh-empty',
    }),
  ]);
  ctx.main = main;
  ctx.fresh = fresh;
});

after(async () => {
  try {
    if (ctx.main) await ctx.main.stop();
    if (ctx.fresh) await ctx.fresh.stop();
  } finally {
    // 真实数据只读校验：任何一项变化都意味着测试污染了真实数据，必须显式失败
    for (const f of REQUIRED_DATA) {
      const now = sha256(join(realDataDir, f));
      if (now !== ctx.hashesBefore[f]) {
        throw new Error(`测试污染了真实数据文件：${f} 的 sha256 发生变化（${ctx.hashesBefore[f]} → ${now}）`);
      }
    }
    removeTempDir(ctx.tempMain);
    removeTempDir(ctx.tempFresh);
  }
});

const main = () => ctx.main.base;
let userA = null; // 主测试账号（验证注册/改密/重置/登出全生命周期）
let userB = null; // 第二账号（验证隔离与边界，不改密码）

// ============================================================================
// 一、正常流程
// ============================================================================

test('正常流程-01：匿名健康检查只返回最小状态（不再公开模式/计数/身份/本机文件），且不泄露令牌', async () => {
  const r = await http(main(), 'GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json?.ok, true);
  assert.equal(typeof r.json.ts, 'string');
  // 本机已有账号：匿名请求不应拿到运行模式、计数、身份摘要、死信数或本机文件路径
  for (const key of ['modes', 'identities', 'dlq', 'received', 'sent', 'failed', 'envFile', 'settingsFile', 'wechatBridge']) {
    assert.equal(r.json?.[key], undefined, `匿名健康检查不应暴露 ${key}`);
  }
  assert.equal(r.text.includes(ctx.main.apiToken), false, '健康检查响应不应包含 API_TOKEN');
});

test('正常流程-02：注册新账号 → 返回一次性恢复码与会话 → /auth/me 可用', async () => {
  const uname = uniqueUsername('accept_a');
  const password = 'Accept#2026';
  const r = await http(main(), 'POST', '/api/auth/register', {
    body: { username: uname, password, displayName: '验收账号A' },
  });
  assert.equal(r.status, 201, `注册应返回 201，实际 ${r.status}：${r.text.slice(0, 200)}`);
  assert.equal(r.json?.ok, true);
  assert.equal(r.json.data.user?.username, uname);
  assert.equal(typeof r.json.data.token, 'string');
  assert.ok(r.json.data.token.length >= 32, '会话令牌长度异常');
  assert.equal(typeof r.json.data.recoveryCode, 'string');
  assert.ok(r.json.data.recoveryCode.length >= 8, '恢复码应一次性明文返回');

  userA = { username: uname, password, token: r.json.data.token, recoveryCode: r.json.data.recoveryCode, id: r.json.data.user.id };

  const me = await http(main(), 'GET', '/api/auth/me', { token: userA.token });
  assert.equal(me.status, 200);
  assert.equal(me.json?.data?.user?.username, uname);
  assert.ok((me.json?.data?.sessionCount ?? 0) >= 1);
});

test('正常流程-03：新账号收件箱与真实存量数据隔离——只看到自己的 0 条', async () => {
  const r = await http(main(), 'GET', '/api/messages?limit=200', { token: userA.token });
  assert.equal(r.status, 200);
  assert.equal(r.json?.ok, true);
  assert.ok(Array.isArray(r.json.data));
  // 真实快照里有 100+ 条属于既有账号的消息；新注册账号必须一条都看不到
  assert.ok(ctx.snapshot.messages.length > 0, '前置条件：真实快照应有消息');
  assert.equal(r.json.data.length, 0, `新账号应看不到任何既有消息，实际看到 ${r.json.data.length} 条`);
});

test('正常流程-04：成员看到的平台账号视图如实区分「账号级 / 机器级」', async () => {
  const r = await http(main(), 'GET', '/api/accounts', { token: userA.token });
  assert.equal(r.status, 200);
  assert.equal(r.json?.ok, true);
  assert.equal(r.json.data.length, 4);
  const by = Object.fromEntries(r.json.data.map((a) => [a.platform, a]));
  for (const p of ['feishu', 'dingtalk', 'mail', 'wechat']) {
    assert.ok(by[p], `缺少平台 ${p} 的账号视图`);
    assert.ok(['real', 'mock'].includes(by[p].mode));
    assert.ok(['account', 'machine'].includes(by[p].ownerScope), `${p}.ownerScope 应为 account|machine`);
    assert.equal(typeof by[p].usableByViewer, 'boolean');
  }
  // 机器级连接（钉钉/微信/邮箱）对非主人恒为不可用——与 account.ts 的隔离约定一致
  for (const p of ['dingtalk', 'mail', 'wechat']) {
    assert.equal(by[p].ownerScope, 'machine', `${p} 应为机器级`);
    assert.equal(by[p].usableByViewer, false, `普通成员不应可用机器级连接 ${p}`);
  }
  assert.equal(by.feishu.ownerScope, 'account');
  assert.equal(by.feishu.usableByViewer, true);
});

// ============================================================================
// 二、关键异常场景
// ============================================================================

test('异常-01：未认证/伪造令牌/部署令牌在有账号时一律被拒（401 unauthorized）', async () => {
  const noAuth = await http(main(), 'GET', '/api/messages');
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json?.ok, false);
  assert.equal(noAuth.json?.error, 'unauthorized');

  const fake = await http(main(), 'GET', '/api/messages', { token: 'not-a-real-session-token' });
  assert.equal(fake.status, 401);
  assert.equal(fake.json?.error, 'unauthorized');

  const malformed = await http(main(), 'GET', '/api/messages', { headers: { Authorization: 'Token abc' } });
  assert.equal(malformed.status, 401);

  // 真实账号库非空 → 部署令牌通道必须关闭（loginRequired），不能拿 API_TOKEN 绕过登录与隔离
  const deploy = await http(main(), 'GET', '/api/messages', { token: ctx.main.apiToken });
  assert.equal(deploy.status, 401, '有账号时部署令牌不应能访问业务接口');
});

test('异常-02：跨账号读取真实他人消息——详情 404、回放返回空且不泄露日志', async () => {
  const detail = await http(main(), 'GET', `/api/messages/${encodeURIComponent(ctx.sample.traceId)}`, { token: userA.token });
  assert.equal(detail.status, 404);
  assert.equal(detail.json?.ok, false);

  const trace = await http(main(), 'GET', `/api/messages/trace/${encodeURIComponent(ctx.sample.traceId)}`, { token: userA.token });
  assert.equal(trace.status, 200);
  assert.deepEqual(trace.json?.data, []);
  assert.deepEqual(trace.json?.log, []);
});

test('异常-03：错误口令 / 不存在账号登录返回同一 401 文案（不暴露账号是否存在）', async () => {
  const wrongPw = await http(main(), 'POST', '/api/auth/login', { body: { username: userA.username, password: 'WrongPwd!999' } });
  assert.equal(wrongPw.status, 401);
  const ghost = await http(main(), 'POST', '/api/auth/login', {
    body: { username: uniqueUsername('ghost'), password: 'WrongPwd!999' },
  });
  assert.equal(ghost.status, 401);
  assert.equal(wrongPw.json?.error, ghost.json?.error);
});

test('异常-04：ownerOnly 写守卫——普通成员改不了机器级应用配置，且配置内容未变', async () => {
  const beforeCfg = await http(main(), 'GET', '/api/app-config', { token: userA.token });
  assert.equal(beforeCfg.status, 200, '读接口按 ownerOnly 约定对成员放行（只读）');

  const put = await http(main(), 'PUT', '/api/app-config', { token: userA.token, body: {} });
  assert.equal(put.status, 403, `普通成员写平台配置应 403，实际 ${put.status}`);
  assert.equal(put.json?.ok, false);
  assert.match(String(put.json?.error ?? ''), /主人/);

  const afterCfg = await http(main(), 'GET', '/api/app-config', { token: userA.token });
  assert.deepEqual(afterCfg.json?.data, beforeCfg.json?.data, '被拒绝的写请求不应改变配置');
});

test('异常-05：示例注入未登录被拒 401；登录后传非法平台返回 400 且不产生消息', async () => {
  const anon = await http(main(), 'POST', '/api/messages/demo', { body: { platform: 'feishu' } });
  assert.equal(anon.status, 401);

  // 用第二账号 B（见边界-02 注册）或临时用 A；此处用 A，且不会写入消息（平台非法）
  const bad = await http(main(), 'POST', '/api/messages/demo', { token: userA.token, body: { platform: 'not-a-platform' } });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json?.error ?? ''), /平台/);

  const list = await http(main(), 'GET', '/api/messages?limit=50', { token: userA.token });
  assert.equal(list.json.data.length, 0, '非法注入不应产生任何消息');
});

test('异常-06：未知 API 路由返回 JSON 404；畸形 JSON 请求体返回 JSON 400', async () => {
  const notFound = await http(main(), 'GET', '/api/definitely-not-exist-route', { token: userA.token });
  assert.equal(notFound.status, 404);
  assert.match(notFound.contentType, /application\/json/);
  assert.equal(notFound.json?.ok, false);

  const badJson = await http(main(), 'POST', '/api/auth/login', { rawBody: '{"username":' });
  assert.equal(badJson.status, 400);
  assert.match(badJson.contentType, /application\/json/);
  assert.equal(badJson.json?.ok, false);
  assert.match(String(badJson.json?.error ?? ''), /JSON/);
});

// ============================================================================
// 三、边界条件
// ============================================================================

test('边界-01：注册校验边界（用户名/密码/显示名长度与字符集）均返回 400 且不建账号', async () => {
  const base = uniqueUsername('edge');
  const cases = [
    { name: '用户名仅 1 位（下限 2）', body: { username: 'a', password: 'Accept#2026' } },
    { name: '用户名 33 位（上限 32）', body: { username: 'a'.repeat(33), password: 'Accept#2026' } },
    { name: '用户名含非法字符（空格）', body: { username: 'bad name', password: 'Accept#2026' } },
    { name: '密码 5 位（下限 6）', body: { username: `${base}_p`, password: '12345' } },
    { name: '密码 129 位（上限 128）', body: { username: `${base}_q`, password: 'x'.repeat(129) } },
    { name: '显示名 33 字（上限 32）', body: { username: `${base}_d`, password: 'Accept#2026', displayName: '名'.repeat(33) } },
  ];
  for (const c of cases) {
    const r = await http(main(), 'POST', '/api/auth/register', { body: c.body });
    assert.equal(r.status, 400, `${c.name} 应 400，实际 ${r.status}：${r.text.slice(0, 160)}`);
    assert.equal(r.json?.ok, false);
  }
  // 这些边界输入都不应把账号建出来：用被拒的用户名 + 同密码登录必须失败
  const probe = await http(main(), 'POST', '/api/auth/login', { body: { username: `${base}_p`, password: '12345' } });
  assert.equal(probe.status, 401);
});

test('边界-02：用户名重复注册返回 409；随后注册第二个正常账号成功（201）', async () => {
  const dup = await http(main(), 'POST', '/api/auth/register', {
    body: { username: userA.username.toUpperCase(), password: 'Another#2026' }, // 大小写不敏感应判重
  });
  assert.equal(dup.status, 409, `重复用户名应 409，实际 ${dup.status}：${dup.text.slice(0, 160)}`);
  assert.equal(dup.json?.ok, false);

  const uname = uniqueUsername('accept_b');
  const ok = await http(main(), 'POST', '/api/auth/register', {
    body: { username: uname, password: 'Accept#2026', displayName: '验收账号B' },
  });
  assert.equal(ok.status, 201);
  userB = { username: uname, password: 'Accept#2026', token: ok.json.data.token, id: ok.json.data.user.id };
});

test('边界-03：消息列表 limit 参数边界（0 / 负数 / 超大 / 非数字）不报错且返回数组', async () => {
  for (const limit of ['0', '-5', '999999', 'abc', '1.5']) {
    const r = await http(main(), 'GET', `/api/messages?limit=${limit}`, { token: userB.token });
    assert.equal(r.status, 200, `limit=${limit} 应返回 200，实际 ${r.status}`);
    assert.equal(r.json?.ok, true);
    assert.ok(Array.isArray(r.json.data), `limit=${limit} 应返回数组`);
    assert.equal(r.json.data.length, 0, `第二账号收件箱应为空，实际 ${r.json.data.length}`);
  }
});

test('边界-04：跨账号隔离对第二账号同样成立，且未知筛选条件返回空集而非报错', async () => {
  const detail = await http(main(), 'GET', `/api/messages/${encodeURIComponent(ctx.sample.traceId)}`, { token: userB.token });
  assert.equal(detail.status, 404);
  const filtered = await http(main(), 'GET', '/api/messages?platform=nope&status=nope&q=__nothing__', { token: userB.token });
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.json.data, []);
});

// ---- 账号生命周期：改密 / 恢复码重置 / 登出（真实接口，顺序依赖 userA） ----

test('边界-05：修改密码——旧口令错误 401、新旧相同 400、成功后旧会话全部失效、新口令可登录', async () => {
  const wrongOld = await http(main(), 'POST', '/api/auth/password', {
    token: userA.token,
    body: { oldPassword: 'NotMyPwd#1', newPassword: 'Accept#2027' },
  });
  assert.equal(wrongOld.status, 401);

  const same = await http(main(), 'POST', '/api/auth/password', {
    token: userA.token,
    body: { oldPassword: userA.password, newPassword: userA.password },
  });
  assert.equal(same.status, 400, `新密码与原密码相同应 400，实际 ${same.status}`);

  const ok = await http(main(), 'POST', '/api/auth/password', {
    token: userA.token,
    body: { oldPassword: userA.password, newPassword: 'Accept#2027' },
  });
  assert.equal(ok.status, 200);
  assert.ok((ok.json?.data?.revoked ?? 0) >= 1, '改密应作废该账号全部会话');

  const stale = await http(main(), 'GET', '/api/auth/me', { token: userA.token });
  assert.equal(stale.status, 401, '改密后旧会话令牌应立即失效');

  const oldLogin = await http(main(), 'POST', '/api/auth/login', { body: { username: userA.username, password: userA.password } });
  assert.equal(oldLogin.status, 401, '旧密码不应还能登录');

  const newLogin = await http(main(), 'POST', '/api/auth/login', { body: { username: userA.username, password: 'Accept#2027' } });
  assert.equal(newLogin.status, 200);
  assert.equal(typeof newLogin.json?.data?.token, 'string');
  userA.password = 'Accept#2027';
  userA.token = newLogin.json.data.token;
});

test('边界-06：恢复码重置——错误恢复码 401、成功后旧会话失效并换发新恢复码、旧恢复码一次性作废', async () => {
  const firstRecovery = userA.recoveryCode;
  const wrong = await http(main(), 'POST', '/api/auth/reset-password', {
    body: { username: userA.username, recoveryCode: 'AAAA-BBBB-CCCC', newPassword: 'Accept#2028' },
  });
  assert.equal(wrong.status, 401);

  const ok = await http(main(), 'POST', '/api/auth/reset-password', {
    body: { username: userA.username, recoveryCode: firstRecovery, newPassword: 'Accept#2028' },
  });
  assert.equal(ok.status, 200, `恢复码重置应 200，实际 ${ok.status}：${ok.text.slice(0, 200)}`);
  assert.ok((ok.json?.data?.revoked ?? 0) >= 1);
  const nextRecovery = ok.json?.data?.recoveryCode;
  assert.equal(typeof nextRecovery, 'string');
  assert.notEqual(nextRecovery, firstRecovery, '重置后必须换发新的恢复码');

  const stale = await http(main(), 'GET', '/api/auth/me', { token: userA.token });
  assert.equal(stale.status, 401, '重置后旧会话应失效');

  const oldPw = await http(main(), 'POST', '/api/auth/login', { body: { username: userA.username, password: 'Accept#2027' } });
  assert.equal(oldPw.status, 401);
  const newLogin = await http(main(), 'POST', '/api/auth/login', { body: { username: userA.username, password: 'Accept#2028' } });
  assert.equal(newLogin.status, 200);
  userA.password = 'Accept#2028';
  userA.token = newLogin.json.data.token;
  userA.recoveryCode = nextRecovery;

  // 边界：旧恢复码用完即废
  const reuse = await http(main(), 'POST', '/api/auth/reset-password', {
    body: { username: userA.username, recoveryCode: firstRecovery, newPassword: 'Accept#2029' },
  });
  assert.equal(reuse.status, 401, '旧恢复码不应能二次使用');
});

test('边界-07：登出后令牌立即失效；未登录访问受保护接口回到 401', async () => {
  const out = await http(main(), 'POST', '/api/auth/logout', { token: userA.token });
  assert.equal(out.status, 200);
  const after = await http(main(), 'GET', '/api/messages', { token: userA.token });
  assert.equal(after.status, 401);
});

test('边界-08：登录失败限流——同一用户名第 11 次尝试返回 429 并带 Retry-After', async () => {
  const ghostUser = uniqueUsername('rate');
  let last = null;
  for (let i = 1; i <= 10; i += 1) {
    last = await http(main(), 'POST', '/api/auth/login', { body: { username: ghostUser, password: 'WrongPwd!999' } });
    assert.equal(last.status, 401, `第 ${i} 次失败应 401，实际 ${last.status}`);
  }
  const blocked = await http(main(), 'POST', '/api/auth/login', { body: { username: ghostUser, password: 'WrongPwd!999' } });
  assert.equal(blocked.status, 429, `第 11 次应触发 429，实际 ${blocked.status}`);
  assert.equal(blocked.json?.ok, false);
  assert.match(String(blocked.json?.error ?? ''), /频繁/);
  const retryAfter = Number(blocked.headers.get('retry-after'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter > 0, '429 应携带正的 Retry-After 秒数');
});

// ============================================================================
// 四、零账号首启实例（独立空数据目录的真实服务）
// ============================================================================

test('首启-01：空数据目录启动——无账号状态如实上报，部署令牌可用于只读接口', async () => {
  const st = await http(ctx.fresh.base, 'GET', '/api/auth/status');
  assert.equal(st.status, 200);
  assert.equal(st.json?.data?.hasUsers, false);
  assert.equal(st.json?.data?.requireLogin, false);
  assert.equal(st.json?.data?.registration?.open, true, '默认注册应开放');

  const list = await http(ctx.fresh.base, 'GET', '/api/messages?limit=10', { token: ctx.fresh.apiToken });
  assert.equal(list.status, 200, `无账号时部署令牌应可访问，实际 ${list.status}`);
  assert.deepEqual(list.json?.data, []);
});

// ============================================================================
// 五、原已知缺陷回归（F1/F3/F5）：缺陷已修复，现为普通回归用例（全部应为 PASS）
// ============================================================================

test('已修复-F3：零账号首启匿名点「先体验演示」应能注入示例消息', async () => {
  const r = await http(ctx.fresh.base, 'POST', '/api/messages/demo', {
    token: ctx.fresh.apiToken,
    body: { platform: 'feishu' },
  });
  assert.ok(
    [200, 201].includes(r.status) && r.json?.ok === true,
    `零账号首启应允许匿名演示注入，实际 ${r.status}：${r.text.slice(0, 160)}`,
  );
  const traceId = r.json?.data?.traceId;
  assert.ok(traceId, '注入应返回 traceId');
  const detail = await http(ctx.fresh.base, 'GET', `/api/messages/${traceId}`, { token: ctx.fresh.apiToken });
  assert.equal(detail.status, 200);
  assert.equal(detail.json?.data?.demo, true, '示例注入的消息必须带 demo=true 标记（界面显示「演示样例」）');
});

test('已修复-F1-a：成员请求邮箱账号接口不得拿到机器主人的邮箱账号', async () => {
  assert.ok(userB, '需要第二账号');
  const r = await http(main(), 'GET', '/api/mail/accounts', { token: userB.token });
  const leaked = r.status === 200 && Array.isArray(r.json?.data?.accounts) && r.json.data.accounts.length > 0;
  assert.equal(
    leaked,
    false,
    `普通成员读取 /api/mail/accounts 拿到了 ${r.json?.data?.accounts?.length} 个机器主人邮箱账号`,
  );
});

test('已修复-F1-b：成员删除邮箱账号也应先做归属校验返回 403（而非“本地没有找到”404）', async () => {
  assert.ok(userB, '需要第二账号');
  // 使用不存在的 key 做无破坏探测：无论 403 还是“未找到”，都不会真正删除任何邮箱
  const r = await http(main(), 'DELETE', '/api/mail/accounts/__acceptance_probe_not_exists__', { token: userB.token });
  assert.equal(r.status, 403, `普通成员删除邮箱应先被权限拦截返回 403，实际 ${r.status}：${r.text.slice(0, 160)}`);
});

test('已修复-F1-c：看板统计应按当前账号隔离（成员看到的合计应等于自己可见消息数 0）', async () => {
  assert.ok(userB, '需要第二账号');
  const own = await http(main(), 'GET', '/api/messages?limit=200', { token: userB.token });
  const ownCount = own.json?.data?.length ?? -1;
  const stats = await http(main(), 'GET', '/api/stats/overview', { token: userB.token });
  assert.equal(stats.status, 200);
  assert.equal(
    stats.json?.data?.totals?.messages,
    ownCount,
    `看板合计应等于当前账号可见消息数：期望 ${ownCount}，实际 ${stats.json?.data?.totals?.messages}（全机数据）`,
  );
});

test('已修复-F5：真实快照的数据健康——单条消息的重复投递(redelivered)日志不应无上限膨胀', () => {
  const traces = ctx.snapshot.traces ?? [];
  assert.ok(traces.length > 0, '前置条件：真实快照应含闭环日志');
  let worst = 0;
  let worstId = '';
  for (const [traceId, entries] of traces) {
    const n = (entries ?? []).filter((e) => e && e.event === 'redelivered').length;
    if (n > worst) { worst = n; worstId = traceId; }
  }
  assert.ok(worst <= 50, `trace ${String(worstId).slice(0, 8)} 累计 redelivered ${worst} 条，疑似轮询写放大缺陷`);
});

// ============================================================================
// 六、P1 重要短板回归（真实接口）
// ============================================================================

test('P1-3 死信队列：成员列表看不到主人/历史无归属的失败消息，也不能重试他人死信', async () => {
  assert.ok(userB, '需要第二账号');
  const list = await http(main(), 'GET', '/api/dlq', { token: userB.token });
  assert.equal(list.status, 200);
  assert.equal(list.json?.ok, true);
  assert.deepEqual(list.json?.data?.items, [], '成员应看不到机器主人名下的死信');

  // 从真实快照取一条历史死信的 ID（无归属，属于机器级），成员重试必须被权限拦截 403
  const dlq = Array.isArray(ctx.snapshot.dlq) ? ctx.snapshot.dlq : [];
  const legacyId = dlq.map((d) => d?.id ?? d?.payload?.traceId).find((id) => typeof id === 'string' && id);
  assert.ok(legacyId, '前置条件：真实快照应含至少一条死信记录');
  const retry = await http(main(), 'POST', `/api/dlq/${encodeURIComponent(legacyId)}/retry`, { token: userB.token });
  assert.equal(retry.status, 403, `成员重试他人死信应 403，实际 ${retry.status}：${retry.text.slice(0, 160)}`);
});

test('P1-2/P1-9 自检与诊断仅主人可用：成员调 /api/doctor 与 /api/doctor/summary 返回 403', async () => {
  assert.ok(userB, '需要第二账号');
  const doctor = await http(main(), 'GET', '/api/doctor', { token: userB.token });
  assert.equal(doctor.status, 403, `成员不应能触发真实邮箱/平台自检，实际 ${doctor.status}`);
  const summary = await http(main(), 'GET', '/api/doctor/summary', { token: userB.token });
  assert.equal(summary.status, 403, `成员不应能读全机诊断摘要，实际 ${summary.status}`);
});

test('P0-1 成员邮箱边界：未添加自己邮箱时用邮箱发送返回 400 中文可操作提示（不发送任何真实邮件）', async () => {
  assert.ok(userB, '需要第二账号');
  const r = await http(main(), 'POST', '/api/messages/compose', {
    token: userB.token,
    body: { platform: 'mail', conversationId: 'nobody@example.com', text: '__acceptance_no_own_mailbox__' },
  });
  assert.equal(r.status, 400, `成员无自有邮箱时应 400，实际 ${r.status}：${r.text.slice(0, 160)}`);
  assert.match(r.json?.error ?? '', /还没有可用的邮箱账号/, '应提示先添加自己的邮箱账号');
});

test('P1 健康接口收敛：登录成员只拿到公开模式，不泄露整机计数/身份/本机文件与死信', async () => {
  assert.ok(userB, '需要第二账号');
  const r = await http(main(), 'GET', '/api/health', { token: userB.token });
  assert.equal(r.status, 200);
  assert.equal(r.json?.ok, true);
  for (const p of ['feishu', 'dingtalk', 'mail', 'wechat']) {
    assert.ok(['real', 'mock'].includes(r.json.modes?.[p]), `成员看到的平台 ${p} mode 应如实标注`);
  }
  for (const key of ['identities', 'dlq', 'received', 'sent', 'failed', 'envFile', 'settingsFile', 'wechatBridge']) {
    assert.equal(r.json?.[key], undefined, `成员健康检查不应暴露整机 ${key}`);
  }
});
