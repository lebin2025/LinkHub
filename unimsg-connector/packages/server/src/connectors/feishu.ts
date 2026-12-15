/**
 * 飞书连接器。
 *
 * receive：解析 im.message.receive_v1（也兼容旧版简化结构）→ 统一消息。
 * convert：统一消息 → 飞书 im/v1/messages 请求体。
 * send   ：Mock 模式写入 sentBox 并返回 mode='mock'；否则换取 tenant_access_token 真实发送。
 * verify ：Mock 模式宽松验签；否则校验事件头里的 verification token。
 * decrypt：配置了 Encrypt Key 时解密 encrypt 字段。
 */
import {
  Platform, MsgStatus, UnifiedMessage, PlatformConnector,
  type AttachmentInfo, type SendResult, type OutboundAttachment, type SendOptions,
} from '@unimsg/shared';
import { config } from '../config';
import { genTraceId, mockSend, verifyMock, inferType, inferDueAt, isMock, assertRealSendable } from './base';
import { feishuDecrypt } from './crypto';
import { feishuUserAuthFor } from './feishuUserAuth';
import { feishuTenantToken, postJson, postMultipart } from './real';
import { decodeAttachment, describeAttachments } from '../services/outbound';

/**
 * 自环登记：用户身份发出的消息可能再次触发 im.message.receive_v1（单聊必现）。
 * 用 message_id 精确识别本进程刚发出的消息，只保留有限时间窗口，避免无限增长。
 *
 * **必须按账号隔离**：A 账号发出的消息，对 A 是回声（该丢），对 B 是别人的新消息
 * （该收）。曾经用一张全局表，结果 A 一发消息，B 的轮询也把它当回声丢掉——
 * 两个账号互相看不到对方在 LinkHub 里发的内容。
 */
const ECHO_TTL_MS = 10 * 60_000;
const ECHO_MAX_ENTRIES = 200;
/** key = `${账号槽位}\u0000${messageId}`；槽位为空 = 默认槽位（机器主人） */
const recentOutbound = new Map<string, number>();

function echoKey(id: string, account?: string): string {
  return `${account ?? ''}\u0000${id}`;
}

function pruneEchoRegistry(now = Date.now()): void {
  for (const [key, at] of recentOutbound) {
    if (now - at > ECHO_TTL_MS) recentOutbound.delete(key);
  }
  while (recentOutbound.size > ECHO_MAX_ENTRIES) {
    const oldest = recentOutbound.keys().next().value;
    if (oldest === undefined) break;
    recentOutbound.delete(oldest);
  }
}

export function rememberOutboundMessageId(id: string, account?: string): void {
  const now = Date.now();
  pruneEchoRegistry(now);
  recentOutbound.set(echoKey(id, account), now);
}

/** 单测用：清空自环登记，避免不同用例互相影响 */
export function resetFeishuEchoRegistry(): void {
  recentOutbound.clear();
}

/**
 * 入站事件是否为本进程刚以用户身份发出的消息（TTL 窗口内持续命中，平台重投也不会漏）。
 * `account` 为本次轮询所属的账号槽位：只认「同一个账号发出的」。
 */
export function isSelfEcho(raw: unknown, account?: string): boolean {
  const r = raw as any;
  const event = r?.event ?? r;
  // 机器人事件是 event.message.message_id；飞书用户轮询拿到的是裸 message 对象
  // （message_id 在顶层），两种形态都要能认出「本进程刚发出的消息」。
  const id = event?.message?.message_id ?? event?.message_id ?? r?.message_id;
  if (typeof id !== 'string' || !id) return false;
  const at = recentOutbound.get(echoKey(id, account));
  if (!at) return false;
  // 不删除：平台可能重投同一事件，重复投递仍必须被识别为自环；
  // 条目由 TTL + 数量上限自动淘汰，不会无限增长。
  return Date.now() - at <= ECHO_TTL_MS;
}

/**
 * 按本次要用的身份选出令牌：
 *  - 显式 `msg.sendIdentity`（统一入口指定）优先级最高：user 强制本人、bot 强制机器人；
 *  - 未指定才按 FEISHU_IDENTITY（旧 FEISHU_SEND_AS）与授权状态解析（auto：连过就用本人）。
 * 显式 user 但未授权/失效时**绝不悄悄回退机器人**，直接中文报错。
 *
 * `tokenAccount`：多账号场景下用哪个槽位的授权（由服务层决定并传入）；
 * 不传 = 默认槽位（机器主人 / 单用户部署）。
 */
async function resolveSendToken(
  requested?: 'bot' | 'user',
  tokenAccount?: string,
): Promise<{ token: string; identity: 'bot' | 'user' }> {
  const auth = feishuUserAuthFor(tokenAccount);
  const identity = requested ?? auth.effectiveIdentity();
  if (identity === 'user') {
    try {
      return { token: await auth.accessToken(), identity };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new Error(`飞书用户身份发送失败：${reason}`);
    }
  }
  return { token: await feishuTenantToken(), identity: 'bot' };
}

