/**
 * 飞书本人身份轮询器单测：水位 / 基线 / 回溯 / 增量 / 权限错误 / 映射跳过。
 * 全部注入假 fetch 函数，不联网。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { UnifiedMessage } from '@unimsg/shared';
import {
  loadUserReceiveState,
  NEW_CHAT_BACKFILL_MS,
  POLL_OVERLAP_MS,
  planChatPolling,
  pollFeishuUserOnce,
  saveUserReceiveState,
  type FeishuUserReceiveState,
} from './feishuUserPoller';
import {
  FeishuUserReceiveError,
  type FeishuChat,
  type FeishuSelfUserInfo,
  type FeishuUserMessageRaw,
} from '../connectors/feishuUserReceive';
import { getFeishuReceiveError, resetIdentityCaches } from '../services/identity';
import { makeTempDir } from '../utils/tempDir';

const dirs: string[] = [];
function tempFile(name = 'state.json'): string {
  const dir = makeTempDir('linkhub-feishu-user-');
  dirs.push(dir);
  return join(dir, name);
}

after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetIdentityCaches();
});

const chatA: FeishuChat = { chatId: 'oc_a', name: '群A', chatMode: 'group' };
const chatB: FeishuChat = { chatId: 'oc_b', name: '单聊B', chatMode: 'p2p' };

function rawMsg(id: string, createTime: number, text = '你好'): FeishuUserMessageRaw {
  return {
    message_id: id,
    create_time: String(createTime),
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: 'ou_other', id_type: 'open_id', sender_type: 'user' },
    chat_id: 'oc_a',
    // chatA 是群聊：产品口径「群聊只收 @我」，所以测试消息默认带上 @本人
    mentions: [{ id: { open_id: 'ou_self' }, key: '@_user_1', name: '我' }],
  };
}

function emptyState(): FeishuUserReceiveState {
  return { version: 1, chats: {} };
}

test('水位文件：缺失 → 空状态；损坏 JSON / 非法条目 → 可恢复并带回原因', () => {
  const missing = loadUserReceiveState(tempFile('none.json'));
  assert.equal(missing.exists, false);
  assert.equal(missing.restored, 0);
  assert.deepEqual(missing.state.chats, {});

  const broken = tempFile('broken.json');
  writeFileSync(broken, 'not-json', 'utf8');
  const r1 = loadUserReceiveState(broken);
  assert.equal(r1.exists, true);
  assert.match(r1.error ?? '', /JSON/);
  assert.deepEqual(r1.state.chats, {});

  const mixed = tempFile('mixed.json');
  writeFileSync(mixed, JSON.stringify({ version: 1, selfOpenId: 'ou_self', chats: { oc_a: 123, oc_bad: 'x' } }), 'utf8');
  const r2 = loadUserReceiveState(mixed);
  assert.equal(r2.state.chats.oc_a, 123);
  assert.equal(r2.state.chats.oc_bad, undefined);
  assert.equal(r2.state.selfOpenId, 'ou_self');
  assert.match(r2.error ?? '', /非法/);
});

test('水位文件：原子写 + 往返恢复（临时文件不残留）', () => {
  const file = tempFile();
  const state: FeishuUserReceiveState = { version: 1, selfOpenId: 'ou_self', chats: { oc_b: 2, oc_a: 1 } };
  saveUserReceiveState(file, state);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.selfOpenId, 'ou_self');
  assert.deepEqual(raw.chats, { oc_a: 1, oc_b: 2 });
  assert.equal(existsSync(`${file}.${process.pid}.tmp`), false, '临时文件必须被 rename 掉');
  const loaded = loadUserReceiveState(file);
  assert.deepEqual(loaded.state.chats, { oc_a: 1, oc_b: 2 });
});

test('planChatPolling：新会话回溯最近几分钟；已知会话带重叠窗口；受 chatLimit 限制', () => {
  const state = emptyState();
  state.chats.oc_b = 1000;
  const plan = planChatPolling([chatA, chatB], state, { now: 5_000, chatLimit: 5, backfillHours: 0 });
  // 新会话不再「只建基线」：刚建的单聊/刚被拉进的群，第一条消息不能被当历史丢掉
  assert.deepEqual(plan.baseline.map((c) => c.chatId), []);
  assert.deepEqual(plan.fetch.map((f) => f.chat.chatId).sort(), ['oc_a', 'oc_b']);
  const ocA = plan.fetch.find((f) => f.chat.chatId === 'oc_a')!;
  assert.equal(ocA.isNew, true);
  assert.equal(ocA.sinceMs, Math.max(0, 5_000 - NEW_CHAT_BACKFILL_MS));
  // 已知会话从「水位 - 重叠窗口」开始拉：时间戳早于水位的晚到消息也能补回来
  const ocB = plan.fetch.find((f) => f.chat.chatId === 'oc_b')!;
  assert.equal(ocB.isNew, undefined);
  assert.equal(ocB.sinceMs, Math.max(0, 1000 - POLL_OVERLAP_MS));
});

test('planChatPolling：回溯模式从 N 小时前拉；chatLimit 按最久未检查优先', () => {
  const now = 10 * 3600_000;
  const plan = planChatPolling([chatA, chatB], emptyState(), { now, chatLimit: 1, backfillHours: 24 });
  assert.equal(plan.baseline.length, 0);
  assert.equal(plan.fetch.length, 1);
  assert.equal(plan.fetch[0]!.sinceMs, now - 24 * 3600_000);

  const busy = emptyState();
  busy.chats.oc_a = now - 1000;
  busy.chats.oc_b = now - 9000;
  const pick = planChatPolling([chatA, chatB], busy, { now, chatLimit: 1, backfillHours: 0 });
  assert.equal(pick.fetch[0]!.chat.chatId, 'oc_b', '最久没检查的会话优先');
});

test('pollFeishuUserOnce：新会话回溯最近几分钟（不再只建基线跳过历史）', async () => {
  const state = emptyState();
  let fetchMessagesCalls = 0;
  const starts: number[] = [];
  const result = await pollFeishuUserOnce({
    state,
    getToken: async () => 'u-token',
    ingest: async () => ({ duplicate: false }),
    fetchChats: (async () => ({ chats: [chatA, chatB], pages: 1, truncated: false })) as any,
    fetchMessages: (async (_t: string, _id: string, opts: any) => {
      fetchMessagesCalls += 1;
      starts.push(opts.startTimeSec);
      return { messages: [], pages: 1 };
    }) as any,
    getSelfInfo: async () => ({ openId: 'ou_self', name: '我' }),
    now: () => 7_000_000,
    chatLimit: 10,
    backfillHours: 0,
  });
  assert.equal(fetchMessagesCalls, 2, '两个新会话都要拉一次「最近几分钟」');
  assert.ok(starts.every((s) => s > 0 && s <= Math.floor(7_000_000 / 1000)));
  // 新会话处理完水位要推到 now，否则下一轮会从回溯窗口继续往前漂移
  assert.equal(state.chats.oc_a, 7_000_000);
  assert.equal(state.chats.oc_b, 7_000_000);
  assert.equal(state.selfOpenId, 'ou_self');
  assert.equal(result.fetchedChats, 2);
});

test('pollFeishuUserOnce：增量入库 + 水位推进 + 自己消息照常入库 / 重复 / 空格跳过', async () => {
  const state = emptyState();
  state.chats.oc_a = 1_000_000;
  const ingested: UnifiedMessage[] = [];
  const selfEcho: FeishuUserMessageRaw = {
    ...rawMsg('om_self', 1_000_500),
    sender: { id: 'ou_self', id_type: 'open_id', sender_type: 'user' },
  };
  const result = await pollFeishuUserOnce({
    state,
    getToken: async () => 'u-token',
    ingest: async (msg) => {
      ingested.push(msg);
      return { duplicate: msg.externalId === 'om_dup' };
    },
    fetchChats: (async () => ({ chats: [chatA], pages: 1, truncated: false })) as any,
    fetchMessages: (async () => ({
      messages: [
        rawMsg('om_1', 1_000_100),
        rawMsg('om_dup', 1_000_200),
        selfEcho,
        { message_id: '', create_time: '1000300' } as FeishuUserMessageRaw,
        rawMsg('om_2', 1_000_400),
      ],
      pages: 1,
      maxCreateTimeMs: 1_000_500,
    })) as any,
    getSelfInfo: async () => ({ openId: 'ou_self' }),
    now: () => 2_000_000,
    chatLimit: 10,
    backfillHours: 0,
  });
  assert.equal(result.fetchedChats, 1);
  assert.equal(result.fetchedMessages, 5);
  // om_1 / om_self / om_2 入库；om_dup 重复；空 message_id 跳过。
  // om_self 的发送者是自己，但**不是本进程回写的回声**（回声登记表为空），
  // 所以它必须入库——否则用户从手机发的消息永远进不了收件箱。
  assert.equal(result.added, 3);
  assert.equal(result.duplicates, 1);
  assert.equal(result.skipped, 1);
  // 水位推进到本批「处理过的最后一条」：被跳过的空消息也算已处理，
  // 否则它作为最新一条会让每轮都把它重新拉回来（见下面 alreadySeen 用例）。
  assert.equal(state.chats.oc_a, 1_000_500, '水位推进到本批处理过的最后一条（含按规则跳过的）');
  assert.equal(ingested[0]!.receivedAs, 'user');
  assert.ok(ingested.some((m) => m.externalId === 'om_self'), '自己发的消息应在入库列表里');
});

test('pollFeishuUserOnce：按幂等键跳过「已入库」的消息；水位内但没入库的必须补进来', async () => {
  const state = emptyState();
  state.chats.oc_a = 1_000_400;
  const ingested: UnifiedMessage[] = [];
  const known = new Set(['om_old']);
  const result = await pollFeishuUserOnce({
    state,
    getToken: async () => 'u-token',
    ingest: async (msg) => {
      ingested.push(msg);
      return { duplicate: false };
    },
    hasMessage: (externalId) => known.has(externalId),
    fetchChats: (async () => ({ chats: [chatA], pages: 1, truncated: false })) as any,
    fetchMessages: (async () => ({
      messages: [
        rawMsg('om_old', 1_000_100),      // 已入库 → 安静跳过
        rawMsg('om_boundary', 1_000_400), // 时间戳 ≤ 水位，但库里没有 → 必须入库
        rawMsg('om_new', 1_000_900),
      ],
      pages: 1,
    })) as any,
    getSelfInfo: async () => ({ openId: 'ou_self' }),
    now: () => 2_000_000,
    chatLimit: 10,
    backfillHours: 0,
  });
  assert.equal(result.alreadySeen, 1, '只有真正入库过的才跳过');
  assert.equal(result.added, 2, '时间戳早于水位的晚到消息不能丢');
  assert.deepEqual(ingested.map((m) => m.externalId).sort(), ['om_boundary', 'om_new']);
  assert.equal(state.chats.oc_a, 1_000_900);

  // 第二轮：上一轮入库的两条已经在库里，安静跳过，不再 ingest
  const ingested2: UnifiedMessage[] = [];
  const knownAfter = new Set(['om_old', 'om_boundary', 'om_new']);
  const second = await pollFeishuUserOnce({
    state,
    getToken: async () => 'u-token',
    ingest: async (msg) => { ingested2.push(msg); return { duplicate: false }; },
    hasMessage: (externalId) => knownAfter.has(externalId),
    fetchChats: (async () => ({ chats: [chatA], pages: 1, truncated: false })) as any,
    fetchMessages: (async () => ({
      messages: [rawMsg('om_boundary', 1_000_400), rawMsg('om_new', 1_000_900)],
      pages: 1,
    })) as any,
    getSelfInfo: async () => ({ openId: 'ou_self' }),
    now: () => 2_000_000,
    chatLimit: 10,
    backfillHours: 0,
  });
  assert.equal(second.alreadySeen, 2);
  assert.equal(second.added, 0);
  assert.equal(ingested2.length, 0, '已入库的不再 ingest → 不写 redelivered trace、不触发全量落盘');
});

test('pollFeishuUserOnce：权限错误 → 抛错并把中文修复提示写进身份 hint', async () => {
  resetIdentityCaches();
  const state = emptyState();
  state.chats.oc_a = 1_000;
  await assert.rejects(
    () => pollFeishuUserOnce({
      state,
      getToken: async () => 'u-token',
      ingest: async () => ({ duplicate: false }),
      fetchChats: (async () => ({ chats: [chatA], pages: 1, truncated: false })) as any,
      fetchMessages: (async () => {
        throw new FeishuUserReceiveError('飞书用户身份缺少「读消息」权限（错误码 99991672）：请开通 im:message', { kind: 'permission', code: 99991672 });
      }) as any,
      getSelfInfo: async () => ({ openId: 'ou_self' }),
      now: () => 1_000_000,
      chatLimit: 10,
      backfillHours: 0,
      onError: () => {},
    }),
    /权限/,
  );
  assert.match(getFeishuReceiveError() ?? '', /im:message/);
});

test('pollFeishuUserOnce：取不到 selfOpenId 时跳过过滤但继续收消息', async () => {
  const state = emptyState();
  state.chats.oc_a = 1000;
  const ingested: UnifiedMessage[] = [];
  const result = await pollFeishuUserOnce({
    state,
    getToken: async () => 'u-token',
    ingest: async (msg) => {
      ingested.push(msg);
      return { duplicate: false };
    },
    fetchChats: (async () => ({ chats: [chatA], pages: 1, truncated: false })) as any,
    fetchMessages: (async () => ({ messages: [rawMsg('om_x', 2000)], pages: 1 })) as any,
    getSelfInfo: async () => undefined as FeishuSelfUserInfo | undefined,
    now: () => 1_000_000,
    chatLimit: 10,
    backfillHours: 0,
  });
  assert.equal(result.added, 1);
  assert.equal(ingested.length, 1);
  assert.equal(state.selfOpenId, undefined);
});

/**
 * 群聊口径：FEISHU_USER_GROUP_SCOPE 决定「群里的普通消息收不收」。
 *
 * 这条是赛题层次 2 的验证前提——「把老师拉进群，看到他说话」通常不带 @，
 * 默认口径（只收@我）下永远收不到。所以两个方向都要钉死：
 *   - 默认（不传）→ 非 @ 消息被丢弃；
 *   - onlyMentionMe=false → 非 @ 消息入库。
 */
