/**
 * 飞书聊天记录历史导入（只读）：按时间窗拉取本人可见会话的消息并入库。
 *
 * 与实时轮询（stream/feishuUserPoller.ts）完全独立：
 *  - 不读写轮询水位文件；重复导入靠入库 (platform, externalId) 幂等去重；
 *  - 以窗口起点为 start_time 拉取，逐会话多轮续拉，直到窗口内取完或达到每会话上限；
 *  - 映射复用 mapFeishuUserMessage：自己发的/已撤回/系统/未知类型/空正文照旧跳过；
 *  - 每条消息打 importedHistory=true：只入库存档，不触发自动回复与 AI/OCR（message.ts 已有逻辑）；
 *  - 隔离档只在当前账号（或显式 ownerId）作用域内取令牌 / 拉取 / 入库，非隔离档忽略 ownerId。
 */
import { Platform } from '@unimsg/shared';
import { config } from '../config';
import { feishuUserAuth } from '../connectors/feishuUserAuth';
import {
  FeishuUserReceiveError,
  fetchChatMessages,
  fetchUserChats,
  getSelfUserInfo,
  mapFeishuUserMessage,
  type FeishuChat,
  type FeishuSelfUserInfo,
  type FeishuUserMessageRaw,
  type FeishuUserReceiveOptions,
} from '../connectors/feishuUserReceive';
import { accountIsolationEnabled, platformAccountOwner, platformAccountScope } from './platformAccountIsolation';
import type { MessageService } from './message';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const FEISHU_HISTORY_MAX_DAYS = 30;
export const FEISHU_HISTORY_DEFAULT_DAYS = 7;
export const FEISHU_HISTORY_DEFAULT_MAX_PER_CHAT = 1000;
export const FEISHU_HISTORY_MAX_PER_CHAT = 3000;
const MAX_CHATS = 2000;
/** 单会话连续续拉的硬上限，防止平台异常数据导致死循环（每轮最多 150 条，1000 条约 7 轮）。 */
const MAX_ROUNDS_PER_CHAT = 60;
const MAX_ERRORS = 20;

export class FeishuHistoryError extends Error {
  /** 路由层据此决定 HTTP 状态：参数/未连接 400，平台/网络等其它错误 500 */
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'FeishuHistoryError';
    this.status = status;
  }
}

/** 单测注入点：全部不传时走真实飞书接口（feishuUserAuth + feishuUserReceive）。 */
export interface FeishuHistoryDeps {
  /** 取 user_access_token；默认在 owner scope 内调用 feishuUserAuth().accessToken() */
  getToken?: () => Promise<string>;
  fetchChats?: typeof fetchUserChats;
  fetchMessages?: typeof fetchChatMessages;
  /** 取本人 open_id（过滤自己发的消息）；默认 getSelfUserInfo */
  getSelfInfo?: (token: string) => Promise<FeishuSelfUserInfo | undefined>;
  /** 透传给飞书接口（如 fetchImpl / timeoutMs）；baseUrl 始终取 config.platforms.feishu.baseUrl */
  fetchOptions?: FeishuUserReceiveOptions;
}

export interface ImportFeishuHistoryOptions {
  /** 隔离档必填（或从当前请求 owner scope 取）；非隔离档忽略 */
  ownerId?: string;
  /** 导入最近多少天：1–30 的整数（前端传 7 或 30）；默认 7 */
  days?: number;
  /** 显式时间窗（测试/排障用）；不传时按 [now - days*天, now] */
  startMs?: number;
  endMs?: number;
  /** 固定时钟（毫秒）；默认 Date.now() */
  now?: number;
  /** 每会话上限，默认 1000，最大 3000 */
  maxPerChat?: number;
  deps?: FeishuHistoryDeps;
  log?: (line: string) => void;
}

export interface FeishuHistorySummary {
  days: number;
  hours: number;
  conversations: number;
  fetchedMessages: number;
  added: number;
  duplicates: number;
  skipped: number;
  failedConversations: number;
  durationMs: number;
  errors: string[];
}

