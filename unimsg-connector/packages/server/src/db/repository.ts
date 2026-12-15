/**
 * 数据层（仓储模式）。
 *
 * 默认【纯内存】：零依赖跑起来，本地演示 / 单测无任何副作用。
 * 传入 `persistFile`（或设置 DATA_DIR / DATA_FILE）后启用【文件快照】：
 * 消息、闭环日志、幂等表、死信队列在每次变更后原子落盘，重启自动恢复。
 * 这补上了原先「重启即清空 → 全链路回放不可复现」的缺口，
 * 让独立部署（Docker 挂载卷）后赛题要求的「每一步可追踪、可回放」依然成立。
 *
 * 后续接 Postgres 时只需新增一个实现同一接口的 PgRepository，业务代码一行不改。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { UnifiedMessage, TraceEntry, Platform, MsgStatus } from '@unimsg/shared';
import { externalKey } from '../core/idempotency';

export interface DlqEntry {
  /** 死信条目 ID（新数据 = 失败消息的 traceId；旧数据缺省时用 payload.traceId 兜底） */
  id?: string;
  platform: Platform;
  payload: unknown;
  reason: string;
  at: string;
  /** 这条失败消息归属哪个 LinkHub 账号（看板/死信按账号隔离用；旧数据可缺省） */
  ownerId?: string;
}

export interface MessageRepository {
  save(msg: UnifiedMessage): void;
  get(id: string): UnifiedMessage | undefined;
  /** 按 (platform, ownerId, externalId) 查重，支撑幂等（多账号下同一消息各存一份） */
  findByExternal(platform: Platform, externalId: string, ownerId?: string): UnifiedMessage | undefined;
  list(filter?: { platform?: Platform; status?: MsgStatus }): UnifiedMessage[];
  update(
    id: string,
    patch: Partial<UnifiedMessage>,
    opts?: { touchUpdatedAt?: boolean },
  ): UnifiedMessage | undefined;
  /**
   * 批量改（一次落盘）：归属认领、孤儿归零这类「一次动很多条」的操作必须用它。
   * 逐条 update 会每条都全量重写一次快照，N 条消息就是 O(N²) 的同步 IO。
   * 返回实际改动的条数。
   */
  updateMany(entries: Array<{ id: string; patch: Partial<UnifiedMessage> }>): number;
  appendTrace(e: TraceEntry): void;
  getLoopLog(traceId: string): TraceEntry[];
  pushDlq(e: DlqEntry): void;
  listDlq(): DlqEntry[];
  /** 按 ID 移除一条死信（重试入队后调用）；返回被移除的条目，找不到返回 undefined */
  removeDlq(id: string): DlqEntry | undefined;
}

interface Snapshot {
  version: 1;
  savedAt: string;
  messages: UnifiedMessage[];
  externals: Array<[string, string]>;
  traces: Array<[string, TraceEntry[]]>;
  dlq: DlqEntry[];
}

export class InMemoryRepository implements MessageRepository {
  private byId = new Map<string, UnifiedMessage>();
  // `${platform}:${ownerId ?? ''}:${externalId}` -> traceId（见 core/idempotency.ts）
  private byExternal = new Map<string, string>();
  private traces = new Map<string, TraceEntry[]>();
  private dlq: DlqEntry[] = [];

  /** @param persistFile 快照文件绝对路径；空串 = 纯内存模式 */
  constructor(private readonly persistFile = '') {
    if (persistFile) this.load();
  }

