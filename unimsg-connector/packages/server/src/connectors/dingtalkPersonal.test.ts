/**
 * 钉钉本人身份（dws CLI）单测：
 *  - 纯解析器（auth status / profile / 事件 NDJSON / 发送参数 / 发送结果 / 失败分类）；
 *  - 可注入 runner 的客户端（缓存、单飞、失败中文报错）；
 *  - 用真实 `scripts/fake-dws.mjs` 子进程做冒烟（不联网、不真实登录、不真实发送）。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  DingtalkPersonalClient,
  DingtalkPersonalError,
  buildReplyArgs,
  buildSendArgs,
  classifyDwsFailure,
  BROWSER_LOGIN_HINT_WAIT_MS,
  DEFAULT_BROWSER_EXPIRES_SEC,
  DEFAULT_DEVICE_EXPIRES_SEC,
  extractLoginHint,
  mapPersonalEventToMessage,
  mapSendResultJson,
  parseAuthStatusJson,
  parseDwsBin,
  parseEventLine,
  parseLoginExpirySec,
  pickLoginUrl,
  parseSelfProfileJson,
  parseProfileListJson,
  parseMediaContent,
  parseVersion,
  splitCommandLine,
  type DwsRunResult,
  type DwsRunner,
} from './dingtalkPersonal';
import { makeTempDir } from '../utils/tempDir';

const FAKE_DWS = fileURLToPath(new URL('../../../../scripts/fake-dws.mjs', import.meta.url));
const dirs: string[] = [];
const originalEnv = {
  state: process.env.FAKE_DWS_STATE_FILE,
  sent: process.env.FAKE_DWS_SENT_LOG,
  loginDelay: process.env.FAKE_DWS_LOGIN_DELAY_MS,
};

function tempDir(): string {
  const dir = makeTempDir('linkhub-dws-');
  dirs.push(dir);
  return dir;
}

function setFakeEnv(extra: Record<string, string | undefined> = {}): void {
  const dir = tempDir();
  process.env.FAKE_DWS_STATE_FILE = join(dir, 'state.json');
  process.env.FAKE_DWS_SENT_LOG = join(dir, 'sent.ndjson');
  process.env.FAKE_DWS_LOGIN_DELAY_MS = '0';
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

after(() => {
  if (originalEnv.state === undefined) delete process.env.FAKE_DWS_STATE_FILE;
  else process.env.FAKE_DWS_STATE_FILE = originalEnv.state;
  if (originalEnv.sent === undefined) delete process.env.FAKE_DWS_SENT_LOG;
  else process.env.FAKE_DWS_SENT_LOG = originalEnv.sent;
  if (originalEnv.loginDelay === undefined) delete process.env.FAKE_DWS_LOGIN_DELAY_MS;
  else process.env.FAKE_DWS_LOGIN_DELAY_MS = originalEnv.loginDelay;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 假 runner：按顺序返回结果，并记录调用参数 */
function fakeRunner(results: DwsRunResult[]): { runner: DwsRunner; calls: string[][] } {
  const calls: string[][] = [];
  let i = 0;
  const runner: DwsRunner = async (args) => {
    calls.push(args);
    const item = results[Math.min(i, results.length - 1)]!;
    i += 1;
    return item;
  };
  return { runner, calls };
}

const ok = (stdout: string): DwsRunResult => ({ code: 0, stdout, stderr: '' });

// ---------------------------------------------------------------------------
// 解析器
// ---------------------------------------------------------------------------

test('splitCommandLine / parseDwsBin：引号、带参数、相对脚本按仓库根解析、裸命令走 PATH', () => {
  assert.deepEqual(splitCommandLine('node "scripts/fake dws.mjs" --mock'), ['node', 'scripts/fake dws.mjs', '--mock']);
  assert.deepEqual(splitCommandLine('  dws  '), ['dws']);
  assert.deepEqual(splitCommandLine(''), []);

  assert.deepEqual(parseDwsBin(undefined), { file: 'dws', prefixArgs: [] });
  assert.deepEqual(parseDwsBin('dws'), { file: 'dws', prefixArgs: [] });
  assert.deepEqual(parseDwsBin('dws.exe'), { file: 'dws.exe', prefixArgs: [] });
  const rel = parseDwsBin('node scripts/fake-dws.mjs');
  assert.equal(rel.file, 'node');
  assert.equal(rel.prefixArgs.length, 1);
  assert.match(rel.prefixArgs[0]!, /scripts[\\/]fake-dws\.mjs$/);
  assert.ok(rel.prefixArgs[0]!.includes('unimsg-connector'), '相对路径应解析到仓库根下');
  const abs = new URL('../../../../scripts/fake-dws.mjs', import.meta.url).pathname;
  const parsedAbs = parseDwsBin(`node ${abs}`);
  assert.equal(parsedAbs.prefixArgs[0], abs, '绝对路径原样保留');
});

