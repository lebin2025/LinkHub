/**
 * 飞书历史导入服务单测：注入假令牌/会话/消息，完全不联网。
 * 覆盖：7/30 天窗口与非法天数、多轮分页与每会话上限、映射跳过、importedHistory、
 * 幂等、单会话失败继续、token/列表失败中文错误、隔离档 owner scope、不读写水位文件。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Platform, type UnifiedMessage } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { config } from '../config';
import { platformAccountOwner } from './platformAccountIsolation';
import {
  FeishuUserReceiveError,
  type FeishuChat,
  type FeishuSelfUserInfo,
  type FeishuUserMessageRaw,
} from '../connectors/feishuUserReceive';
import {
  FeishuHistoryError,
  importFeishuHistory,
  resolveFeishuHistoryWindow,
  type FeishuHistoryDeps,
} from './feishuHistory';
import { makeTempDir } from '../utils/tempDir';

const ORIGINAL_ISOLATION = process.env.LINKHUB_ACCOUNT_ISOLATION;
process.env.LINKHUB_ACCOUNT_ISOLATION = 'false';
after(() => {
  if (ORIGINAL_ISOLATION === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
  else process.env.LINKHUB_ACCOUNT_ISOLATION = ORIGINAL_ISOLATION;
});

const NOW = Date.parse('2026-12-16T15:00:00+08:00');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SELF = 'ou_self_history';

const P2P: FeishuChat = { chatId: 'oc_hist_p2p', name: '李四', chatMode: 'p2p' };
const GROUP: FeishuChat = { chatId: 'oc_hist_group', name: '项目群', chatMode: 'group' };

function makeSvc() {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService({ mode: 'mock' }), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  return { repo, svc };
}

function rawText(
  id: string,
  ms: number,
  text: string,
  patch: Partial<FeishuUserMessageRaw> = {},
): FeishuUserMessageRaw {
  return {
    message_id: id,
    create_time: String(ms),
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: 'ou_other', id_type: 'open_id', sender_type: 'user' },
    ...patch,
  };
}

interface HarnessOptions {
  chats?: FeishuChat[];
  messagesByChat?: Record<string, FeishuUserMessageRaw[]>;
  selfOpenId?: string;
  token?: string;
  tokenError?: Error;
  chatsError?: Error;
  chatErrors?: Record<string, Error>;
  selfInfoError?: Error;
  pageSize?: number;
}

/** 假飞书接口：与 fetchChatMessages 一样按 start_time(秒) 过滤并按 pageSize 截断。 */
function makeHarness(o: HarnessOptions = {}) {
  const chats = o.chats ?? [P2P];
  const messagesByChat = o.messagesByChat ?? {};
  const pageSize = o.pageSize ?? 150;
  const fetchCalls: Array<{ chatId: string; startTimeSec?: number }> = [];
  const owners: Array<{ where: string; owner: string | undefined }> = [];
  let chatsArgs: { baseUrl?: string; maxChats?: number } | undefined;
  let tokenOwner: string | undefined;
  const deps: FeishuHistoryDeps = {
    getToken: async () => {
      tokenOwner = platformAccountOwner();
      if (o.tokenError) throw o.tokenError;
      return o.token ?? 'test-token';
    },
    getSelfInfo: async (): Promise<FeishuSelfUserInfo> => {
      owners.push({ where: 'getSelfInfo', owner: platformAccountOwner() });
      if (o.selfInfoError) throw o.selfInfoError;
      return { openId: o.selfOpenId ?? SELF, name: '我' };
    },
    fetchChats: async (_token, opts) => {
      owners.push({ where: 'fetchChats', owner: platformAccountOwner() });
      chatsArgs = opts;
      if (o.chatsError) throw o.chatsError;
      return { chats, pages: 1, truncated: false };
    },
    fetchMessages: async (_token, chatId, opts) => {
      fetchCalls.push({ chatId, startTimeSec: opts?.startTimeSec });
      owners.push({ where: 'fetchMessages', owner: platformAccountOwner() });
      const failure = o.chatErrors?.[chatId];
      if (failure) throw failure;
      const all = messagesByChat[chatId] ?? [];
      const fromStart = all.filter((m) => Number(m.create_time) >= (opts?.startTimeSec ?? 0) * 1000);
      const messages = fromStart.slice(0, pageSize);
      const maxCreateTimeMs = messages.reduce<number | undefined>((max, m) => {
        const t = Number(m.create_time);
        return Number.isFinite(t) && t > 0 && (max === undefined || t > max) ? t : max;
      }, undefined);
      return { messages, pages: 1, ...(maxCreateTimeMs !== undefined ? { maxCreateTimeMs } : {}) };
    },
  };
  return { deps, fetchCalls, owners, chatsArgs: () => chatsArgs, tokenOwner: () => tokenOwner };
}

