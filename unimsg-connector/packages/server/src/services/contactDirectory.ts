/**
 * 名录与通讯录：给「发送给」选择器、会话标题、以及层次 3（找通讯录里的人）提供数据。
 *
 * 两个层次，别混用：
 *  - **会话名录**（listDirectory）：你已经有的会话，含单聊与群聊。飞书 `im/v1/chats`、
 *    钉钉 `chat +chat-list`。只能发给「已经和你聊过的人」。
 *  - **人员检索**（searchPeople）：从平台通讯录里按名字找人，用来**发起首次对话**。
 *    飞书 `contact/v3` / `search/v1/user`（需要通讯录或搜索权限）、
 *    钉钉 `dws contact user search`（走本人登录态，不需要应用凭据）。
 *    微信个人版没有通讯录 API，如实返回不可用。
 *
 * 失败一律「说清楚缺什么权限」，不返回空数组假装查无此人。
 */
import { Platform } from '@unimsg/shared';
import { config } from '../config';
import { classifyDwsFailure, createSpawnRunner } from '../connectors/dingtalkPersonal';
import { feishuUserAuthFor } from '../connectors/feishuUserAuth';
import { feishuUserGet, fetchUserChats } from '../connectors/feishuUserReceive';

export interface DirectoryEntry {
  /** 会话 ID（发送目标） */
  id: string;
  name: string;
  type: 'p2p' | 'group';
}

export interface DirectoryResult {
  platform: Platform;
  /** 本平台能不能提供名录 */
  available: boolean;
  /** 不可用时的中文原因（给用户看） */
  reason?: string;
  items: DirectoryEntry[];
  /** 名单来源：本人会话列表 / 平台通讯录 */
  source?: string;
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; result: DirectoryResult }>();

function unavailable(platform: Platform, reason: string): DirectoryResult {
  return { platform, available: false, reason, items: [] };
}

