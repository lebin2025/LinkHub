/**
 * 账号隔离档的飞书本人身份管理：一个 LinkHub 账号一条轮询、一份令牌、一份水位。
 * 令牌文件与水位文件都放在 <DATA_DIR>/feishu-accounts/ 下，按 owner 命名空间命名。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MessageService } from './message';
import { config } from '../config';
import { accountIsolationEnabled, ownerNamespace, platformAccountScope } from './platformAccountIsolation';
import { feishuOwnerReady } from '../connectors/feishuUserAuth';
import { startFeishuUserPoller, type FeishuUserPollerHandle } from '../stream/feishuUserPoller';

const handles = new Map<string, FeishuUserPollerHandle>();
/** handle 创建时间：区分「刚创建、异步检查还没跑完」和「真的被条件跳过/停住」 */
const createdAt = new Map<string, number>();

function baseDir(): string {
  return join(dirname(config.feishuAuth.tokenFile), 'feishu-accounts');
}
function indexPath(): string {
  return join(baseDir(), 'owners.json');
}
function tokenPath(ownerId: string): string {
  return join(baseDir(), `${ownerNamespace(ownerId)}.json`);
}
function ownerMarkerPath(namespace: string): string {
  return join(baseDir(), `${namespace}.owner`);
}

/** 原子写：先写临时文件再改名，避免进程中断留下半截 JSON */
function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

function loadOwners(): Record<string, string> {
  let all: Record<string, string> = {};
  try {
    const raw = JSON.parse(readFileSync(indexPath(), 'utf8')) as Record<string, string>;
    if (raw && typeof raw === 'object') all = raw;
  } catch {
    // 索引缺失或损坏：下面用每个账号的 owner 标记兜底恢复
  }
  try {
    for (const name of readdirSync(baseDir())) {
      const match = /^([a-f0-9]{64})\.json$/.exec(name);
      if (!match || all[match[1]]) continue;
      try {
        const ownerId = readFileSync(ownerMarkerPath(match[1]), 'utf8').trim();
        if (ownerId && ownerNamespace(ownerId) === match[1]) all[match[1]] = ownerId;
      } catch {
        // 没有 owner 标记的令牌文件无法安全映射回账号，跳过
      }
    }
  } catch {
    // 目录还不存在
  }
  return all;
}

function rememberOwner(ownerId: string): void {
  try {
    mkdirSync(baseDir(), { recursive: true });
    const namespace = ownerNamespace(ownerId);
    if (!existsSync(ownerMarkerPath(namespace))) {
      writeFileAtomic(ownerMarkerPath(namespace), ownerId);
    }
    const all = loadOwners();
    all[namespace] = ownerId;
    writeFileAtomic(indexPath(), JSON.stringify(all));
  } catch {
    // 仅影响重启后续跑，不阻断本次会话
  }
}

export function rememberFeishuOwner(ownerId: string): void {
  if (!accountIsolationEnabled() || !ownerId) return;
  rememberOwner(ownerId);
}

export function ensureFeishuAccountPoller(ownerId: string, svc: MessageService): void {
  if (!accountIsolationEnabled() || !ownerId) return;
  const existing = handles.get(ownerId);
  if (existing) {
    if (existing.isRunning()) return;
    // 刚创建的 poller 还要异步做身份检查才进入轮询，宽限期内不重建，避免重复轮询
    if (Date.now() - (createdAt.get(ownerId) ?? 0) < 15_000) return;
    // 上次被条件检查跳过或轮询已停 → 回收后按最新状态重试
    try { existing.stop(); } catch { /* 已停 */ }
    handles.delete(ownerId);
    createdAt.delete(ownerId);
  }
  if (!existsSync(tokenPath(ownerId))) return;
  // 没填应用凭据 / 令牌不可用时不启动，等下次授权成功或重启再试
  if (!platformAccountScope(ownerId, () => feishuOwnerReady())) return;
  rememberOwner(ownerId);
  const handle = platformAccountScope(ownerId, () => startFeishuUserPoller(svc));
  if (handle) {
    handles.set(ownerId, handle);
    createdAt.set(ownerId, Date.now());
  }
}

/** 当前账号的飞书本人收信轮询是否真的在跑（给连接诊断用）。 */
export function feishuAccountPollStatus(ownerId: string): { running: boolean } {
  return { running: handles.get(ownerId)?.isRunning() === true };
}

export function reconcileFeishuAccounts(svc: MessageService): void {
  if (!accountIsolationEnabled()) return;
  const owners = loadOwners();
  for (const ownerId of Object.values(owners)) {
    try {
      ensureFeishuAccountPoller(ownerId, svc);
    } catch (e) {
      console.warn('[feishu-user] 恢复账号轮询失败：', e instanceof Error ? e.message : String(e));
    }
  }
}

export function stopAllFeishuAccounts(): void {
  for (const [ownerId, handle] of handles) {
    try { handle.stop(); } catch { /* 已停 */ }
    handles.delete(ownerId);
    createdAt.delete(ownerId);
  }
}