test('parseVersion / parseAuthStatusJson / parseProfileListJson：JSON 与非 JSON 都容错', () => {
  assert.equal(
    parseVersion('Version:        v1.0.68-beta.1\nEdition:        open'),
    'v1.0.68-beta.1',
  );
  const authed = parseAuthStatusJson(JSON.stringify({
    success: true,
    authenticated: true,
    message: '已登录',
    version_check: { current: 'v1.0.68-beta.1' },
  }));
  assert.equal(authed.authenticated, true);
  assert.equal(authed.version, 'v1.0.68-beta.1');
  assert.equal(parseAuthStatusJson('{"success":true,"authenticated":false,"message":"未登录"}').authenticated, false);
  // 非 JSON 兜底
  assert.equal(parseAuthStatusJson('authenticated: true\n已登录').authenticated, true);
  assert.equal(parseAuthStatusJson('未登录，请先登录').authenticated, false);

  assert.deepEqual(parseProfileListJson('{"success":true,"profiles":[]}'), []);
  const profiles = parseProfileListJson(JSON.stringify({
    success: true,
    profiles: [{ displayName: '张三', corpId: 'c1', userId: 'u1', openDingTalkId: 'o1' }],
  }));
  assert.equal(profiles[0]!.displayName, '张三');
  assert.equal(profiles[0]!.corpId, 'c1');
  assert.equal(profiles[0]!.openDingtalkId, 'o1');
  assert.deepEqual(parseProfileListJson('not-json'), []);
});

test('parseEventLine：--flatten 的 payload / 普通 envelope / 垃圾行容错', () => {
  const flat = parseEventLine(JSON.stringify({
    type: 'user_im_message_receive_o2o_all',
    event_type: 'user_im_message_receive_o2o_all',
    payload: {
      type: 'user_im_message_receive_o2o_all',
      message_id: 'om_1',
      conversation_id: 'cid_1',
      content: '你好',
      create_time: '1731000000000',
      event_time: 1_731_000_000_000,
      sender: '张三',
      sender_open_dingtalk_id: 'od_1',
    },
    headers: { messageId: 'h1' },
  }));
  assert.equal(flat?.messageId, 'om_1');
  assert.equal(flat?.conversationId, 'cid_1');
  assert.equal(flat?.content, '你好');
  assert.equal(flat?.createTimeMs, 1_731_000_000_000);
  assert.equal(flat?.senderName, '张三');
  assert.equal(flat?.senderOpenDingtalkId, 'od_1');
  assert.equal(flat?.eventType, 'user_im_message_receive_o2o_all');

  // data.payload 形态
  const nested = parseEventLine(JSON.stringify({ data: { payload: { message_id: 'om_2', content: 'x' } } }));
  assert.equal(nested?.messageId, 'om_2');

  // 非 JSON 日志行 / 空行 / 非消息事件
  assert.equal(parseEventLine('WARN: 诊断日志'), null);
  assert.equal(parseEventLine('   '), null);
  const approval = parseEventLine(JSON.stringify({ type: 'user_oa_approval_task_created', payload: { event_id: 'e1' } }));
  assert.ok(approval);
  assert.equal(approval!.messageId, '');
});

test('parseEventLine：真实 transport envelope（data 是 JSON 字符串）→ o2o/at-me、ms 时间', () => {
  const business = {
    type: 'user_im_message_receive_o2o_all',
    event_id: 'evt-1',
    message_id: 'om_real_1',
    conversation_id: 'cid_real_1',
    content: '你好，周报周五前发我',
    create_time: '1731000000000',
    event_time: 1_731_000_000_123,
    sender: '李四',
    sender_open_dingtalk_id: 'od_sender_1',
  };
  const envelope = {
    type: 'event',
    event_type: 'user_im_message_receive_o2o_all',
    event_id: 'envelope-1',
    data: JSON.stringify(business),
    headers: { messageId: 'h1', topic: 'personal_stream', event_type: 'user_im_message_receive_o2o_all' },
    event_born_time: 1_731_000_000_200,
    received_at_unix_ms: 1_731_000_000_300,
    seq: '1',
    subscribe_id: 'sub-1',
  };
  const o2o = parseEventLine(JSON.stringify(envelope));
  assert.ok(o2o, 'data 字符串必须被 JSON.parse 后解析出消息');
  assert.equal(o2o!.messageId, 'om_real_1');
  assert.equal(o2o!.conversationId, 'cid_real_1');
  assert.equal(o2o!.content, '你好，周报周五前发我');
  assert.equal(o2o!.eventType, 'user_im_message_receive_o2o_all');
  assert.equal(o2o!.senderName, '李四');
  assert.equal(o2o!.senderOpenDingtalkId, 'od_sender_1');
  assert.equal(o2o!.createTimeMs, 1_731_000_000_123, 'event_time(ms) 优先');

  // at-me：群消息
  const atMe = parseEventLine(JSON.stringify({
    ...envelope,
    event_type: 'user_im_message_receive_at',
    data: JSON.stringify({ ...business, type: 'user_im_message_receive_at', conversation_id: 'cid_group_1' }),
  }));
  assert.equal(atMe!.eventType, 'user_im_message_receive_at');
  assert.equal(atMe!.conversationId, 'cid_group_1');
  assert.ok(mapPersonalEventToMessage(atMe!)?.conversation?.type === 'group');

  // create_time 是字符串时间（非纯数字）时用 Date 解析
  const iso = parseEventLine(JSON.stringify({
    type: 'event',
    event_type: 'user_im_message_receive_o2o_all',
    data: JSON.stringify({ message_id: 'om_iso', content: 'hi', create_time: '2024-11-08T02:13:20.000Z' }),
  }));
  assert.equal(iso!.createTimeMs, Date.parse('2024-11-08T02:13:20.000Z'));

  // data 是对象（旧格式/兼容）也能处理
  const objData = parseEventLine(JSON.stringify({
    type: 'event',
    event_type: 'user_im_message_receive_o2o_all',
    data: { message_id: 'om_obj', content: '对象型 data' },
  }));
  assert.equal(objData!.messageId, 'om_obj');

  // data 是坏 JSON 字符串 → 不崩溃：按「非消息事件」带出类型，映射层忽略（绝不 throw）
  const broken = parseEventLine(JSON.stringify({ type: 'event', event_type: 'x', data: '{bad json' }));
  assert.ok(broken);
  assert.equal(broken!.messageId, '');
  assert.equal(broken!.eventType, 'x');
  // 非消息事件：envelope 根 event_type 仍能带出，messageId 为空
  const nonMsg = parseEventLine(JSON.stringify({
    type: 'event',
    event_type: 'user_oa_approval_task_created',
    data: JSON.stringify({ event_id: 'e9' }),
  }));
  assert.equal(nonMsg!.messageId, '');
  assert.equal(nonMsg!.eventType, 'user_oa_approval_task_created');
});