  private load(): void {
    if (!existsSync(this.persistFile)) return;
    try {
      const snap = JSON.parse(readFileSync(this.persistFile, 'utf8')) as Snapshot;
      if (snap.version !== 1 || !Array.isArray(snap.messages)) {
        console.warn(`[repo] 快照版本不兼容，忽略并从空状态启动：${this.persistFile}`);
        return;
      }
      this.byId = new Map(snap.messages.map((m) => [m.traceId, m]));
      this.byExternal = new Map(snap.externals ?? []);
      this.traces = new Map(snap.traces ?? []);
      this.dlq = snap.dlq ?? [];
      // 历史数据修复（F5）：旧版本轮询写放大在 trace 里留下了成百上千条重复的 redelivered，
      // 同一条消息只保留 1 条「平台重复推送，幂等忽略」即可；压缩后立即落盘避免继续膨胀。
      let compactedRedelivered = 0;
      for (const [traceId, entries] of this.traces) {
        if (!Array.isArray(entries)) continue;
        let keptRedelivered = false;
        const cleaned = entries.filter((entry) => {
          if (entry && entry.event === 'redelivered') {
            if (keptRedelivered) {
              compactedRedelivered += 1;
              return false;
            }
            keptRedelivered = true;
          }
          return true;
        });
        if (cleaned.length !== entries.length) this.traces.set(traceId, cleaned);
      }
      if (compactedRedelivered > 0) {
        console.log(`[repo] 已压缩历史重复推送日志：移除 ${compactedRedelivered} 条重复 redelivered`);
        this.persist();
      }
      console.log(`[repo] 已恢复闭环数据：${this.byId.size} 条消息 · ${snap.savedAt}`);
    } catch (e) {
      // 快照损坏不能拖垮启动：宁可从空状态起来，也不要现场演示打不开
      console.warn(`[repo] 快照读取失败，从空状态启动：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 先写临时文件再原子 rename，避免容器被强杀时留下半截 JSON */
  private persist(): void {
    if (!this.persistFile) return;
    try {
      mkdirSync(dirname(this.persistFile), { recursive: true });
      const snap: Snapshot = {
        version: 1,
        savedAt: new Date().toISOString(),
        messages: [...this.byId.values()],
        externals: [...this.byExternal.entries()],
        traces: [...this.traces.entries()],
        dlq: this.dlq,
      };
      const tmp = `${this.persistFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(snap), 'utf8');
      renameSync(tmp, this.persistFile);
    } catch (e) {
      console.warn(`[repo] 快照写入失败（不影响本次运行）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  save(msg: UnifiedMessage): void {
    this.byId.set(msg.traceId, msg);
    this.byExternal.set(externalKey(msg.platform, msg.externalId, msg.ownerId), msg.traceId);
    if (!this.traces.has(msg.traceId)) this.traces.set(msg.traceId, []);
    this.persist();
  }

  get(id: string): UnifiedMessage | undefined {
    return this.byId.get(id);
  }

  findByExternal(platform: Platform, externalId: string, ownerId?: string): UnifiedMessage | undefined {
    const id = this.byExternal.get(externalKey(platform, externalId, ownerId));
    return id ? this.byId.get(id) : undefined;
  }

  list(filter?: { platform?: Platform; status?: MsgStatus }): UnifiedMessage[] {
    let items = [...this.byId.values()];
    if (filter?.platform) items = items.filter((i) => i.platform === filter.platform);
    if (filter?.status) items = items.filter((i) => i.status === filter.status);
    return items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /**
   * 更新一条消息。
   *
   * `opts.touchUpdatedAt === false` 时保留原 `updatedAt`：优先级这类**元数据**变更
   * 不是「消息内容更新」，不该刷新更新时间，否则前端按更新时间排序会把会话顶到最前面。
   */
  update(
    id: string,
    patch: Partial<UnifiedMessage>,
    opts: { touchUpdatedAt?: boolean } = {},
  ): UnifiedMessage | undefined {
    const cur = this.byId.get(id);
    if (!cur) return undefined;
    const next: UnifiedMessage = {
      ...cur,
      ...patch,
      ...(opts.touchUpdatedAt === false ? {} : { updatedAt: new Date().toISOString() }),
    };
    this.byId.set(id, next);
    this.persist();
    return next;
  }

  updateMany(entries: Array<{ id: string; patch: Partial<UnifiedMessage> }>): number {
    const at = new Date().toISOString();
    let changed = 0;
    for (const { id, patch } of entries) {
      const cur = this.byId.get(id);
      if (!cur) continue;
      // 显式 undefined 也要能覆盖（`ownerId: undefined` = 恢复成无主），所以用展开而不是过滤
      this.byId.set(id, { ...cur, ...patch, updatedAt: at });
      changed += 1;
    }
    if (changed > 0) this.persist();
    return changed;
  }

  appendTrace(e: TraceEntry): void {
    const arr = this.traces.get(e.traceId) ?? [];
    // 同一条消息已经记过一次「平台重复推送」就不再追加：重复投递可能每几秒来一轮，
    // 每次都写会让 trace 无上限膨胀并触发全量快照落盘（F5）。
    if (e.event === 'redelivered' && arr.some((x) => x && x.event === 'redelivered' && x.detail === e.detail)) {
      return;
    }
    arr.push(e);
    this.traces.set(e.traceId, arr);
    this.persist();
  }

  getLoopLog(traceId: string): TraceEntry[] {
    return this.traces.get(traceId) ?? [];
  }

  pushDlq(e: DlqEntry): void {
    // 同一条消息（同一 traceId）只保留一条死信：同一条消息在详情页重复重试再次失败时，
    // 不追加重复死信条目（否则死信列表里同一条会出现多行）。
    const id = dlqEntryId(e);
    const idx = id ? this.dlq.findIndex((d) => dlqEntryId(d) === id) : -1;
    if (idx >= 0) this.dlq[idx] = e;
    else this.dlq.push(e);
    this.persist();
  }

  listDlq(): DlqEntry[] {
    return [...this.dlq];
  }

  removeDlq(id: string): DlqEntry | undefined {
    const idx = this.dlq.findIndex((d) => dlqEntryId(d) === id);
    if (idx < 0) return undefined;
    const [removed] = this.dlq.splice(idx, 1);
    this.persist();
    return removed;
  }
}

/** 死信条目 ID：优先显式 id，其次 payload.traceId（兼容历史数据） */
export function dlqEntryId(entry: DlqEntry): string {
  if (entry.id) return entry.id;
  const traceId = (entry.payload as { traceId?: unknown } | undefined)?.traceId;
  return typeof traceId === 'string' ? traceId : '';
}