test('resolveFeishuHistoryWindow：7 天 / 30 天窗口、默认值与非法天数', () => {
  assert.deepEqual(resolveFeishuHistoryWindow({ days: 7, now: NOW }), {
    days: 7, hours: 168, startMs: NOW - 7 * DAY, endMs: NOW,
  });
  const month = resolveFeishuHistoryWindow({ days: 30, now: NOW });
  assert.equal(month.startMs, NOW - 30 * DAY);
  assert.equal(month.days, 30);
  assert.equal(month.hours, 720);
  // 不传 days 默认 7 天
  assert.equal(resolveFeishuHistoryWindow({ now: NOW }).days, 7);

  for (const bad of [0, 31, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => resolveFeishuHistoryWindow({ days: bad, now: NOW }),
      (e: unknown) => e instanceof FeishuHistoryError && /1–30/.test(e.message),
    );
  }
  // 显式窗口（测试用）
  const explicit = resolveFeishuHistoryWindow({ startMs: NOW - 2 * HOUR, endMs: NOW, now: NOW });
  assert.equal(explicit.startMs, NOW - 2 * HOUR);
  assert.equal(explicit.endMs, NOW);
  assert.equal(explicit.hours, 2);
  assert.throws(
    () => resolveFeishuHistoryWindow({ startMs: NOW, endMs: NOW - 1, now: NOW }),
    /结束时间必须晚于开始时间/,
  );
  assert.throws(
    () => resolveFeishuHistoryWindow({ startMs: NOW - 31 * DAY, endMs: NOW, now: NOW }),
    /最长 30 天/,
  );
});

test('importFeishuHistory：非法天数在请求平台之前就报中文错误', async () => {
  const { svc } = makeSvc();
  let tokenCalls = 0;
  const deps: FeishuHistoryDeps = {
    getToken: async () => { tokenCalls += 1; return 't'; },
    getSelfInfo: async () => ({ openId: SELF }),
    fetchChats: async () => ({ chats: [], pages: 0, truncated: false }),
    fetchMessages: async () => ({ messages: [], pages: 0 }),
  };
  for (const days of [0, 31, 2.5]) {
    await assert.rejects(
      () => importFeishuHistory(svc, { days, now: NOW, deps, log: () => {} }),
      (e: unknown) => e instanceof FeishuHistoryError && /1–30/.test(e.message),
    );
  }
  assert.equal(tokenCalls, 0);
});