test('mapPersonalEventToMessage：文本 / 文件 / 群单聊 / 自己发的一律过滤', () => {
  const base = {
    eventType: 'user_im_message_receive_o2o_all',
    messageId: 'om_1',
    conversationId: 'cid_1',
    content: '明天 18:00 前确认演示环境',
    createTimeMs: 1_731_000_000_000,
    senderName: '张三',
    senderOpenDingtalkId: 'od_other',
    raw: {},
  };
  const msg = mapPersonalEventToMessage(base);
  assert.ok(msg);
  assert.equal(msg.externalId, 'dingtalk:om_1');
  assert.equal(msg.receivedAs, 'user');
  assert.equal(msg.conversation?.id, 'cid_1');
  assert.equal(msg.conversation?.type, 'p2p');
  assert.equal(msg.sender.id, 'od_other');
  assert.equal(msg.sender.name, '张三');
  assert.equal(msg.body, '明天 18:00 前确认演示环境');
  assert.equal(msg.type, 'text');
  assert.equal(msg.createdAt, new Date(1_731_000_000_000).toISOString());

  const fileMsg = mapPersonalEventToMessage({
    ...base,
    messageId: 'om_file',
    content: JSON.stringify({ fileName: '周报.pdf', fileSize: 1024, mediaId: '@m1' }),
  });
  assert.equal(fileMsg!.type, 'file');
  assert.match(fileMsg!.body, /\[文件\] 周报\.pdf/);
  assert.equal(fileMsg!.attachments?.[0]?.name, '周报.pdf');

  const imageMsg = mapPersonalEventToMessage({ ...base, messageId: 'om_img', content: JSON.stringify({ fileName: '图.png' }) });
  assert.equal(imageMsg!.type, 'image');
  assert.equal(imageMsg!.body, '[图片] 图.png');

  const groupMsg = mapPersonalEventToMessage({ ...base, eventType: 'user_im_message_receive_group_all' });
  assert.equal(groupMsg!.conversation?.type, 'group');

  const selfMsg = mapPersonalEventToMessage({ ...base, senderOpenDingtalkId: 'od_self' }, { selfOpenDingtalkId: 'od_self' });
  assert.equal(selfMsg, null);
});

test('buildSendArgs / buildReplyArgs：不带 --title，保留 dws 默认 AI 角标，幂等键与文件参数正确', () => {
  const group = buildSendArgs({
    target: { conversationId: 'cid_1' },
    text: '收到',
    idempotencyKey: 'linkhub-t1',
  });
  assert.deepEqual(group, [
    'chat', 'message', 'send',
    '--conversation-id', 'cid_1',
    '--content', '收到',
    '--idempotency-key', 'linkhub-t1',
    '-f', 'json',
  ]);
  assert.ok(!group.includes('--title'), '不传 --title，避免覆盖正文展示');
  assert.ok(!group.includes('--ai-tag'), '保持 dws 默认 AI 角标（true），不显式关闭');

  const p2p = buildSendArgs({ target: { openDingtalkId: 'od_1' }, text: '你好' });
  assert.deepEqual(p2p.slice(3, 5), ['--open-dingtalk-id', 'od_1']);
  const p2pUser = buildSendArgs({ target: { userId: 'u1' }, text: '你好' });
  assert.deepEqual(p2pUser.slice(3, 5), ['--user', 'u1']);
  assert.throws(
    () => buildSendArgs({ target: {}, text: 'x' }),
    (e: unknown) => e instanceof DingtalkPersonalError && e.kind === 'validation',
  );

  const file = buildSendArgs({ target: { conversationId: 'cid_1' }, filePath: 'C:\\tmp\\a.pdf' });
  assert.deepEqual(file.slice(5), ['--msg-type', 'file', '--file', 'C:\\tmp\\a.pdf', '-f', 'json']);

  const reply = buildReplyArgs({
    conversationId: 'cid_1',
    refMessageId: 'om_1',
    refSenderOpenDingtalkId: 'od_1',
    text: '收到',
    idempotencyKey: 'k1',
  });
  assert.deepEqual(reply, [
    'chat', 'message', 'reply',
    '--group', 'cid_1',
    '--ref-msg-id', 'om_1',
    '--ref-sender', 'od_1',
    '--content', '收到',
    '--uuid', 'k1',
    '-f', 'json',
  ]);
});