async function listFeishu(accountId?: string): Promise<DirectoryResult> {
  try {
    const token = await feishuUserAuthFor(accountId).accessToken();
    const res = await fetchUserChats(token, { pageSize: 100, maxChats: 200 });
    const items: DirectoryEntry[] = res.chats
      .filter((c) => Boolean(c.chatId))
      .map((c) => ({
        id: c.chatId,
        name: (c.name ?? '').trim() || c.chatId,
        type: c.chatMode === 'p2p' ? 'p2p' : 'group',
      }));
    return {
      platform: Platform.FEISHU,
      available: true,
      items,
      source: '飞书本人账号可见的会话（含单聊与群聊）',
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 未授权这类错误自带「去哪点哪」的指引，别再追加一遍，否则同一句授权说明会出现两次
    const hint = msg.includes('授权') ? '' : '需要先在「平台账号」页完成飞书本人账号授权。';
    return unavailable(Platform.FEISHU, `飞书会话名录不可用：${msg}${hint}`);
  }
}

/**
 * 钉钉会话名录：`dws chat +chat-list --types group,p2p --page-all -f json`。
 *
 * 这条命令能拿到**真实会话名**（群名 / 对方昵称），而个人事件里没有名字，
 * 所以收件箱的会话名和「发消息」选择器都靠它。未登录时如实返回不可用原因。
 */
async function listDingtalk(): Promise<DirectoryResult> {
  const bin = config.identity.dingtalk.bin;
  const profile = config.identity.dingtalk.profile;
  const run = createSpawnRunner(bin);
  const args = [
    'chat', '+chat-list',
    '--types', 'group,p2p',
    '--page-all',
    '-f', 'json',
    ...(profile ? ['--profile', profile] : []),
  ];
  let r;
  try {
    r = await run(args, { timeoutMs: 25_000 });
  } catch (e) {
    return unavailable(Platform.DINGTALK, `钉钉会话名录读取失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (r.code !== 0) {
    const info = classifyDwsFailure(r, 'dws chat +chat-list');
    return unavailable(Platform.DINGTALK, `钉钉会话名录不可用：${info.message}`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return unavailable(Platform.DINGTALK, '钉钉会话名录返回了非 JSON 内容，已忽略');
  }
  if (parsed?.error) {
    return unavailable(Platform.DINGTALK, `钉钉会话名录不可用：${parsed.error.message ?? '未知错误'}`);
  }
  const chats: any[] = Array.isArray(parsed?.chats) ? parsed.chats : [];
  const items: DirectoryEntry[] = chats
    .filter((c) => Boolean(c?.openConversationId))
    .map((c) => ({
      id: String(c.openConversationId),
      name: String(c.name ?? '').trim() || String(c.openConversationId),
      // 钉钉把单聊投影成 conversationType=direct
      type: (c.conversationType === 'direct' || c.chatMode === 'p2p') ? 'p2p' : 'group',
    }));
  return {
    platform: Platform.DINGTALK,
    available: true,
    items,
    source: '钉钉本人账号加入的会话（群聊 + 单聊，含真实群名）',
  };
}

/** 列出某平台可用于「发送给」的目标（带缓存，避免每次开弹窗都打平台接口） */
export async function listDirectory(platform: Platform, accountId?: string): Promise<DirectoryResult> {
  // 缓存按平台 + 账号槽位隔离：每个账号看自己的飞书会话名录，不能共用主人的缓存
  const cacheKey = `${platform}:${accountId ?? ''}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.result;

  let result: DirectoryResult;
  if (platform === Platform.FEISHU) {
    result = await listFeishu(accountId);
  } else if (platform === Platform.DINGTALK) {
    // 钉钉会话名录：`dws chat +chat-list` 能拿到真实群名/对方昵称，
    // 个人事件本身不带名字，所以左栏会话名和「发送给」选择器都依赖这里。
    result = await listDingtalk();
  } else if (platform === Platform.WECHAT) {
    result = unavailable(Platform.WECHAT, '微信走 RPA 通道，按好友昵称/群名定位，无通讯录名录。');
  } else {
    result = unavailable(Platform.MAIL, '邮箱按地址发送，不使用会话名录。');
  }

  cache.set(cacheKey, { at: Date.now(), result });
  return result;
}

/** 单测用 */
export function resetDirectoryCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------------------
// 人员检索（层次 3）：从通讯录里按名字找人，用于发起首次对话
// ---------------------------------------------------------------------------

/** 通讯录里的一个人（发送目标 = id） */
export interface PersonEntry {
  /** 平台人员 ID：飞书 open_id（ou_…）/ 钉钉 userId */
  id: string;
  name: string;
  /** 附加信息（部门 / 昵称等），平台给了才显示 */
  detail?: string;
}

export interface PeopleResult {
  platform: Platform;
  available: boolean;
  reason?: string;
  items: PersonEntry[];
  /** 名单来源说明 */
  source?: string;
}

/** 从飞书 `search/v1/user` 的响应里取人（导出以便单测，字段名跨版本容错） */
export function parseFeishuUserSearch(data: unknown): PersonEntry[] {
  const users = (data as any)?.users;
  if (!Array.isArray(users)) return [];
  const out: PersonEntry[] = [];
  for (const u of users) {
    const id = String(u?.open_id ?? u?.user_id ?? '').trim();
    if (!id) continue;
    const name = String(u?.name ?? u?.en_name ?? '').trim() || id;
    const dept = Array.isArray(u?.department_ids) ? u.department_ids[0] : undefined;
    out.push({ id, name, ...(dept ? { detail: String(dept) } : {}) });
  }
  return out;
}

/** 从飞书 `contact/v3/users/find_by_department` 的响应里取人 */
export function parseFeishuDeptUsers(data: unknown): PersonEntry[] {
  const items = (data as any)?.items;
  if (!Array.isArray(items)) return [];
  const out: PersonEntry[] = [];
  for (const u of items) {
    const id = String(u?.open_id ?? u?.user_id ?? '').trim();
    if (!id) continue;
    const name = String(u?.name ?? u?.en_name ?? '').trim() || id;
    const dept = Array.isArray(u?.department_ids) ? u.department_ids[0] : undefined;
    out.push({ id, name, ...(dept ? { detail: String(dept) } : {}) });
  }
  return out;
}

/**
 * 从 `dws contact user search` 的 JSON 里取人。
 *
 * 真实返回是 `{ result: [{ orgEmployeeModel: { orgUserId, orgUserName } }] }`
 * （与 `contact user get-self` 同一套结构）；旧版/模拟可能是扁平的
 * `{ result: [{ userId, name }] }`，两种都认，字段名再留几个候选。
 */
export function parseDwsContactSearch(stdout: string): PersonEntry[] {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed?.result) ? parsed.result : Array.isArray(parsed?.data) ? parsed.data : [];
  const out: PersonEntry[] = [];
  for (const row of rows) {
    const model = row?.orgEmployeeModel ?? row ?? {};
    // 只收有 userId 的人：dws 的 --user 需要 userId，拿 openDingTalkId 走不通
    const id = String(model.orgUserId ?? model.userId ?? model.user_id ?? row?.userId ?? '').trim();
    if (!id) continue;
    const name = String(
      model.orgUserName ?? model.userName ?? model.name ?? row?.name ?? '',
    ).trim() || id;
    const deptName = Array.isArray(model.depts) ? model.depts[0]?.deptName : undefined;
    const orgName = model.orgName ?? row?.orgName;
    const detail = deptName ? String(deptName) : orgName ? String(orgName) : undefined;
    out.push({ id, name, ...(detail ? { detail } : {}) });
  }
  return out;
}

async function searchFeishuPeople(keyword: string, accountId?: string): Promise<PeopleResult> {
  let token: string;
  try {
    token = await feishuUserAuthFor(accountId).accessToken();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const hint = msg.includes('授权') ? '' : '请先在「平台账号」页完成飞书本人账号授权。';
    return { platform: Platform.FEISHU, available: false, reason: `飞书通讯录不可用：${msg}${hint}`, items: [] };
  }

  // 1) 官方搜索接口（user_access_token + search:user:read）
  let searchErr = '';
  try {
    const q = encodeURIComponent(keyword);
    const data = await feishuUserGet<any>(`/open-apis/search/v1/user?query=${q}&page_size=20`, token);
    const items = parseFeishuUserSearch(data);
    if (items.length > 0) {
      return { platform: Platform.FEISHU, available: true, items, source: '飞书通讯录搜索' };
    }
  } catch (e) {
    searchErr = e instanceof Error ? e.message : String(e);
  }

  // 2) 退化：按部门列人（contact:user.base:readonly），本地按关键词过滤
  try {
    const data = await feishuUserGet<any>(
      '/open-apis/contact/v3/users/find_by_department?department_id=0&page_size=50&user_id_type=open_id',
      token,
    );
    const all = parseFeishuDeptUsers(data);
    const kw = keyword.trim().toLowerCase();
    const items = kw ? all.filter((p) => p.name.toLowerCase().includes(kw)) : all;
    return {
      platform: Platform.FEISHU,
      available: true,
      items,
      source: items.length === all.length ? '飞书通讯录（根部门）' : '飞书通讯录（本地按名字过滤）',
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 两个接口都失败：把真实原因说清楚——这是「缺权限」，不是「查无此人」
    return {
      platform: Platform.FEISHU,
      available: false,
      reason: `飞书通讯录不可用：${msg}`
        + (searchErr && !searchErr.includes(msg) ? `（搜索接口：${searchErr}）` : '')
        + '。需要在飞书开放平台给应用开通通讯录读取权限（如 contact:user.base:readonly 或 search:user:read）并重新发布版本。',
      items: [],
    };
  }
}

async function searchDingtalkPeople(keyword: string): Promise<PeopleResult> {
  const bin = config.identity.dingtalk.bin;
  const profile = config.identity.dingtalk.profile;
  const run = createSpawnRunner(bin);
  const args = [
    'contact', 'user', 'search',
    '--query', keyword,
    '-f', 'json',
    ...(profile ? ['--profile', profile] : []),
  ];
  let r;
  try {
    r = await run(args, { timeoutMs: 25_000 });
  } catch (e) {
    return {
      platform: Platform.DINGTALK,
      available: false,
      reason: `钉钉通讯录读取失败：${e instanceof Error ? e.message : String(e)}`,
      items: [],
    };
  }
  if (r.code !== 0) {
    const info = classifyDwsFailure(r, 'dws contact user search');
    return {
      platform: Platform.DINGTALK,
      available: false,
      reason: `钉钉通讯录不可用：${info.message}`,
      items: [],
    };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { platform: Platform.DINGTALK, available: false, reason: '钉钉通讯录返回了非 JSON 内容，已忽略', items: [] };
  }
  if (parsed?.error) {
    return {
      platform: Platform.DINGTALK,
      available: false,
      reason: `钉钉通讯录不可用：${parsed.error.message ?? '未知错误'}`,
      items: [],
    };
  }
  return {
    platform: Platform.DINGTALK,
    available: true,
    items: parseDwsContactSearch(r.stdout),
    source: '钉钉通讯录（本人登录态搜索）',
  };
}

/**
 * 按关键词在平台通讯录里找人（层次 3 的入口）。
 * 关键词为空时返回明确的「请输入关键词」，不去列全公司的人。
 */
export async function searchPeople(platform: Platform, keyword: string, accountId?: string): Promise<PeopleResult> {
  const kw = keyword.trim();
  if (!kw) {
    return {
      platform,
      available: true,
      items: [],
      source: '请输入姓名关键词后搜索',
    };
  }
  if (platform === Platform.FEISHU) return searchFeishuPeople(kw, accountId);
  if (platform === Platform.DINGTALK) return searchDingtalkPeople(kw);
  if (platform === Platform.WECHAT) {
    return {
      platform: Platform.WECHAT,
      available: false,
      reason: '微信个人版没有通讯录接口：只能按好友昵称/群名在 RPA 通道定位，无法检索人员。',
      items: [],
    };
  }
  return {
    platform: Platform.MAIL,
    available: false,
    reason: '邮箱按地址发送，不使用通讯录。',
    items: [],
  };
}