test('importFeishuHistory：超过单次 150 条会续拉；有窗口/上限/日志口径；非隔离档忽略 ownerId', async () => {
  const { repo, svc } = makeSvc();
  const base = NOW - 10 * HOUR; // 对齐到整秒，便于断言 start_time
  const many = Array.from({ length: 160 }, (_, i) =>
    rawText(`om_many_${i}`, base + i * 1000, `历史消息 ${i}`));
  const h = makeHarness({ chats: [P2P], messagesByChat: { [P2P.chatId]: many } });
  const logs: string[] = [];
  const summary = await importFeishuHistory(svc, {
    days: 7, now: NOW, ownerId: 'should-be-ignored-outside-isolation', deps: h.deps, log: (l) => logs.push(l),
  });

  assert.deepEqual(Object.keys(summary).sort(), [
    'added', 'conversations', 'days', 'duplicates', 'durationMs', 'errors',
    'failedConversations', 'fetchedMessages', 'hours', 'skipped',
  ]);
  assert.equal(summary.days, 7);
  assert.equal(summary.hours, 168);
  assert.equal(summary.conversations, 1);
  assert.equal(summary.fetchedMessages, 160);
  assert.equal(summary.added, 160);
  assert.equal(summary.duplicates, 0);
  assert.equal(summary.skipped, 0);
  assert.equal(summary.failedConversations, 0);
  assert.deepEqual(summary.errors, []);
  assert.ok(summary.durationMs >= 0);

  const stored = repo.list({ platform: Platform.FEISHU });
  assert.equal(stored.length, 160);
  assert.ok(stored.every((m) => m.importedHistory === true));
  assert.ok(stored.every((m) => m.receivedAs === 'user'));
  // 非隔离档：ownerId 被忽略，externalId 保持裸 message_id
  assert.ok(stored.every((m) => m.ownerId === undefined));
  const first = stored.find((m) => m.externalId === 'om_many_0')!;
  assert.equal(first.body, '历史消息 0');
  assert.equal(first.conversation?.type, 'p2p');
  assert.equal(first.conversation?.title, '李四');
  const last = stored.find((m) => m.externalId === 'om_many_159')!;
  assert.equal(last.createdAt, new Date(base + 159 * 1000).toISOString());

  // 第一轮从窗口起点拉；第二轮从上一轮最大时间所在秒继续，直到 160 条都取到。
  assert.ok(h.fetchCalls.length >= 2, '超过单次 150 条必须续拉');
  assert.equal(h.fetchCalls[0]!.chatId, P2P.chatId);
  assert.equal(h.fetchCalls[0]!.startTimeSec, Math.floor((NOW - 7 * DAY) / 1000));
  assert.equal(h.fetchCalls[1]!.startTimeSec, Math.floor((base + 149 * 1000) / 1000));
  // 会话列表参数：baseUrl 取配置，maxChats 2000
  assert.equal(h.chatsArgs()?.baseUrl, config.platforms.feishu.baseUrl);
  assert.equal(h.chatsArgs()?.maxChats, 2000);
  // 日志统一前缀，且绝不打印消息正文
  assert.ok(logs.length > 0);
  assert.ok(logs.every((line) => line.startsWith('[feishu-history]')));
  assert.ok(logs.some((line) => /完成：会话 1/.test(line)));
  assert.ok(logs.every((line) => !line.includes('历史消息 0') && !line.includes('历史消息 159')));
});

test('importFeishuHistory：映射跳过自己/撤回/系统/未知类型/空正文；默认群普通消息也导入；打 importedHistory 且幂等', async () => {
  const { repo, svc } = makeSvc();
  const oldGroups = config.identity.feishu.groupIds;
  config.identity.feishu.groupIds = [];
  try {
    const t0 = NOW - 5 * HOUR;
    const p2pMessages: FeishuUserMessageRaw[] = [
      rawText('om_p1', t0, '单聊历史一'),
      rawText('om_p2', t0 + 1000, '自己发的不导入', {
        sender: { id: SELF, id_type: 'open_id', sender_type: 'user' },
      }),
      rawText('om_p3', t0 + 2000, '撤回的不导入', { deleted: true }),
      rawText('om_p4', t0 + 3000, '系统消息不导入', {
        sender: { id: 'sys', id_type: 'open_id', sender_type: 'system' },
      }),
      rawText('om_p5', t0 + 4000, '单聊历史二'),
      rawText('om_p6', t0 + 5000, '未知类型不导入', { msg_type: 'mystery' }),
      rawText('om_p7', t0 + 6000, '   '),
    ];
    const groupMessages: FeishuUserMessageRaw[] = [
      rawText('om_g1', NOW - 4 * HOUR, '群里普通消息也导入'),
      rawText('om_g2', NOW - 4 * HOUR + 1000, '群里@我的消息', {
        mentions: [{ id: { open_id: SELF }, name: '我' }],
      }),
    ];
    const h = makeHarness({
      chats: [P2P, GROUP],
      messagesByChat: { [P2P.chatId]: p2pMessages, [GROUP.chatId]: groupMessages },
    });
    const logs: string[] = [];
    const summary = await importFeishuHistory(svc, {
      days: 7, now: NOW, deps: h.deps, log: (l) => logs.push(l),
    });
    assert.equal(summary.conversations, 2);
    assert.equal(summary.fetchedMessages, 9);
    assert.equal(summary.added, 4);
    assert.equal(summary.duplicates, 0);
    assert.equal(summary.skipped, 5);
    assert.equal(summary.failedConversations, 0);
    assert.deepEqual(summary.errors, []);

    const stored = repo.list({ platform: Platform.FEISHU });
    assert.deepEqual(stored.map((m) => m.externalId).sort(), ['om_g1', 'om_g2', 'om_p1', 'om_p5']);
    assert.ok(stored.every((m) => m.importedHistory === true));
    assert.ok(stored.every((m) => m.intent === undefined), '历史导入不应触发 AI 意图识别');
    const groupMsg = stored.find((m) => m.externalId === 'om_g2')!;
    assert.equal(groupMsg.conversation?.type, 'group');
    assert.equal(groupMsg.conversation?.title, '项目群');
    assert.equal(groupMsg.body, '群里@我的消息');
    const plainGroup = stored.find((m) => m.externalId === 'om_g1')!;
    assert.equal(plainGroup.body, '群里普通消息也导入');

    // 入库走 history_import trace，不触发自动回复/富化
    for (const msg of stored) {
      const events = repo.getLoopLog(msg.traceId);
      assert.ok(events.some((e) => e.event === 'received'));
      const history = events.find((e) => e.event === 'history_import');
      assert.ok(history, '应写 history_import trace');
      assert.match(history!.detail ?? '', /不触发自动回复或自动云端分析/);
      assert.equal(events.some((e) => e.event === 'auto_reply'), false);
    }
    assert.ok(logs.every((line) => line.startsWith('[feishu-history]')));
    assert.ok(logs.every((line) => !line.includes('单聊历史一') && !line.includes('群里@我的消息')));

    // 再跑一次：全部靠入库幂等去重，不新增
    const again = await importFeishuHistory(svc, {
      days: 7, now: NOW, deps: h.deps, log: () => {},
    });
    assert.equal(again.fetchedMessages, 9);
    assert.equal(again.added, 0);
    assert.equal(again.duplicates, 4);
    assert.equal(again.skipped, 5);
    assert.equal(repo.list({ platform: Platform.FEISHU }).length, 4);
  } finally {
    config.identity.feishu.groupIds = oldGroups;
  }
});