test('mapSendResultJson：成功回执 / dry-run 拒绝 / 两种失败结构都是中文错误', () => {
  const success = mapSendResultJson(ok(JSON.stringify({
    ok: true,
    outcome: 'success',
    data: { openTaskId: 'task-1', executed: true },
  })));
  assert.equal(success.ok, true);
  assert.equal(success.platformReply, 'task-1');

  assert.throws(
    () => mapSendResultJson(ok(JSON.stringify({ ok: true, outcome: 'success', dry_run: true, data: {} }))),
    /dry-run/,
  );
  assert.throws(
    () => mapSendResultJson(ok(JSON.stringify({
      ok: false,
      outcome: 'failure',
      error: { type: 'validation', subtype: 'x', exit_code: 3, message: '目标无效' },
    }))),
    (e: unknown) => e instanceof DingtalkPersonalError && /目标无效/.test(e.message),
  );
  assert.throws(
    () => mapSendResultJson({ code: 5, stdout: JSON.stringify({ error: { category: 'internal', code: 5, message: 'cannot resolve' } }), stderr: '' }),
    /未登录|重新登录|授权/,
  );
});

test('mapSendResultJson：uuid 重复是幂等命中，按成功处理不抛错', () => {
  const repeated = mapSendResultJson({
    code: 1,
    stdout: JSON.stringify({
      ok: false,
      outcome: 'failure',
      error: {
        message:
          "sendPersonalMessageByServerPush error: Request is repeated with uuid 'linkhub-68606d8c-947e-466b-86b7-83b1e035e82a'.",
      },
    }),
    stderr: '',
  }, 'chat message reply');

  assert.equal(repeated.ok, true);
  // 幂等命中没有新的平台回执，不能伪造一个 ID 冒充新发送
  assert.equal(repeated.platformReply, undefined);
});

test('parseMediaContent：文件回推的 `[文件] 名称 fileId: …` 不再原样当正文', () => {
  const raw = '[文件] 灰烬之城 Ashen City.docx fileId: 3NwLYZXWywdamn7wU0ovKQmZJkyEqBQm 注意：如需下载使用dws drive download命令下载';
  const parsed = parseMediaContent(raw);
  assert.ok(parsed);
  assert.equal(parsed.type, 'file');
  // 正文只留可读部分：类型 + 文件名，fileId 与下载提示全部剥掉
  assert.equal(parsed.body, '[文件] 灰烬之城 Ashen City.docx');
  assert.equal(parsed.attachment?.name, '灰烬之城 Ashen City.docx');
  assert.doesNotMatch(parsed.body, /fileId|dws drive download/);

  // 图片同样一套模板
  const image = parseMediaContent('[图片] 截图.png fileId: abc 注意：如需下载使用dws drive download命令下载');
  assert.equal(image?.type, 'image');
  assert.equal(image?.body, '[图片] 截图.png');

  // 普通文本消息不受影响
  assert.equal(parseMediaContent('这个文件我下午发你'), undefined);
});

test('classifyDwsFailure：上传接口 401 / 业务错误不再误判成「本人身份未登录」', () => {
  // 真实踩过：发文件时上传接口返回 401，旧正则把 401 当登录过期，
  // 于是界面说「请重新登录」——用户重新登录也没用，因为根本不是登录问题。
  const upload = classifyDwsFailure({
    code: 1,
    stdout: JSON.stringify({
      ok: false,
      error: { type: 'api', upstream_code: 'OPEN_UPLOAD_FAILED', message: '上传失败：401 Unauthorized' },
    }),
    stderr: '',
  });
  assert.equal(upload.kind, 'unknown');
  assert.doesNotMatch(upload.message, /未登录/);
  assert.match(upload.message, /上传失败/);
  // 上游错误码要带出来，否则只剩一句无法排查的「未知错误」
  assert.match(upload.message, /OPEN_UPLOAD_FAILED/);
});

test('classifyDwsFailure：未登录 exit=5 / 没装 ENOENT / 超时 / 权限 / 脚本不存在', () => {
  assert.equal(
    classifyDwsFailure({ code: 5, stdout: '', stderr: 'load access token: reading secure data file' }).kind,
    'not-logged-in',
  );
  assert.match(classifyDwsFailure({ code: 5, stdout: '', stderr: 'x' }).message, /dws auth login/);
  assert.equal(classifyDwsFailure({ code: -1, stdout: '', stderr: '', spawnError: 'ENOENT' }).kind, 'not-installed');
  assert.equal(classifyDwsFailure({ code: 124, stdout: '', stderr: '', timedOut: true }).kind, 'timeout');
  assert.equal(
    classifyDwsFailure({ code: 1, stdout: '', stderr: 'permission denied: CLI 访问未开启' }).kind,
    'permission',
  );
  const moduleNotFound = classifyDwsFailure({
    code: 1,
    stdout: '',
    stderr: "Error: Cannot find module 'C:\\x\\scripts\\fake-dws.mjs'",
  });
  assert.equal(moduleNotFound.kind, 'not-installed');
  assert.match(moduleNotFound.message, /DWS_BIN/);
});

test('extractLoginHint：从输出里抓短授权 URL 与设备码', () => {
  const hint = extractLoginHint('请访问 https://fake-login.dingtalk.example/device 并输入设备码 FAKE-1234');
  assert.equal(hint?.url, 'https://fake-login.dingtalk.example/device');
  assert.equal(hint?.code, 'FAKE-1234');
  assert.equal(extractLoginHint('nothing here'), undefined);
});

// ---------------------------------------------------------------------------
// 客户端（注入 runner，不启子进程）
// ---------------------------------------------------------------------------