/** 飞书 im/v1/files 允许的 file_type：按扩展名归类，其余统一走 stream */
function feishuFileType(a: OutboundAttachment): string {
  const ext = a.name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return 'pdf';
  if (['doc', 'docx', 'txt', 'md'].includes(ext)) return 'doc';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'xls';
  if (['ppt', 'pptx'].includes(ext)) return 'ppt';
  if (ext === 'mp4') return 'mp4';
  if (['mp3', 'wav', 'opus'].includes(ext)) return 'opus';
  return 'stream';
}

/**
 * receive_id_type 由 ID 前缀决定，而不是会话类型：
 * 入站消息的 conversation.id 始终是 chat_id（oc_，单聊/群聊通用），
 * 主动发送若显式传 open_id（ou_）/union_id（on_）也能正确投递。
 */
function feishuReceiveIdType(id: string): string {
  if (id.startsWith('ou_')) return 'open_id';
  if (id.startsWith('on_')) return 'union_id';
  return 'chat_id';
}

function safeParse(content: unknown): any {
  if (typeof content !== 'string') return content;
  try { return JSON.parse(content); } catch { return content; }
}

function pickText(content: any): string {
  if (typeof content === 'object' && content) return content.text ?? content.title ?? '';
  return String(content ?? '');
}

export function receive(raw: unknown): UnifiedMessage {
  const r = raw as any;
  // 飞书 v2 事件：{ schema, header, event: { message } }
  const e = r?.event ?? r;
  const m = e?.message ?? {};
  const content = safeParse(m.content);
  const text = pickText(content);
  // 真实飞书事件 sender 与 message 平级（在 event 层）；旧样例把 sender 放在 message 内，两者都兼容
  const sender = e?.sender ?? m?.sender ?? {};
  const senderId = sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? 'unknown';
  const senderName = typeof sender?.name === 'string' && sender.name.trim() ? sender.name.trim() : senderId;
  const now = new Date().toISOString();
  const kind = m.message_type;
  const type = kind === 'image' || kind === 'sticker'
    ? 'image'
    : kind === 'file' || kind === 'audio' || kind === 'media'
      ? 'file'
      : inferType(text);
  const chatId = m.chat_id ?? e?.chat_id;
  const chatType = m.chat_type ?? e?.chat_type;

  /**
   * 机器人通道也要保留资源 key：以前只认 `text`，文件/图片进库时
   * attachments 为空，消息只能看到一条空正文，更谈不上下载。
   * key 与 resourceType 交给下载服务，按 tenant_access_token 调
   * `im/v1/messages/:message_id/resources/:key`。
   */
  const attachments: AttachmentInfo[] = [];
  let body = text;
  if (kind === 'file') {
    const fileKey = typeof content?.file_key === 'string' ? content.file_key : '';
    const fileName = typeof content?.file_name === 'string' ? content.file_name : '飞书文件';
    body = fileName ? `[文件] ${fileName}` : '[文件]';
    attachments.push({
      name: fileName,
      mimeType: 'application/octet-stream',
      size: 0,
      ...(fileKey ? { fileKey, resourceType: 'file' as const } : {}),
    });
  } else if (kind === 'image') {
    const imageKey = typeof content?.image_key === 'string' ? content.image_key : '';
    // 图片事件的 content 可能有说明文字（测试/部分富媒体也会带）；没有才用占位符。
    body = text || '[图片]';
    attachments.push({
      name: '图片',
      mimeType: 'image/*',
      size: 0,
      ...(imageKey ? { fileKey: imageKey, resourceType: 'image' as const } : {}),
    });
  } else if (kind === 'audio' || kind === 'media') {
    const fileKey = typeof content?.file_key === 'string' ? content.file_key : '';
    const fileName = typeof content?.file_name === 'string' ? content.file_name : '';
    body = kind === 'audio' ? '[语音]' : `[视频]${fileName ? ` ${fileName}` : ''}`;
    attachments.push({
      name: fileName || (kind === 'audio' ? '语音' : '视频'),
      mimeType: kind === 'audio' ? 'audio/*' : 'video/*',
      size: 0,
      ...(fileKey ? { fileKey, resourceType: 'file' as const } : {}),
    });
  } else if (kind === 'sticker') {
    const imageKey = typeof content?.file_key === 'string' ? content.file_key : '';
    body = '[表情]';
    if (imageKey) {
      attachments.push({ name: '表情', mimeType: 'image/*', size: 0, fileKey: imageKey, resourceType: 'image' });
    }
  }

  return {
    traceId: genTraceId(),
    platform: Platform.FEISHU,
    externalId: m.message_id ?? 'unknown',
    sender: { id: senderId, name: senderName },
    conversation: chatId
      ? { id: String(chatId), type: chatType === 'p2p' ? 'p2p' : 'group' }
      : undefined,
    type,
    body,
    ...(attachments.length > 0 ? { attachments } : {}),
    dueAt: type === 'todo' ? inferDueAt(text) : undefined,
    // 机器人 webhook / 长连接收到的消息：如实标注来源身份（Mock 演示不写）
    ...(isMock(Platform.FEISHU) ? {} : { receivedAs: 'bot' as const }),
    status: MsgStatus.RECEIVED,
    createdAt: now,
    updatedAt: now,
  };
}