test('importFeishuHistory：每会话上限 maxPerChat 生效并停止续拉', async () => {
  const { repo, svc } = makeSvc();
  const base = NOW - 20 * HOUR;
  const many = Array.from({ length: 400 }, (_, i) =>
    rawText(`om_cap_${i}`, base + i * 1000, `上限消息 ${i}`));
  const h = makeHarness({ chats: [P2P], messagesByChat: { [P2P.chatId]: many } });
  const logs: string[] = [];
  const summary = await importFeishuHistory(svc, {
    days: 7, now: NOW, maxPerChat: 200, deps: h.deps, log: (l) => logs.push(l),
  });
  assert.equal(summary.fetchedMessages, 200);
  assert.equal(summary.added, 200);
  assert.equal(summary.skipped, 0);
  assert.equal(repo.list({ platform: Platform.FEISHU }).length, 200);
  assert.ok(h.fetchCalls.length >= 2);
  assert.ok(logs.some((line) => line.includes('达到每会话上限 200 条')));
});

test('importFeishuHistory：单个会话失败不中断其它会话，错误记录可读', async () => {
  const { repo, svc } = makeSvc();
  const badGeneric: FeishuChat = { chatId: 'oc_hist_bad1', name: '坏会话一', chatMode: 'p2p' };
  const badPermission: FeishuChat = { chatId: 'oc_hist_bad2', name: '坏会话二', chatMode: 'p2p' };
  const h = makeHarness({
    chats: [badGeneric, badPermission, P2P],
    messagesByChat: { [P2P.chatId]: [rawText('om_ok_1', NOW - HOUR, '正常消息')] },
    chatErrors: {
      [badGeneric.chatId]: new Error('模拟会话读取失败'),
      [badPermission.chatId]: new FeishuUserReceiveError(
        '飞书用户身份缺少「读消息」权限（错误码 99991672）：请重新授权',
        { kind: 'permission', code: 99991672 },
      ),
    },
  });
  const logs: string[] = [];
  const summary = await importFeishuHistory(svc, {
    days: 7, now: NOW, deps: h.deps, log: (l) => logs.push(l),
  });
  assert.equal(summary.conversations, 3);
  assert.equal(summary.failedConversations, 2);
  assert.equal(summary.added, 1);
  assert.equal(summary.fetchedMessages, 1);
  assert.equal(summary.errors.length, 2);
  assert.match(summary.errors[0]!, /会话「坏会话一」读取失败：模拟会话读取失败/);
  assert.match(summary.errors[1]!, /读消息」权限/);
  assert.equal(repo.list({ platform: Platform.FEISHU }).length, 1);
  assert.ok(logs.some((line) => line.startsWith('[feishu-history]') && line.includes('坏会话一')));
});