test('client：authStatus 30s 缓存 + force 刷新 + 未登录中文提示', async () => {
  let authCalls = 0;
  let authed = false;
  const runner: DwsRunner = async (args) => {
    if (args[0] === 'version') return ok('Version:        v1.0.68-beta.1\n');
    if (args.includes('auth') && args.includes('status')) {
      authCalls += 1;
      return ok(JSON.stringify({ success: true, authenticated: authed, message: authed ? '已登录' : '未登录' }));
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  const client = new DingtalkPersonalClient({ bin: 'dws', runner });
  const first = await client.authStatus();
  assert.equal(first.authenticated, false);
  assert.equal(first.available, true);
  assert.equal(authCalls, 1, '首次探测一次');
  const second = await client.authStatus();
  assert.equal(second.authenticated, false);
  assert.equal(authCalls, 1, '缓存期内不再探测');
  authed = true;
  const forced = await client.authStatus({ force: true });
  assert.equal(forced.authenticated, true);
  assert.equal(authCalls, 2, 'force 才重新探测');
  assert.match(client.loginCommand(), /^dws auth login/);
});

test('client：版本 + 发送文本/文件/引用回复参数正确（runner 注入）', async () => {
  const { runner, calls } = fakeRunner([
    ok('Version:        v1.0.68-beta.1\n'),
    ok(JSON.stringify({ ok: true, outcome: 'success', data: { openTaskId: 'task-1' } })),
    ok(JSON.stringify({ ok: true, outcome: 'success', data: { openTaskId: 'task-2' } })),
    ok(JSON.stringify({ ok: true, outcome: 'success', data: { openTaskId: 'task-3' } })),
  ]);
  const client = new DingtalkPersonalClient({ bin: 'dws', runner });
  assert.equal((await client.version()).version, 'v1.0.68-beta.1');
  const sent = await client.sendText({ target: { conversationId: 'cid_1' }, text: '收到', idempotencyKey: 'k1' });
  assert.equal(sent.platformReply, 'task-1');
  assert.ok(calls[1]!.includes('--conversation-id') && calls[1]!.includes('cid_1'));
  assert.ok(calls[1]!.includes('--idempotency-key') && calls[1]!.includes('k1'));

  const fileResult = await client.sendFile({ target: { conversationId: 'cid_1' }, filePath: 'C:\\tmp\\a.pdf' });
  assert.equal(fileResult.platformReply, 'task-2');
  assert.ok(calls[2]!.includes('--msg-type') && calls[2]!.includes('file'));

  const reply = await client.reply({
    conversationId: 'cid_1',
    refMessageId: 'om_1',
    refSenderOpenDingtalkId: 'od_1',
    text: '收到',
  });
  assert.equal(reply.platformReply, 'task-3');
  assert.ok(calls[3]!.includes('reply') && calls[3]!.includes('--ref-msg-id'));
});

test('client：runner 返回未登录 → 抛中文 DingtalkPersonalError（不产生假成功）', async () => {
  const { runner } = fakeRunner([
    ok('Version:        v1.0.68-beta.1\n'),
    { code: 5, stdout: '', stderr: 'load access token: reading secure data file' },
  ]);
  const client = new DingtalkPersonalClient({ bin: 'dws', runner });
  await client.version();
  await assert.rejects(
    () => client.sendText({ target: { conversationId: 'cid_1' }, text: 'x' }),
    (e: unknown) => e instanceof DingtalkPersonalError && e.kind === 'not-logged-in' && /未登录/.test(e.message),
  );
});

test('client：DWS_BIN 带参数时 loginCommand 保留脚本参数（不再退化成 node auth login）', () => {
  const client = new DingtalkPersonalClient({ bin: 'node scripts/fake-dws.mjs' });
  assert.match(client.loginCommand(), /scripts[\\/]fake-dws\.mjs auth login$/);
  const withProfile = new DingtalkPersonalClient({ bin: 'dws', profile: 'corp:user' });
  assert.equal(withProfile.loginCommand(), 'dws auth login --profile corp:user');
});

/** 造一个「可控假登录子进程」：可写 stdout/stderr、可主动 emit exit */
function makeFakeLoginChild(pid: number) {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child: any = Object.assign(new EventEmitter(), {
    pid,
    stdout,
    stderr,
    exitCode: null as number | null,
    killed: false,
    kill(this: any) {
      this.killed = true;
      return true;
    },
  });
  return child as {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    exitCode: number | null;
    killed: boolean;
    kill(): boolean;
    once: (event: string, fn: (...args: any[]) => void) => void;
    emit: (event: string, ...args: any[]) => void;
  };
}

/** startLogin 会先跑 dws version 做能力探测：注入 runner，单测不依赖本机 dws */
function loginRunner(args: string[]): DwsRunResult {
  return {
    code: 0,
    stdout: args[0] === 'version' ? 'Version: v1.0.68-beta.1\nBuild: test\n' : '{}',
    stderr: '',
  };
}

const BROWSER_URL = 'https://login.dingtalk.com/oauth2/auth?caller=dws&client_id=x&response_type=code'
  + '&redirect_uri=http%3A%2F%2F127.0.0.1%3A60520%2Fcallback&state=st';

test('extractLoginHint/parseLoginExpirySec：识别 loopback OAuth URL、设备验证页、有效期', () => {
  const browser = extractLoginHint('', `请在浏览器中完成登录：${BROWSER_URL}\n`);
  assert.equal(browser?.url, BROWSER_URL);
  assert.equal(pickLoginUrl(BROWSER_URL).url, BROWSER_URL);

  const device = extractLoginHint(
    '设备授权地址：https://login.dingtalk.com/oauth2/device/verify?user_code=ABCD-1234\n授权码将在 900 秒后过期\n',
  );
  assert.ok(device?.url?.includes('device/verify'));
  assert.equal(device?.code, 'ABCD-1234');
  assert.equal(device?.expiresInSec, 900);

  assert.equal(parseLoginExpirySec('授权码将在 15 分钟后过期'), 900);
  assert.equal(parseLoginExpirySec('expires_in: 600'), 600);
  assert.equal(parseLoginExpirySec('没有有效期信息'), undefined);
  // 兼容旧格式（设备码 + 自定义 URL）
  const legacy = extractLoginHint('请访问 https://fake-login.example/device 并输入设备码 FAKE-1234');
  assert.equal(legacy?.url, 'https://fake-login.example/device');
  assert.equal(legacy?.code, 'FAKE-1234');
});

test('client.startLogin("device")：解析设备码/URL/有效期，后台子进程不阻塞', async () => {
  const child = makeFakeLoginChild(4242);
  let spawnedArgs: string[] = [];
  const client = new DingtalkPersonalClient({
    bin: 'dws',
    loginHintWaitMs: 40,
    runner: async (args) => loginRunner(args),
    spawnImpl: (_file, args) => {
      spawnedArgs = args;
      setTimeout(() => {
        child.stderr.emit('data', Buffer.from(
          '设备授权地址：https://login.dingtalk.com/oauth2/device/verify?user_code=FAKE-9999\n授权码将在 900 秒后过期\n',
        ));
      }, 5);
      return child;
    },
  });
  const started = await client.startLogin('device');
  assert.equal(started.started, true);
  assert.equal(started.mode, 'device');
  assert.equal(started.requestedMode, 'device');
  assert.ok(spawnedArgs.includes('--device'));
  assert.ok(spawnedArgs.includes('--no-browser'));
  assert.ok(started.url?.includes('user_code=FAKE-9999'));
  assert.equal(started.code, 'FAKE-9999');
  assert.equal(started.expiresInSec, DEFAULT_DEVICE_EXPIRES_SEC);
  assert.ok(started.expiresAt);
  assert.ok(started.loginId);
  assert.match(started.instructions, /设备码|授权码/);
  assert.equal(client.loginInProgress(), true);
  client.dispose();
  assert.equal(client.loginInProgress(), false);
});

test('client.startLogin("auto")：默认优先浏览器 loopback（不加 --no-browser），600s 窗口', async () => {
  const child = makeFakeLoginChild(5001);
  const spawned: string[][] = [];
  const client = new DingtalkPersonalClient({
    bin: 'dws',
    loginHintWaitMs: 40,
    runner: async (args) => loginRunner(args),
    spawnImpl: (_file, args) => {
      spawned.push(args);
      setTimeout(() => child.stderr.emit('data', Buffer.from(`请在浏览器完成登录：${BROWSER_URL}\n`)), 5);
      return child;
    },
  });
  const started = await client.startLogin();
  assert.equal(started.mode, 'browser', 'auto 默认应走浏览器 loopback');
  assert.equal(started.requestedMode, 'auto');
  assert.equal(spawned.length, 1);
  assert.ok(!spawned[0]!.includes('--device'));
  assert.ok(!spawned[0]!.includes('--no-browser'), 'browser 模式不加 --no-browser（让 dws 自动开浏览器）');
  assert.equal(started.url, BROWSER_URL);
  assert.equal(started.expiresInSec, DEFAULT_BROWSER_EXPIRES_SEC);
  assert.match(started.instructions, /浏览器|127\.0\.0\.1/);
  assert.ok((started.expiresInSec ?? 0) > 0);
  assert.equal(BROWSER_LOGIN_HINT_WAIT_MS >= 5_000, true);
  client.dispose();
});

test('client.startLogin("auto")：浏览器方式启动失败 → 自动回退设备码，并在指引里说明', async () => {
  const browserChild = makeFakeLoginChild(6001);
  const deviceChild = makeFakeLoginChild(6002);
  const spawned: string[][] = [];
  const client = new DingtalkPersonalClient({
    bin: 'dws',
    loginHintWaitMs: 40,
    runner: async (args) => loginRunner(args),
    spawnImpl: (_file, args) => {
      spawned.push(args);
      if (spawned.length === 1) {
        setTimeout(() => {
          browserChild.stderr.emit('data', Buffer.from('unknown flag: --no-browser\n'));
          browserChild.exitCode = 1;
          browserChild.emit('exit', 1, null);
        }, 5);
        return browserChild;
      }
      setTimeout(() => {
        deviceChild.stderr.emit('data', Buffer.from(
          '设备授权地址：https://login.dingtalk.com/oauth2/device/verify?user_code=ABCD-9876\n授权码将在 900 秒后过期\n',
        ));
      }, 5);
      return deviceChild;
    },
  });
  const started = await client.startLogin('auto');
  assert.equal(started.mode, 'device', '浏览器启动失败应回退 device');
  assert.equal(started.requestedMode, 'auto');
  assert.equal(spawned.length, 2);
  assert.ok(spawned[1]!.includes('--device'));
  assert.match(started.instructions, /自动改用设备码/);
  assert.equal(started.code, 'ABCD-9876');
  client.dispose();
});

test('client.startLogin：同模式重复调用复用会话（只有 1 个 child）；force/换模式会杀掉旧 child', async () => {
  const children = [makeFakeLoginChild(7001), makeFakeLoginChild(7002)];
  const spawned: string[][] = [];
  const client = new DingtalkPersonalClient({
    bin: 'dws',
    loginHintWaitMs: 30,
    runner: async (args) => loginRunner(args),
    spawnImpl: (_file, args) => {
      spawned.push(args);
      const child = children[spawned.length - 1]!;
      setTimeout(() => child.stderr.emit('data', Buffer.from(
        '设备授权地址：https://login.dingtalk.com/oauth2/device/verify?user_code=FAKE-1111\n授权码将在 900 秒后过期\n',
      )), 5);
      return child;
    },
  });
  const first = await client.startLogin('device');
  assert.equal(spawned.length, 1);
  const again = await client.startLogin('device');
  assert.equal(spawned.length, 1, '同模式重复调用不得产生第二个 child');
  assert.equal(again.loginId, first.loginId);

  const forced = await client.startLogin('device', { force: true });
  assert.equal(spawned.length, 2, 'force 应重新起 child');
  assert.notEqual(forced.loginId, first.loginId);
  assert.equal(children[0]!.killed, true, '旧 child 必须被终止');
  client.dispose();
});

test('client.startLogin：child 退出后清理会话（旧设备码不再展示），并通知结束回调', async () => {
  const child = makeFakeLoginChild(8001);
  const finished: { mode: string; exitCode?: number | null }[] = [];
  const client = new DingtalkPersonalClient({
    bin: 'dws',
    loginHintWaitMs: 30,
    runner: async (args) => loginRunner(args),
    spawnImpl: () => {
      setTimeout(() => child.stderr.emit('data', Buffer.from(
        '设备授权地址：https://login.dingtalk.com/oauth2/device/verify?user_code=FAKE-2222\n授权码将在 900 秒后过期\n',
      )), 5);
      return child;
    },
  });
  client.setLoginFinishedHandler((info) => finished.push({ mode: info.mode, exitCode: info.exitCode }));
  await client.startLogin('device');
  assert.ok(client.currentLogin(), '进行中应能读到会话');
  child.exitCode = 0;
  child.emit('exit', 0, null);
  assert.equal(client.loginInProgress(), false);
  assert.equal(client.currentLogin(), undefined, 'child 退出后不得继续展示旧设备码');
  assert.equal(finished.length, 1, '结束回调必须触发（接收通道协调器依赖它）');
  assert.equal(finished[0]!.mode, 'device');
  client.dispose();
});

test('client.startLogin：有效期过后自动清理会话（懒判定，避免旧码一直展示）', async () => {
  let now = 1_700_000_000_000;
  const child = makeFakeLoginChild(9001);
  const client = new DingtalkPersonalClient({
    bin: 'dws',
    loginHintWaitMs: 30,
    now: () => now,
    runner: async (args) => loginRunner(args),
    spawnImpl: () => {
      setTimeout(() => child.stderr.emit('data', Buffer.from(
        '设备授权地址：https://login.dingtalk.com/oauth2/device/verify?user_code=FAKE-3333\n授权码将在 1 秒后过期\n',
      )), 5);
      return child;
    },
  });
  const started = await client.startLogin('device');
  assert.equal(started.expiresInSec, 1);
  now += 2_000;
  assert.equal(client.currentLogin(), undefined, '过期后会话必须清理');
  assert.equal(client.loginInProgress(), false);
  assert.equal(child.killed, true, '过期后应终止登录子进程');
  client.dispose();
});

// ---------------------------------------------------------------------------
// fake-dws 真子进程冒烟
// ---------------------------------------------------------------------------

test('fake-dws 冒烟：version / auth status / profile / 发送（真子进程，不联网）', async () => {
  setFakeEnv();
  const client = new DingtalkPersonalClient({ bin: `node ${FAKE_DWS}` });
  const version = await client.version();
  assert.equal(version.version, 'v1.0.68-beta.1');

  const status = await client.authStatus({ force: true });
  assert.equal(status.available, true);
  assert.equal(status.authenticated, true, 'fake-dws 默认已登录');
  assert.equal(status.version, 'v1.0.68-beta.1');

  const profiles = await client.profiles();
  assert.equal(profiles[0]?.displayName, '张三（模拟）');

  const sent = await client.sendText({
    target: { conversationId: 'cid-fake' },
    text: 'fake-dws 冒烟：本人身份发送',
    idempotencyKey: 'k-smoke',
  });
  assert.equal(sent.ok, true);
  assert.ok(sent.platformReply?.startsWith('fake-open-task-'));
  const logFile = process.env.FAKE_DWS_SENT_LOG!;
  const log = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 1);
  assert.match(JSON.stringify(log[0]), /fake-dws 冒烟/);

  // 文件发送：本地文件存在才通过校验
  const dir = tempDir();
  const filePath = join(dir, 'demo.txt');
  writeFileSync(filePath, 'hello', 'utf8');
  const fileOutcome = await client.sendFile({ target: { conversationId: 'cid-fake' }, filePath });
  assert.equal(fileOutcome.ok, true);
});

test('fake-dws 冒烟：未登录/失败模式映射成中文错误', async () => {
  setFakeEnv({ FAKE_DWS_AUTHENTICATED: 'false' });
  const client = new DingtalkPersonalClient({ bin: `node ${FAKE_DWS}` });
  const status = await client.authStatus({ force: true });
  assert.equal(status.authenticated, false);

  process.env.FAKE_DWS_AUTHENTICATED = 'true';
  process.env.FAKE_DWS_FAIL = 'not-logged-in';
  try {
    await assert.rejects(
      () => client.sendText({ target: { conversationId: 'cid-fake' }, text: 'x' }),
      (e: unknown) => e instanceof DingtalkPersonalError && e.kind === 'not-logged-in',
    );
  } finally {
    delete process.env.FAKE_DWS_FAIL;
  }
});

test('parseSelfProfileJson / client.getSelfOpenDingtalkId：真实 get-self 不返回 openDingTalkId（best-effort 不自环过滤）', async () => {
  // 真实 v1.0.68 输出：{result:[{isAdmin, orgEmployeeModel:{corpId,orgUserName,userId,depts}}]}，无 openDingTalkId
  const real = parseSelfProfileJson(JSON.stringify({
    result: [{ isAdmin: true, orgEmployeeModel: { corpId: 'c1', orgUserName: '陈', userId: 'u1', depts: [] } }],
  }));
  assert.equal(real.openDingtalkId, undefined);
  assert.equal(real.displayName, '陈');
  assert.equal(real.userId, 'u1');

  // 旧版/模拟格式的 openDingTalkId 仍兼容（未来 dws 返回时自动启用自环过滤）
  assert.equal(parseSelfProfileJson('{"ok":true,"data":{"openDingTalkId":"od_self","displayName":"我"}}').openDingtalkId, 'od_self');
  assert.equal(parseSelfProfileJson('{"open_dingtalk_id":"od_2"}').openDingtalkId, 'od_2');
  assert.equal(parseSelfProfileJson('not-json').openDingtalkId, undefined);

  setFakeEnv();
  const client = new DingtalkPersonalClient({ bin: `node ${FAKE_DWS}` });
  assert.equal(await client.getSelfOpenDingtalkId(), undefined, 'fake 与真实一致：不返回 openDingTalkId');
  assert.equal(client.peekSelfOpenDingtalkId(), undefined);
  client.invalidateStatus();
  assert.equal(client.peekSelfOpenDingtalkId(), undefined);
});


test('fake-dws 与真实 CLI 一致：event +listen-im 拒绝 --flatten（exit 3 unknown flag）', async () => {
  setFakeEnv();
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [
      FAKE_DWS, 'event', '+listen-im', '--kind', 'all-direct', '--events', 'message', '--flatten', '-f', 'ndjson', '-y',
    ], { cwd: process.cwd(), env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 3, '应像真实 dws 一样 exit 3');
  assert.match(result.stderr, /unknown flag: --flatten/);
  assert.match(result.stderr, /"reason":\s*"unknown_flag"|unknown_flag/);
  assert.ok(!result.stdout.startsWith('{'), '不得输出事件，应直接拒绝');
});

test('NEW-P2-2 fake-dws 默认只推 5 条示例事件后停止推流（进程保持存活）', async () => {
  setFakeEnv({ FAKE_DWS_EVENT_INTERVAL_MS: '40' });
  delete process.env.FAKE_DWS_MAX_EVENTS;
  const run = (args: string[]): Promise<{ lines: string[]; code: number | null; stderr: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [FAKE_DWS, ...args], {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines: string[] = [];
    let stderr = '';
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += String(d);
      for (;;) {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim().startsWith('{')) lines.push(line);
      }
    });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('close', (code) => resolve({ lines, code, stderr }));
  });

  // 默认：--duration 让进程在有界时间内退出，验证「只推 5 条后不再推」
  const def = await run(['event', '+listen-im', '--kind', 'all-direct', '--events', 'message', '-f', 'ndjson', '--duration', '1200ms']);
  assert.equal(def.lines.length, 5, `默认应只推 5 条，实际 ${def.lines.length}`);
  assert.equal(def.code, 0);
  assert.match(def.stderr, /默认上限/);

  // 显式 --max-events 行为不变
  const explicit = await run(['event', '+listen-im', '--kind', 'all-direct', '--events', 'message', '-f', 'ndjson', '--max-events', '2']);
  assert.equal(explicit.lines.length, 2);
  assert.equal(explicit.code, 0);
});