export interface FeishuHistoryWindow {
  days: number;
  hours: number;
  startMs: number;
  endMs: number;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 解析并校验导入时间窗。
 *  - 默认 [now - days*24h, now]，days 必须是 1–30 的整数；
 *  - 允许显式 startMs/endMs（测试用），但结束时间必须晚于开始时间且跨度不超过 30 天；
 *  - 返回的 days/hours 描述实际生效的窗口。
 */
export function resolveFeishuHistoryWindow(opts: {
  days?: number;
  startMs?: number;
  endMs?: number;
  now?: number;
} = {}): FeishuHistoryWindow {
  const requestedDays = opts.days ?? FEISHU_HISTORY_DEFAULT_DAYS;
  if (!Number.isInteger(requestedDays)
      || requestedDays < 1 || requestedDays > FEISHU_HISTORY_MAX_DAYS) {
    throw new FeishuHistoryError(`导入天数需要是 1–${FEISHU_HISTORY_MAX_DAYS} 之间的整数（例如 7 或 30）。`);
  }
  const now = opts.now ?? Date.now();
  const endMs = opts.endMs ?? now;
  const startMs = opts.startMs ?? (endMs - requestedDays * DAY_MS);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new FeishuHistoryError('时间范围不合法：请检查开始时间与结束时间。');
  }
  if (endMs <= startMs) {
    throw new FeishuHistoryError('时间范围不合法：结束时间必须晚于开始时间。');
  }
  const spanMs = endMs - startMs;
  if (spanMs > FEISHU_HISTORY_MAX_DAYS * DAY_MS) {
    throw new FeishuHistoryError(`时间范围最长 ${FEISHU_HISTORY_MAX_DAYS} 天。`);
  }
  return {
    days: Math.max(1, Math.ceil(spanMs / DAY_MS)),
    hours: Math.round((spanMs / HOUR_MS) * 100) / 100,
    startMs,
    endMs,
  };
}

function maxPerChatOf(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return FEISHU_HISTORY_DEFAULT_MAX_PER_CHAT;
  return Math.min(FEISHU_HISTORY_MAX_PER_CHAT, Math.max(1, Math.floor(raw)));
}