test('importFeishuHistory：未连接 / 取令牌失败给中文错误，不写任何消息', async () => {
  const { repo, svc } = makeSvc();
  await assert.rejects(
    () => importFeishuHistory(svc, {
      days: 7, now: NOW, log: () => {},
      deps: { getToken: async () => { throw new Error('no token'); } },
    }),
    (e: unknown) => e instanceof FeishuHistoryError
      && e.status === 400
      && e.message === '飞书还没连接，请先完成飞书授权再导入。',
  );
  await assert.rejects(
    () => importFeishuHistory(svc, {
      days: 7, now: NOW, log: () => {},
      deps: { getToken: async () => '   ' },
    }),
    /飞书还没连接，请先完成飞书授权再导入/,
  );
  assert.equal(repo.list().length, 0);
});

test('importFeishuHistory：会话列表失败抛中文错误，权限错误 400、网络错误 500', async () => {
  const { svc } = makeSvc();
  const denied = makeHarness({
    chatsError: new FeishuUserReceiveError(
      '飞书用户身份缺少「读消息」权限（错误码 99991672）：请开通权限后重新授权',
      { kind: 'permission', code: 99991672 },
    ),
  });
  await assert.rejects(
    () => importFeishuHistory(svc, { days: 7, now: NOW, deps: denied.deps, log: () => {} }),
    (e: unknown) => e instanceof FeishuHistoryError
      && e.status === 400
      && /读取飞书会话列表失败/.test(e.message)
      && /读消息」权限/.test(e.message),
  );
  const network = makeHarness({
    chatsError: new FeishuUserReceiveError('飞书接口超时（10s）：请检查网络/代理是否可达 open.feishu.cn', { kind: 'network' }),
  });
  await assert.rejects(
    () => importFeishuHistory(svc, { days: 7, now: NOW, deps: network.deps, log: () => {} }),
    (e: unknown) => e instanceof FeishuHistoryError
      && e.status === 500
      && /读取飞书会话列表失败/.test(e.message),
  );
});

test('importFeishuHistory：隔离档必须在 owner scope 内取令牌/拉取/入库，不同 owner 互不幂等', async () => {
  const { repo, svc } = makeSvc();
  process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  try {
    // 没有 owner 上下文：中文错误，且不访问平台
    const h0 = makeHarness({
      chats: [P2P], messagesByChat: { [P2P.chatId]: [rawText('om_iso_0', NOW - HOUR, '隔离消息')] },
    });
    await assert.rejects(
      () => importFeishuHistory(svc, { days: 7, now: NOW, deps: h0.deps, log: () => {} }),
      (e: unknown) => e instanceof FeishuHistoryError && /请先登录自己的 LinkHub 账号/.test(e.message),
    );
    assert.equal(h0.tokenOwner(), undefined);
    assert.deepEqual(h0.owners, []);
    assert.equal(repo.list().length, 0);

    // owner-a：token / 会话 / 消息 / 入库全部在 owner-a scope 内
    const hA = makeHarness({
      chats: [P2P], messagesByChat: { [P2P.chatId]: [rawText('om_iso_a', NOW - HOUR, '甲的消息')] },
    });
    const ingestOwners: Array<string | undefined> = [];
    const proxy = {
      ingestUnified: async (platform: Platform, msg: UnifiedMessage, ownerId?: string) => {
        ingestOwners.push(platformAccountOwner());
        return svc.ingestUnified(platform, msg, ownerId);
      },
    } as unknown as MessageService;
    const summaryA = await importFeishuHistory(proxy, {
      ownerId: 'owner-a', days: 7, now: NOW, deps: hA.deps, log: () => {},
    });
    assert.equal(summaryA.added, 1);
    assert.equal(hA.tokenOwner(), 'owner-a');
    assert.ok(hA.owners.length >= 3, '本人信息/会话列表/会话消息都应在 owner scope 内调用');
    assert.ok(hA.owners.every((o) => o.owner === 'owner-a'), '拉取链路的每次调用都必须带当前 owner scope');
    assert.deepEqual(ingestOwners, ['owner-a']);
    assert.equal(platformAccountOwner(), undefined, '导入结束后不能残留 owner scope');

    const storedA = repo.list({ platform: Platform.FEISHU });
    assert.equal(storedA.length, 1);
    assert.equal(storedA[0]!.ownerId, 'owner-a');
    assert.ok(storedA[0]!.externalId.startsWith('lh-owner-v1:'));
    assert.ok(storedA[0]!.externalId.endsWith(':om_iso_a'));
    assert.equal(storedA[0]!.importedHistory, true);

    // owner-b：同一 message_id 不能命中 owner-a 的幂等键
    const hB = makeHarness({
      chats: [P2P], messagesByChat: { [P2P.chatId]: [rawText('om_iso_a', NOW - HOUR, '乙的消息')] },
    });
    const summaryB = await importFeishuHistory(svc, {
      ownerId: 'owner-b', days: 7, now: NOW, deps: hB.deps, log: () => {},
    });
    assert.equal(summaryB.added, 1);
    const stored = repo.list({ platform: Platform.FEISHU });
    assert.equal(stored.length, 2);
    assert.deepEqual(stored.map((m) => m.ownerId).sort(), ['owner-a', 'owner-b']);
    assert.equal(new Set(stored.map((m) => m.externalId)).size, 2);
  } finally {
    process.env.LINKHUB_ACCOUNT_ISOLATION = 'false';
  }
});

