/**
 * 走注册、设备登录、状态、名录、收件箱、主动发送和注销真实 HTTP 入口。
 * 临时生成的 CLI 只用独立测试目录、stdin 和 stdout，不访问任何真实平台或配置。
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Platform } from '@unimsg/shared';
import { createApp } from '../app';
import { config } from '../config';
import { resolveIdentityConfig } from '../config/runtime';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { dingtalkPersonalClient } from '../connectors/dingtalkPersonal';
import { resetAuthRateLimit, setUserStore } from '../routes/auth';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { UserStore } from './users';
import { hasDingtalkBinding, privateDwsHome } from './dingtalkAccountContext';
import { dingtalkAccountReady, dingtalkAccountScope, dingtalkReceiveStatus, startDingtalkAccounts, stopDingtalkAccounts } from './dingtalkAccounts';
import { unscopedExternalId } from './platformAccountIsolation';

const fixture = String.raw`
import { basename, join, resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
const home = process.env.HOME;
assert.equal(resolve(home), process.cwd());
assert.equal(process.env.USERPROFILE, home);
assert.equal(process.env.DWS_CONFIG_DIR, join(home, '.dws'));
assert.equal(process.env.DWS_PROFILE, undefined);
assert.equal(process.env.LINKHUB_ISOLATION_SENTINEL, undefined);
assert.ok(!args.includes('--profile'));
const tag = basename(home).slice(0, 8).toUpperCase();
const state = join(process.env.DWS_CONFIG_DIR, 'fixture-state');
const isLoggedIn = () => existsSync(state) && readFileSync(state, 'utf8') === tag;
const json = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const [family, op, task] = args;
if (family === 'version') {
  console.log('Version: v1.0.68-beta.1');
} else if (family === 'auth' && op === 'status') {
  json({ success: true, authenticated: isLoggedIn(), user_name: 'Judge-' + tag, token_valid: isLoggedIn() });
} else if (family === 'auth' && op === 'login') {
  assert.ok(args.includes('--device') && args.includes('--no-browser'));
  if (existsSync(join(home, 'stale-login'))) {
    json({success:true, authenticated:true});
    process.exit(0);
  }
  const code = tag.slice(0,4) + '-' + tag.slice(4);
  process.stderr.write('https://login.dingtalk.com/oauth2/device?user_code=' + code + '\n');
  const timer = setInterval(() => {
    if (existsSync(join(home, 'approve'))) {
      clearInterval(timer);
      writeFileSync(state, tag);
      json({success: true});
      process.exit(0);
    }
  }, 20);
  setTimeout(() => process.exit(3), 20_000).unref();
} else if (family === 'auth' && op === 'logout') {
  writeFileSync(state, 'off');
  json({success: true});
} else {
  assert.ok(isLoggedIn());
  if (family === 'event' && op === '+listen-im') {
    const modeFile = join(home, 'stream-mode');
    const mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8') : 'message';
    const kind = args[args.indexOf('--kind') + 1];
    const deny = () => process.stderr.write('permission denied; fixture-private-' + tag + '\n', () => process.exit(1));
    appendFileSync(join(home, 'streams.log'), 'start\n');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
    setTimeout(() => process.exit(3), 30_000).unref();
    if (mode === 'denied' || (mode === 'partial' && kind === 'at-me')) {
      deny();
    } else if (mode === 'quiet') {
      process.stderr.write('not ready\n[event] ready=false\n[event] ready event_count=0\n[event] ready status=failed\n');
      let confirmed = false;
      const timer = setInterval(() => {
        if (existsSync(join(home, 'reject'))) {
          clearInterval(timer);
          deny();
        } else if (!confirmed && existsSync(join(home, 'confirm'))) {
          confirmed = true;
          process.stderr.write('[event] rea');
          setTimeout(() => process.stderr.write('dy event_count=1 bus_pid=2929\n'), 10);
        }
      }, 20);
    } else if (mode === 'ready' || mode === 'partial') {
      process.stderr.write('[event] ready event_count=1 bus_pid=2929\n');
    } else {
      const eventType = 'user_im_message_receive_o2o_all';
      const body = {type: eventType, event_id: 'same-event-id', message_id: 'same-external-id',
        conversation_id: 'same-chat', content: 'incoming-' + tag, create_time: String(Date.now()),
        sender: 'Sender-' + tag, sender_open_dingtalk_id: 'sender-id', subscribe_id: 'same-subscription'};
      json({type:'event', event_type: eventType, data: JSON.stringify(body), event_scope:'personal'});
    }
  } else if (family === 'contact' && op === 'user' && task === 'get-self') {
    json({ success:true, data:{ userId: 'self-' + tag, orgUserName:'Judge-' + tag } });
  } else if (family === 'chat' && op === '+chat-list') {
    json({chats:[{openConversationId:'same-chat',name:'chat-' + tag,conversationType:'group'}]});
  } else if (family === 'chat' && op === 'message' && ['send','reply'].includes(task)) {
    appendFileSync(join(home, 'sends.log'), JSON.stringify(args) + '\n');
    json({success:true, ok:true, outcome:'success', data:{openMessageId:'receipt-' + tag}});
  } else {
    process.exitCode = 9;
  }
}
`;

async function eventually(probe: () => Promise<unknown> | unknown, description: string) {
  const deadline = Date.now() + 10_000;
  do {
    if (await probe()) return;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail('等待超时：' + description);
}

async function createIsolatedApp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'linkhub-dws-http-'));
  const cli = join(root, 'isolated-dingtalk-fixture.mjs');
  writeFileSync(cli, fixture);
  const oldEnv = new Map(['DATA_DIR', 'LINKHUB_ACCOUNT_ISOLATION', 'LINKHUB_ISOLATION_SENTINEL', 'DWS_PROFILE']
    .map(key => [key, process.env[key]] as const));
  const runtime = config.runtime[Platform.DINGTALK];
  const settings = config.identity.dingtalk;
  const oldRuntime = { ...runtime };
  const oldSettings = { ...settings };
  Object.assign(process.env, {
    DATA_DIR: root, LINKHUB_ACCOUNT_ISOLATION: 'true',
    LINKHUB_ISOLATION_SENTINEL: 'must-not-reach-cli', DWS_PROFILE: 'shared-must-be-ignored',
  });
  Object.assign(runtime, { policy: 'auto', mode: 'mock' });
  Object.assign(settings, {
    bin: '"' + process.execPath + '" "' + cli + '"',
    binSource: 'env', profile: 'shared-must-be-ignored', receive: true, eventKinds: ['all-direct'],
  });
  const users = new UserStore({ persist: false });
  setUserStore(users);
  resetAuthRateLimit();
  const svc = new MessageService(new InMemoryRepository(), connectors, new LlmService(), new OcrService(),
    new RateLimiter(10, 10), () => {});
  const server = http.createServer(createApp(svc, { corsOrigins: null }));
  t.after(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await stopDingtalkAccounts();
    setUserStore(undefined);
    resetAuthRateLimit();
    Object.assign(runtime, oldRuntime);
    Object.assign(settings, oldSettings);
    for (const [key, value] of oldEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith('linkhub-dws-http-')) {
      rmSync(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 120 });
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  startDingtalkAccounts(svc, []);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  async function call(path: string, token?: string, body?: unknown, expected = 200) {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json: any = await res.json();
    assert.equal(res.status, expected, path + ': ' + (json.error ?? '调用返回异常'));
    return json.data ?? json;
  }
  const register = async (username: string) => {
    const { token } = await call('/auth/register', undefined, { username, password: 'secret123' }, 201);
    const id = users.resolveSession(token)!.id;
    const home = privateDwsHome(id).cwd;
    const tag = basename(home).slice(0, 8).toUpperCase();
    return {
      id, token, home, tag, code: tag.slice(0, 4) + '-' + tag.slice(4),
      status: () => call('/dingtalk/personal/status', token),
      account: async () => (await call('/accounts', token)).find((item: any) => item.platform === Platform.DINGTALK),
      step: async () => (await call('/onboarding', token)).steps.find((step: any) => step.id === 'dingtalk'),
      async link(mode: 'denied' | 'quiet' | 'ready' | 'partial') {
        writeFileSync(join(home, 'stream-mode'), mode);
        const login = await call('/dingtalk/personal/login', token, { mode: 'device' });
        assert.equal(login.started, true);
        writeFileSync(join(home, 'approve'), 'yes');
        await eventually(async () => (await call('/dingtalk/personal/status', token)).authenticated, '独立设备授权');
      },
      directory: () => call('/contacts?platform=dingtalk', token),
      messages: () => call('/messages', token),
      approve: () => writeFileSync(join(home, 'approve'), 'yes'),
      compose: (expected = 202) => call('/messages/compose', token, {
        platform: Platform.DINGTALK, conversationId: 'same-chat', conversationType: 'group',
        text: 'outgoing-' + tag, identity: 'user',
      }, expected),
    };
  };
  return { register, call, svc, settings };
}

type TestUser = Awaited<ReturnType<Awaited<ReturnType<typeof createIsolatedApp>>['register']>>;
async function checkReceiver(user: TestUser, expected: ReturnType<typeof dingtalkReceiveStatus>['state']) {
  const account = await user.account();
  const step = await user.step();
  const canSend = expected !== 'not_linked';
  const canReceive = expected === 'running';
  assert.equal(account.canSend, canSend);
  assert.equal(account.canReceive, canReceive);
  assert.equal(account.receiveState, expected);
  assert.equal(account.identity.receiveHint, account.reason);
  assert.equal(account.warnings.length > 0, canSend && !canReceive);
  assert.equal(step.state === 'ready', canReceive, '引导页不能把登录或进程启动当作收信就绪');
  assert.equal(step.detail.canReceive, canReceive);
  assert.equal(step.detail.canSend, canSend);
  assert.equal(step.detail.receiveState, expected);
  assert.doesNotMatch(JSON.stringify({account, step}), /fixture-private-|bus_pid|permission denied|linkhub-dws-http-/i);
}

test('同一服务两名评委：钉钉登录、收发、名录、登出、重启均按会话隔离', async (t) => {
  const { register, call, svc } = await createIsolatedApp(t);
  const a = await register('judge-alpha');
  const b = await register('judge-beta');
  assert.notEqual(a.home, b.home);
  assert.throws(() => dingtalkPersonalClient(), /LinkHub/);
  assert.equal(dingtalkAccountReady(), false);
  await call('/dingtalk/personal/status', undefined, undefined, 401);
  await call('/contacts?platform=wechat', b.token, undefined, 403);
  // 隔离档飞书联系人按账号开放：未连接自己的飞书时返回「不可用」，不报错也不越权
  const feishuDir = await call('/contacts?platform=feishu', b.token);
  assert.equal(feishuDir.available, false);
  // 模拟旧版留下的有效登录；没有本账号授权标记，即使 CLI 返回已登录也不可借用。
  writeFileSync(join(a.home, '.dws', 'fixture-state'), a.tag);
  assert.equal((await a.status()).authenticated, false);
  writeFileSync(join(a.home, 'stale-login'), 'yes');
  const stale = await call('/dingtalk/personal/login', a.token, { mode: 'device' });
  assert.equal(stale.started, false, '只有退出码 0、未显示设备码的 CLI 不能认作独立登录成功');
  assert.equal(hasDingtalkBinding(a.id), false);
  assert.equal((await a.status()).authenticated, false);
  rmSync(join(a.home, 'stale-login'));
  const [loginA, loginB] = await Promise.all([
    call('/dingtalk/personal/login', a.token, { mode: 'browser', ownerId: b.id }),
    call('/dingtalk/personal/login', b.token, { mode: 'auto', ownerId: a.id, profile: 'shared' }),
  ]);
  for (const login of [loginA, loginB]) {
    assert.equal(login.started, true, login.instructions);
    assert.equal(login.mode, 'device');
    assert.equal(login.deviceOnly, true);
  }
  assert.notEqual(loginA.loginId, loginB.loginId);
  await eventually(async () => (await a.status()).loginCode === a.code && (await b.status()).loginCode === b.code,
    '两份独立的设备码');
  assert.equal((await call('/dingtalk/personal/status?ownerId=' + a.id, b.token)).loginCode, b.code);
  a.approve();
  await eventually(async () => (await a.status()).authenticated, 'A 完成设备授权');
  assert.equal((await b.status()).authenticated, false);
  assert.equal((await b.status()).loginCode, b.code);
  assert.equal((await b.directory()).items.length, 0);
  await b.compose(400);
  assert.equal((await a.directory()).items[0]?.name, 'chat-' + a.tag);
  b.approve();
  await eventually(async () => (await b.status()).authenticated, 'B 完成设备授权');
  assert.equal((await b.directory()).items[0]?.name, 'chat-' + b.tag);
  assert.equal((await a.status()).userName, 'Judge-' + a.tag);
  assert.equal((await b.status()).userName, 'Judge-' + b.tag);
  await eventually(async () => (await a.messages()).length === 1 && (await b.messages()).length === 1,
    '同一个外部消息 ID 入两个不同收件箱');
  await eventually(async () => (await a.account()).canReceive && (await b.account()).canReceive, '真实形态入站证据');
  await checkReceiver(a, 'running');
  await checkReceiver(b, 'running');
  const [msgA] = await a.messages();
  const [msgB] = await b.messages();
  assert.notEqual(msgA.traceId, msgB.traceId);
  assert.equal(unscopedExternalId(msgA.externalId), unscopedExternalId(msgB.externalId));
  assert.match(JSON.stringify(msgA), new RegExp('incoming-' + a.tag));
  assert.match(JSON.stringify(msgB), new RegExp('incoming-' + b.tag));
  assert.equal(msgA.receivedMode, 'real');
  await call('/messages/' + msgA.traceId, b.token, undefined, 404);
  await Promise.all([a.compose(), b.compose()]);
  await eventually(() => [a, b].every(user => existsSync(join(user.home, 'sends.log'))), '两人各自的发送命令');
  for (const [self, other] of [[a, b], [b, a]]) {
    const log = readFileSync(join(self.home, 'sends.log'), 'utf8');
    assert.match(log, new RegExp('outgoing-' + self.tag));
    assert.ok(!log.includes(other.tag));
  }
  const clientA = dingtalkAccountScope(a.id, () => dingtalkPersonalClient());
  await assert.rejects(dingtalkAccountScope(b.id, () => clientA.run(['chat', '+chat-list'], {})));
  await call('/dingtalk/personal/logout', a.token, { ownerId: b.id });
  assert.equal(hasDingtalkBinding(a.id), false);
  assert.equal(hasDingtalkBinding(b.id), true);
  assert.equal((await a.status()).authenticated, false);
  assert.equal((await b.status()).authenticated, true);
  await a.compose(400);
  await checkReceiver(a, 'not_linked');
  await checkReceiver(b, 'running');
  await stopDingtalkAccounts();
  startDingtalkAccounts(svc, [a.id, b.id]);
  // 默认（群筛选留空）每个账号订阅 all-direct + all-group 两条：B 重启后再起 2 条 → 4 条；A 已注销不恢复，保持 2 条
  await eventually(() => readFileSync(join(b.home, 'streams.log'), 'utf8').trim().split('\n').length === 4,
    '重启只恢复仍授权的 B 账号');
  assert.equal(readFileSync(join(a.home, 'streams.log'), 'utf8').trim().split('\n').length, 2);
  assert.equal((await a.status()).authenticated, false);
  assert.equal((await b.status()).authenticated, true);
  assert.equal((await b.messages()).filter((m: any) => m.traceId === msgB.traceId).length, 1);
});

test('订阅回执前不得就绪；A 权限被拒与重试不影响 B，B 中断后撤销可收标记', async t => {
  const { register } = await createIsolatedApp(t);
  const a = await register('judge-denied');
  const b = await register('judge-pending');
  await Promise.all([a.link('denied'), b.link('quiet')]);
  await eventually(async () => (await a.account()).receiveState === 'failed' && existsSync(join(b.home, 'streams.log')),
    'A 授权成功但订阅被拒，B 已启动但无订阅回执');
  await checkReceiver(a, 'failed');
  assert.match((await a.account()).reason, /权限.*管理员/);
  await checkReceiver(b, 'pending');
  assert.equal(dingtalkReceiveStatus().state, 'not_linked', '没有账号上下文时不可借用某人状态');
  writeFileSync(join(b.home, 'confirm'), 'yes');
  await eventually(async () => (await b.account()).canReceive, 'B 收到分块的订阅确认');
  await checkReceiver(b, 'running');
  await checkReceiver(a, 'failed');
  assert.equal((await b.messages()).length, 0, '握手就绪不应制造虚拟收信记录');
  writeFileSync(join(a.home, 'stream-mode'), 'ready');
  await eventually(async () => (await a.account()).canReceive, 'A 订阅重试收到确认后恢复');
  await checkReceiver(a, 'running');
  writeFileSync(join(b.home, 'reject'), 'yes');
  await eventually(async () => (await b.account()).receiveState === 'failed', 'B 的订阅中断');
  await checkReceiver(b, 'failed');
  await checkReceiver(a, 'running');
});

test('DINGTALK_USER_RECEIVE=false：本人已授权可发送，但不启动监听、不报告可收', async t => {
  const { register, settings } = await createIsolatedApp(t);
  settings.receive = resolveIdentityConfig({ DINGTALK_USER_RECEIVE: 'false' }).dingtalk.receive;
  const user = await register('judge-disabled');
  assert.equal((await user.account()).receiveState, 'disabled');
  assert.equal((await user.step()).detail.receiveState, 'disabled');
  await user.link('ready');
  await checkReceiver(user, 'disabled');
  assert.match((await user.account()).reason, /关闭.*开启/);
  assert.equal(existsSync(join(user.home, 'streams.log')), false);
});

test('私聊握手已就绪但另一项订阅缺权限，不夸大完整收信能力', async t => {
  const { register, settings } = await createIsolatedApp(t);
  settings.eventKinds = ['all-direct', 'at-me'];
  const user = await register('judge-partial');
  await user.link('partial');
  await eventually(async () => (await user.account()).receiveState === 'failed'
    && readFileSync(join(user.home, 'streams.log'), 'utf8').trim().split('\n').length >= 2,
    '个人订阅仅部分可用');
  await checkReceiver(user, 'failed');
});