async function pollGroupMessage(onlyMentionMe?: boolean) {
  const state = emptyState();
  state.chats.oc_a = 1_000_000;
  const ingested: UnifiedMessage[] = [];
  const plain: FeishuUserMessageRaw = { ...rawMsg('om_plain', 1_000_500), mentions: [] };
  const result = await pollFeishuUserOnce({
    state,
    getToken: async () => 'u-token',
    ingest: async (msg) => {
      ingested.push(msg);
      return { duplicate: false };
    },
    fetchChats: (async () => ({ chats: [chatA], pages: 1, truncated: false })) as any,
    fetchMessages: (async () => ({ messages: [plain], pages: 1 })) as any,
    getSelfInfo: async () => ({ openId: 'ou_self' }),
    now: () => 2_000_000,
    chatLimit: 10,
    backfillHours: 0,
    ...(onlyMentionMe === undefined ? {} : { onlyMentionMe }),
  });
  return { result, ingested };
}

test('群聊口径：默认收全部（同事在群里说话必须能进来）', async () => {
  const { result, ingested } = await pollGroupMessage();
  assert.equal(ingested.length, 1, '默认口径下不带 @ 的群消息也要入库');
  assert.equal(ingested[0]!.conversation?.title, '群A');
  assert.equal(result.added, 1);
});

test('群聊口径：显式 onlyMentionMe=true 时才只收 @我（怕吵的人主动开启）', async () => {
  const { result, ingested } = await pollGroupMessage(true);
  assert.equal(ingested.length, 0, 'mention 口径下非 @ 消息丢弃');
  assert.equal(result.added, 0);
  assert.equal(result.skipped, 1);
});