test('importFeishuHistory：不改写飞书轮询水位文件', async () => {
  const dir = makeTempDir('linkhub-feishu-history-');
  const file = join(dir, 'feishu-user-receive.json');
  const sentinel = JSON.stringify({ version: 1, selfOpenId: SELF, chats: { [P2P.chatId]: 123456 } });
  writeFileSync(file, sentinel, 'utf8');
  const oldState = config.identity.feishu.stateFile;
  config.identity.feishu.stateFile = file;
  try {
    const { svc } = makeSvc();
    const h = makeHarness({
      chats: [P2P], messagesByChat: { [P2P.chatId]: [rawText('om_state_1', NOW - HOUR, '与水位无关的消息')] },
    });
    const summary = await importFeishuHistory(svc, { days: 7, now: NOW, deps: h.deps, log: () => {} });
    assert.equal(summary.added, 1);
    assert.equal(readFileSync(file, 'utf8'), sentinel, '手动导入不得改写轮询水位文件');
  } finally {
    config.identity.feishu.stateFile = oldState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importFeishuHistory：显式时间窗只导入窗口内消息，窗口外跳过', async () => {
  const { repo, svc } = makeSvc();
  const start = NOW - 2 * HOUR;
  const end = NOW;
  const h = makeHarness({
    chats: [P2P],
    messagesByChat: {
      [P2P.chatId]: [
        rawText('om_before', start - 60_000, '窗口前'),
        rawText('om_inside', start + HOUR, '窗口内'),
        rawText('om_after', end + 60_000, '窗口后'),
      ],
    },
  });
  const summary = await importFeishuHistory(svc, {
    startMs: start, endMs: end, now: NOW, deps: h.deps, log: () => {},
  });
  assert.equal(summary.days, 1);
  assert.equal(summary.hours, 2);
  assert.equal(summary.fetchedMessages, 2);
  assert.equal(summary.added, 1);
  assert.equal(summary.skipped, 1);
  assert.deepEqual(repo.list({ platform: Platform.FEISHU }).map((m) => m.externalId), ['om_inside']);
});

test('importFeishuHistory：读不到本人信息不阻断导入，只记日志', async () => {
  const { repo, svc } = makeSvc();
  const h = makeHarness({
    chats: [P2P],
    messagesByChat: { [P2P.chatId]: [rawText('om_selfinfo', NOW - HOUR, '没有本人信息也能导入')] },
    selfInfoError: new Error('user_info unavailable'),
  });
  const logs: string[] = [];
  const summary = await importFeishuHistory(svc, {
    days: 7, now: NOW, deps: h.deps, log: (l) => logs.push(l),
  });
  assert.equal(summary.added, 1);
  assert.equal(repo.list({ platform: Platform.FEISHU }).length, 1);
  assert.ok(logs.some((line) => line.includes('未能读取本人信息')));
});