function messageTime(raw: FeishuUserMessageRaw): number | undefined {
  const t = Number(raw.create_time);
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

function maxTimeOf(messages: FeishuUserMessageRaw[]): number | undefined {
  let max: number | undefined;
  for (const raw of messages) {
    const t = messageTime(raw);
    if (t !== undefined && (max === undefined || t > max)) max = t;
  }
  return max;
}

/**
 * 执行一次飞书历史导入。
 * 非隔离档以机器主人身份入库（不传 ownerId）；隔离档必须在当前登录账号作用域内（或显式传 ownerId）。
 */
export async function importFeishuHistory(
  svc: MessageService,
  opts: ImportFeishuHistoryOptions = {},
): Promise<FeishuHistorySummary> {
  const now = opts.now ?? Date.now();
  const window = resolveFeishuHistoryWindow({
    ...(opts.days !== undefined ? { days: opts.days } : {}),
    ...(opts.startMs !== undefined ? { startMs: opts.startMs } : {}),
    ...(opts.endMs !== undefined ? { endMs: opts.endMs } : {}),
    now,
  });
  const { days, hours, startMs, endMs } = window;
  const maxPerChat = maxPerChatOf(opts.maxPerChat);
  const log = opts.log ?? ((line: string) => console.log(line));

  const isolated = accountIsolationEnabled();
  const ownerId = isolated ? (opts.ownerId ?? platformAccountOwner() ?? undefined) : undefined;
  if (isolated && !ownerId) throw new FeishuHistoryError('请先登录自己的 LinkHub 账号。');
  const scope = <T>(fn: () => T): T => (ownerId ? platformAccountScope(ownerId, fn) : fn());

  const deps = opts.deps ?? {};
  const fetchOptions = deps.fetchOptions ?? {};
  const baseUrl = config.platforms.feishu.baseUrl;
  const fetchChats = deps.fetchChats ?? fetchUserChats;
  const fetchMessages = deps.fetchMessages ?? fetchChatMessages;
  const getSelfInfo = deps.getSelfInfo
    ?? ((token: string) => getSelfUserInfo(token, { ...fetchOptions, baseUrl }));
  const getToken = deps.getToken ?? (() => feishuUserAuth().accessToken());

  // 令牌：隔离档在 owner scope 内取，避免拿到整机/别的账号的令牌。
  let token: string;
  try {
    token = (await scope(() => getToken())).trim();
  } catch {
    throw new FeishuHistoryError('飞书还没连接，请先完成飞书授权再导入。');
  }
  if (!token) throw new FeishuHistoryError('飞书还没连接，请先完成飞书授权再导入。');

  // 会话列表失败直接抛出（中文错误）；单个会话失败才继续。
  let chats: FeishuChat[];
  try {
    const list = await scope(() => fetchChats(token, {
      ...fetchOptions,
      baseUrl,
      maxChats: MAX_CHATS,
    }));
    chats = (Array.isArray(list?.chats) ? list.chats : [])
      .filter((chat): chat is FeishuChat =>
        Boolean(chat && typeof chat.chatId === 'string' && chat.chatId.trim()));
    if (list?.truncated) {
      log(`[feishu-history] 会话数量超过 ${MAX_CHATS} 个，本次只导入前 ${MAX_CHATS} 个会话。`);
    }
  } catch (e) {
    const authIssue = e instanceof FeishuUserReceiveError
      && (e.kind === 'permission' || e.kind === 'auth');
    throw new FeishuHistoryError(`读取飞书会话列表失败：${errMessage(e)}`, authIssue ? 400 : 500);
  }

  // 本人 open_id 只用于过滤「自己发的」消息；拿不到时不阻断导入，如实记日志。
  let selfOpenId: string | undefined;
  try {
    const info = await scope(() => getSelfInfo(token));
    selfOpenId = info?.openId;
  } catch {
    log('[feishu-history] 未能读取本人信息，本次可能无法过滤自己发送的消息。');
  }

  const startedAt = Date.now();
  const summary: FeishuHistorySummary = {
    days,
    hours,
    conversations: chats.length,
    fetchedMessages: 0,
    added: 0,
    duplicates: 0,
    skipped: 0,
    failedConversations: 0,
    durationMs: 0,
    errors: [],
  };
  const pushError = (line: string): void => {
    if (summary.errors.length < MAX_ERRORS) summary.errors.push(line.slice(0, 240));
  };
  log(`[feishu-history] 开始导入最近 ${days} 天（${new Date(startMs).toISOString()} ~ ${new Date(endMs).toISOString()}）：`
    + `${chats.length} 个会话，每会话最多 ${maxPerChat} 条…`);

  for (const chat of chats) {
    const chatLabel = (typeof chat.name === 'string' && chat.name.trim()) || chat.chatId;
    try {
      // 同一次导入内按 message_id 去重：start_time 是秒级，边界上的消息可能被下一轮重新拉到。
      const seen = new Set<string>();
      let fetchedForChat = 0;
      let cursorSec = Math.floor(startMs / 1000);
      let bestMs: number | undefined;
      let hitLimit = false;

      for (let round = 0; round < MAX_ROUNDS_PER_CHAT && fetchedForChat < maxPerChat; round += 1) {
        const batch = await scope(() => fetchMessages(token, chat.chatId, {
          ...fetchOptions,
          baseUrl,
          startTimeSec: cursorSec,
        }));
        const raws = Array.isArray(batch?.messages) ? batch.messages : [];
        if (raws.length === 0) break;

        let fresh = 0;
        for (const raw of raws) {
          const messageId = typeof raw?.message_id === 'string' ? raw.message_id.trim() : '';
          if (messageId) {
            if (seen.has(messageId)) continue;
            seen.add(messageId);
          }
          fresh += 1;
          summary.fetchedMessages += 1;
          fetchedForChat += 1;

          const t = messageTime(raw);
          if (t !== undefined && (t < startMs || t > endMs)) {
            // 秒级 start_time 可能带回窗口前的边界消息；end_time 以后的消息也不属于本次窗口。
            summary.skipped += 1;
          } else {
            const msg = mapFeishuUserMessage(raw, chat, selfOpenId, {
              now: () => now,
              onlyMentionMe: config.identity.feishu.groupIds.length > 0
                && !config.identity.feishu.groupIds.includes(chat.chatId),
            });
            if (!msg) {
              summary.skipped += 1;
            } else {
              msg.importedHistory = true;
              try {
                const res = await scope(() => svc.ingestUnified(Platform.FEISHU, msg, ownerId));
                if (res.duplicate) summary.duplicates += 1;
                else summary.added += 1;
              } catch (e) {
                summary.skipped += 1;
                pushError(`会话「${chatLabel}」消息入库失败：${errMessage(e)}`);
              }
            }
          }
          if (fetchedForChat >= maxPerChat) {
            hitLimit = true;
            break;
          }
        }

        const batchMax = (typeof batch?.maxCreateTimeMs === 'number' && Number.isFinite(batch.maxCreateTimeMs)
          ? batch.maxCreateTimeMs : undefined) ?? maxTimeOf(raws);
        // 避免死循环：本轮没有新消息，或最大时间没有前进，就停。
        if (fresh === 0 || batchMax === undefined) break;
        if (bestMs !== undefined && batchMax <= bestMs) break;
        bestMs = batchMax;
        // 已到（或越过）窗口末尾，不再往后拉。
        if (batchMax >= endMs) break;
        const nextSec = Math.floor(batchMax / 1000);
        if (nextSec < cursorSec) break;
        cursorSec = nextSec;
      }
      if (hitLimit) {
        log(`[feishu-history] 会话「${chatLabel}」达到每会话上限 ${maxPerChat} 条，窗口内可能还有更早消息未导入。`);
      }
    } catch (e) {
      summary.failedConversations += 1;
      const message = `会话「${chatLabel}」读取失败：${errMessage(e)}`;
      pushError(message);
      log(`[feishu-history] ${message}`.slice(0, 300));
    }
  }

  summary.durationMs = Date.now() - startedAt;
  log(`[feishu-history] 完成：会话 ${summary.conversations}，拉取 ${summary.fetchedMessages} 条，`
    + `新入库 ${summary.added} 条，重复 ${summary.duplicates} 条，跳过 ${summary.skipped} 条`
    + `${summary.failedConversations ? `，失败会话 ${summary.failedConversations}` : ''}`
    + `（${summary.durationMs}ms）`);
  return summary;
}
