/**
 * 死信队列（DLQ）HTTP 接口（P1-3）：
 *
 *  - GET  /api/dlq                 列出当前登录账号可见的失败消息（成员只看到自己的；主人看到全部）
 *  - POST /api/dlq/:id/retry       按原目标/原文重发一次（走正常 compose 闭环），入队成功后移出死信
 *
 * 原先 DLQ 只有计数，失败消息无法查看也无法重试；现在与「发送失败」闭环打通。
 * 权限：成员只能查看/重试归属自己的死信；归属缺省（历史数据）的只有机器主人能操作。
 */
import { Router, type Request, type Response } from 'express';
import type { AuthedRequest } from '../middlewares/auth';
import { machineOwnerId } from '../middlewares/auth';
import { dlqEntryId, type DlqEntry } from '../db/repository';
import type { MessageService } from '../services/message';
import { describeSendFailure } from '../services/failureReason';

function previewOf(entry: DlqEntry): string {
  const p = (entry.payload ?? {}) as { reply?: unknown; body?: unknown; conversation?: { title?: unknown; id?: unknown } };
  const text = typeof p.reply === 'string' && p.reply ? p.reply : typeof p.body === 'string' ? p.body : '';
  const target = typeof p.conversation?.title === 'string'
    ? p.conversation.title
    : typeof p.conversation?.id === 'string'
      ? p.conversation.id
      : '';
  const clipped = text.length > 80 ? `${text.slice(0, 80)}…` : text;
  return target ? `${target} · ${clipped}` : clipped;
}

export function dlqRouter(svc: MessageService): Router {
  const r = Router();

  r.get('/dlq', (req: Request, res: Response) => {
    const caller = (req as AuthedRequest).user;
    const all = svc.listDlq();
    const owner = machineOwnerId(svc);
    const isOwner = Boolean(caller && owner && caller.id === owner);
    // 部署令牌 / 机器主人 = 全量；普通成员只看得到归属自己的失败消息（含历史无归属的不暴露给成员）
    const visible = !caller || isOwner
      ? all
      : all.filter((d) => Boolean(d.ownerId && d.ownerId === caller.id));
    res.json({
      ok: true,
      data: {
        items: visible.map((d) => ({
          id: dlqEntryId(d),
          platform: d.platform,
          // 历史死信里存的是平台原始英文报错：列表按平台映射成人话摘要（原始原因仍在 trace 里）
          reason: describeSendFailure(d.platform, d.reason),
          at: d.at,
          preview: previewOf(d),
        })),
        total: visible.length,
      },
    });
  });

  r.post('/dlq/:id/retry', async (req: Request, res: Response) => {
    const caller = (req as AuthedRequest).user;
    const id = String(req.params.id ?? '').trim();
    if (!id) {
      res.status(400).json({ ok: false, error: '缺少死信条目 ID' });
      return;
    }
    const entry = svc.findDlq(id);
    if (!entry) {
      res.status(404).json({ ok: false, error: 'not found' });
      return;
    }
    if (caller) {
      const owner = machineOwnerId(svc);
      const isOwner = Boolean(owner && caller.id === owner);
      const ownsEntry = Boolean(entry.ownerId && entry.ownerId === caller.id);
      if (!isOwner && !ownsEntry) {
        res.status(403).json({ ok: false, error: '只能重试自己账号名下的失败消息' });
        return;
      }
    }
    try {
      const ack = await svc.retryDlq(id, caller ? { userId: caller.id } : undefined);
      res.status(202).json({ ok: true, data: { traceId: ack.message.traceId, duplicate: false } });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/dlq not found/i.test(message)) {
        res.status(404).json({ ok: false, error: 'not found' });
        return;
      }
      res.status(400).json({ ok: false, error: message });
    }
  });

  return r;
}