test('NEW-P2-2 默认模式推完 5 条后进程必须保持存活（无 pending handle 会 exit 0 → 监管器反复重启）', async () => {
  setFakeEnv({ FAKE_DWS_EVENT_INTERVAL_MS: '40' });
  delete process.env.FAKE_DWS_MAX_EVENTS;
  const child = spawn(process.execPath, [
    FAKE_DWS, 'event', '+listen-im', '--kind', 'all-direct', '--events', 'message', '-f', 'ndjson',
  ], {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const lines: string[] = [];
  let stderr = '';
  child.stdout.on('data', (d) => {
    buf += String(d);
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim().startsWith('{')) lines.push(line);
    }
  });
  child.stderr.on('data', (d) => { stderr += String(d); });
  const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  try {
    // 5 条 × 40ms ≈ 200ms + 首条 300ms 延迟；并行跑测试时机器负载高，改为轮询等齐 5 条（最多 5s），
    // 再短暂等待确认推完默认上限后进程仍存活（不再用固定 1.2s 睡等，避免偶发少 1 条）。
    const deadline = Date.now() + 5_000;
    while (lines.length < 5 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(lines.length, 5, `默认应只推 5 条，实际 ${lines.length}`);
    assert.equal(child.exitCode, null, '推完默认上限后进程必须保持存活（exitCode=null）');
    assert.match(stderr, /默认上限/);
  } finally {
    child.kill('SIGTERM');
  }
  const code = await closed;
  // Windows 上 Node 的 kill('SIGTERM') 实际是 TerminateProcess（无 POSIX 信号语义），
  // close 回调拿到 code=null / signal='SIGTERM'；POSIX 下才是 exit 0。两者都算「已退出」。
  assert.ok(code === 0 || code === null, `SIGTERM 后进程应退出（实际 code=${code}）`);
});