export function convert(msg: UnifiedMessage): unknown {
  return {
    // 按人投递（targetUserId）优先：首次给通讯录里的人发消息时还没有 chat_id，
    // 用 open_id 作 receive_id，飞书会自己把单聊会话建出来。
    receive_id: msg.targetUserId ?? msg.conversation?.id ?? msg.sender.id,
    msg_type: 'text',
    content: JSON.stringify({ text: msg.reply ?? msg.body }),
  };
}

export function decrypt(payload: unknown): unknown {
  const p = payload as any;
  if (!p?.encrypt) return payload;
  const key = config.platforms.feishu.encryptKey;
  if (!key) throw new Error('收到加密事件，但未配置 FEISHU_ENCRYPT_KEY');
  return JSON.parse(feishuDecrypt(key, String(p.encrypt)));
}

export function challenge(payload: unknown): unknown | undefined {
  const p = payload as any;
  if (p?.type !== 'url_verification') return undefined;
  return { challenge: p.challenge };
}

export function verify(payload: unknown, sig: string): boolean {
  if (isMock(Platform.FEISHU)) return verifyMock(sig);
  const expected = config.platforms.feishu.verifyToken;
  if (!expected) return false;
  const p = payload as any;
  const token = p?.header?.token ?? p?.token;
  return typeof token === 'string' && token === expected;
}

/**
 * 发送成功后登记回执：message_id 推入回执列表，并注册自环识别（见 recentOutbound）。
 * `account` = 本次发送用的账号槽位：只让「发出这条消息的那个账号」认得它是回声。
 */
function pushReceipt(data: any, receipts: string[], account?: string): void {
  if (data.data?.message_id) {
    const id = String(data.data.message_id);
    receipts.push(id);
    rememberOutboundMessageId(id, account);
  }
}

/**
 * 发送：文本走 im/v1/messages（text），文件走「im/v1/files 上传 → im/v1/messages（file）」。
 * 文本与文件可同一笔发送；任一步失败即整笔抛错，由中枢置 failed 并写死信队列，
 * 绝不出现「文本发出去了、文件悄悄丢了却报成功」的假闭环。
 */
export async function send(
  msg: UnifiedMessage,
  attachments: OutboundAttachment[] = [],
  opts: SendOptions = {},
): Promise<SendResult> {
  const text = msg.reply ?? msg.body;
  const payload = convert(msg) as any;
  if (isMock(Platform.FEISHU)) {
    return mockSend(
      Platform.FEISHU,
      attachments.length > 0 ? { ...payload, attachments: describeAttachments(attachments) } : payload,
    );
  }
  assertRealSendable(Platform.FEISHU);

  // 收件人：通讯录里的人（open_id）优先，其次才是会话 chat_id。
  // 两者走不同的 receive_id_type，混用会被飞书判成「无效的接收者」。
  const chatId = msg.targetUserId ?? msg.conversation?.id;
  if (!chatId) throw new Error('飞书真实发送缺少目标：需要 conversation.id（会话）或 targetUserId（通讯录人员）');

  const { token, identity } = await resolveSendToken(msg.sendIdentity, opts.tokenAccount);
  const auth = { Authorization: `Bearer ${token}` };
  const base = config.platforms.feishu.baseUrl;
  const receiveIdType = feishuReceiveIdType(chatId);
  const sendUrl = `${base}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`;
  const receipts: string[] = [];

  if (text) {
    const data = await postJson(sendUrl, payload, auth);
    if (data.code !== 0) throw new Error(`飞书文本发送失败: ${data.code} ${data.msg ?? ''}`);
    pushReceipt(data, receipts, opts.tokenAccount);
  }

  for (const a of attachments) {
    const uploaded = await postMultipart(
      `${base}/open-apis/im/v1/files`,
      [
        { name: 'file_type', value: feishuFileType(a) },
        { name: 'file_name', value: a.name },
      ],
      { field: 'file', filename: a.name, contentType: a.mimeType, content: decodeAttachment(a) },
      auth,
    );
    if (uploaded.code !== 0 || !uploaded.data?.file_key) {
      throw new Error(`飞书文件上传失败: ${uploaded.code ?? 'unknown'} ${uploaded.msg ?? ''}`);
    }
    const data = await postJson(
      sendUrl,
      { receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: uploaded.data.file_key }) },
      auth,
    );
    if (data.code !== 0) throw new Error(`飞书文件消息发送失败: ${data.code} ${data.msg ?? ''}`);
    pushReceipt(data, receipts, opts.tokenAccount);
  }

  return { ok: true, mode: 'real', platformReply: receipts.join(',') || undefined, identity };
}

export const feishuConnector: PlatformConnector = {
  verify, decrypt, challenge, receive, send, isSelfEcho, convert,
};
