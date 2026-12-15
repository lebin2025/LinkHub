/**
 * 通讯录相关的两个只读接口：
 *
 *  - `GET /api/contacts?platform=feishu`：**会话名录**（你已经有的会话），
 *    给「发送给」选择器提供可读目标；带 60s 缓存，不返回任何令牌。
 *  - `GET /api/contacts/people?platform=feishu&q=杨`：**通讯录人员检索**（层次 3），
 *    从平台通讯录按名字找人，用于发起首次对话。每个请求都真打平台接口，
 *    不缓存——通讯录变动（新人入职/离职）比会话频繁，缓存反而误导。
 *
 * 两个接口失败时都返回「不可用 + 中文原因」，绝不用空数组假装查无此人。
 */
import { Router, type Request, type Response } from 'express';
import { Platform } from '@unimsg/shared';
import { listDirectory, searchPeople } from '../services/contactDirectory';
import type { AuthedRequest } from '../middlewares/auth';

const PLATFORMS = new Set<string>(Object.values(Platform));

export interface ContactsRouterDeps {
  /** 机器主人解析：非主人成员的飞书会话/通讯录用自己的授权槽位，不借用主人的 */
  machineOwnerId?: () => string | undefined;
}

export function contactsRouter(deps: ContactsRouterDeps = {}): Router {
  const router = Router();
  const accountIdOf = (req: Request): string | undefined => {
    const user = (req as AuthedRequest).user;
    if (!user) return undefined;
    const owner = deps.machineOwnerId?.();
    return owner && user.id !== owner ? user.id : undefined;
  };

  router.get('/contacts', async (req: Request, res: Response) => {
    const raw = String(req.query.platform ?? '').trim();
    if (!PLATFORMS.has(raw)) {
      res.status(400).json({ ok: false, error: `platform 不合法：${raw || '(空)'}` });
      return;
    }
    try {
      const result = await listDirectory(raw as Platform, accountIdOf(req));
      res.json({ ok: true, data: result });
    } catch (e) {
      res.status(500).json({ ok: false, error: e instanceof Error ? e.message : '读取名录失败' });
    }
  });

  router.get('/contacts/people', async (req: Request, res: Response) => {
    const raw = String(req.query.platform ?? '').trim();
    if (!PLATFORMS.has(raw)) {
      res.status(400).json({ ok: false, error: `platform 不合法：${raw || '(空)'}` });
      return;
    }
    const q = String(req.query.q ?? '').trim();
    if (q.length > 64) {
      res.status(400).json({ ok: false, error: '搜索关键词最长 64 字符' });
      return;
    }
    try {
      const result = await searchPeople(raw as Platform, q, accountIdOf(req));
      res.json({ ok: true, data: result });
    } catch (e) {
      res.status(500).json({ ok: false, error: e instanceof Error ? e.message : '通讯录检索失败' });
    }
  });

  return router;
}