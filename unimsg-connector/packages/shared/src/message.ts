/**
 * 统一消息契约（前后端共享 · 评分强制契约，见文档 2.3）
 *
 * 这是整个系统的"宪法"：三平台适配器、中枢服务、REST 路由、前端
 * 全部围绕这些类型与接口编写。任何一端改动都必须保持强一致。
 */

/** 支持接入的平台（附加项要求 ≥3 平台） */
export enum Platform {
  FEISHU = 'feishu',
  DINGTALK = 'dingtalk',
  /** 邮箱（QQ / 163 …）：IMAP 轮询收、SMTP 发，可挂多个账号 */
  MAIL = 'mail',
  /**
   * 微信个人版：官方不开放收发 API，采用 RPA 方式接入。
   * - 收：本地 RPA 桥读微信桌面端消息 → 复用 webhook 入库链路；
   * - 发：connector.send() 把内容交给本地 RPA 桥模拟键鼠发送。
   * 通道是否真实由 WECHAT_MODE 决定（mock / real），real 即 RPA 真实操作。
   */
  WECHAT = 'wechat',
}

/** 闭环状态机（文档 1.3）：received→processing→replied→sent→synced，失败进 failed */
export enum MsgStatus {
  RECEIVED = 'received',
  PROCESSING = 'processing',
  REPLIED = 'replied',
  SENT = 'sent',
  SYNCED = 'synced',
  FAILED = 'failed',
}

/** 消息类型 */
export type MsgType = 'text' | 'image' | 'file' | 'todo';

/** 发送方 */
export interface Sender {
  name: string;
  id: string;
}

/**
 * 一次回写实际走的通道：真实平台接口（real）还是本地模拟（mock）。
 * 契约强制：任何"成功"都必须带上它，前端据此标注「模拟发送」，
 * 绝不把 Mock 的结果伪装成真实平台已收到。
 */
export type DeliveryMode = 'real' | 'mock';

/** 回写投递信息（成功发送后写入消息，前端与回放可见） */
export interface DeliveryInfo {
  mode: DeliveryMode;
  /** 真实平台返回的凭证（飞书 message_id / 钉钉 processQueryKey / SMTP 回执） */
  platformReply?: string;
  at: string;
  /** 本次真实发送实际使用的身份（本人 / 机器人）；Mock 模式不写（如实标注） */
  identity?: IdentityRole;
  /**
   * RPA 等无平台回执的通道：是否已核对发到目标会话。
   * 缺省 = 该平台没有这个语义；false = 已提交但未核对，不能显示为已同步。
   */
  verified?: boolean;
}

/** 连接器发送结果：mode 必须如实反映本次是真实接口还是本地模拟 */
export interface SendResult {
  ok: boolean;
  platformReply?: string;
  mode: DeliveryMode;
  /** 真实发送时实际使用的身份（机器人 / 用户本人）；Mock 不填 */
  identity?: IdentityRole;
  /**
   * RPA 等无法从平台拿到回执的通道：是否已核对「发到了目标会话」。
   * 只有桥确认过才是 true；false 表示已提交但未核对，界面不能写成已同步。
   */
  verified?: boolean;
}

/**
 * 出站附件体积上限（赛题 A 功能需求「发送文本消息、文件等」）。
 * 前后端共用同一份常量：前端在选文件时就拦截，服务端在解析前再拒一次，
 * 避免两层阈值漂移，也避免把超大 base64 打进请求体。
 */
export const FILE_LIMITS = {
  maxFiles: 5,
  /**
   * 单文件 20MB / 总 40MB。
   * 原来 10MB 对 PPT、带图的 Word 太紧，用户选了文件直接被拦下，
   * 体感就是「添加文件没实现」。放宽后 base64 约 54MB，需配合 MAX_UPLOAD_MB=64。
   */
  maxFileBytes: 20 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
} as const;

/**
 * 出站附件（统一入口 → 平台）。
 * `contentBase64` 只在一次请求的在途生命周期里存在：
 * 服务端校验并投递后立即丢弃，绝不写入消息、闭环日志、WS 广播或 sentBox 日志。
 */
export interface OutboundAttachment {
  /** 原始文件名（含扩展名） */
  name: string;
  /** MIME 类型，如 application/pdf */
  mimeType: string;
  /** 原始字节数；服务端会用解码后的实际长度复核，防伪造 */
  size: number;
  /** 文件内容的 base64（不含 data: 前缀） */
  contentBase64: string;
}

/**
 * 附件的「可展示元数据」：不含文件内容，安全入库 / 广播 / 回放。
 * 有附件的消息在收件箱、详情页与全链路回放里都能看到文件名与大小。
 */
export interface AttachmentInfo {
  name: string;
  mimeType: string;
  size: number;
  /**
   * 平台侧媒体 ID（钉钉图片/文件消息）。
   * 有它才能按需下载原图做预览；本地上传的文件没有这个字段。
   */
  mediaId?: string;
  /**
   * 平台侧文件 ID（钉钉本人文件回推的 `fileId`）。
   *
   * 钉钉个人事件回推文件时，正文里只有 `[文件] 名称 fileId: …`；
   * 要真正下载必须保留这个 ID（`dws drive download --node <fileId>`）。
   * 与 `mediaId` 是两套资源体系，不能互相替代。
   */
  fileId?: string;
  /**
   * 飞书资源 key（`file_key` / `image_key`）。
   * 下载走 `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=file|image`，
   * 由附件所属消息的 `receivedAs` / `delivery.identity` 决定用本人 token 还是机器人 token。
   */
  fileKey?: string;
  /** 飞书资源类型：资源接口必须区分图片与文件（缺省按 MIME 推断） */
  resourceType?: 'file' | 'image';
  /**
   * 微信 RPA 桥签发的不透明文件 token（新版桥；推荐）。
   *
   * 不再把本机绝对路径写进消息：桥维护 token → 真实路径的内存映射，
   * 后端只拿 token 调 `GET /file?token=…`。桥重启后旧 token 失效，
   * 需要重新拉取该会话才能生成新 token。
   */
  fileToken?: string;
  /**
   * 微信 RPA 桥读到的「本机已落盘文件」绝对路径（仅旧版桥兼容）。
   *
   * 微信没有媒体下载 API，文件是微信客户端自己存到本机的，所以只能记路径。
   * 下载时后端**不直接读盘**，而是拿这个路径向本机 RPA 桥的 `GET /file` 要字节，
   * 由桥做目录白名单校验，信任边界留在桥这一侧。
   */
  localPath?: string;
  /**
   * 邮件附件：收到这封邮件时的 IMAP UID（消息 externalId = `account:folder:uid` 的第三段）。
   *
   * 邮件附件内容不入库，下载时后端按 account/folder/uid 重新拉取原始报文、
   * 解出同名 MIME part 返回字节——所以邮件附件全部可下载，前提是原信还在邮箱里。
   * 与 mediaId / fileId / fileKey / fileToken 同为「平台资源引用」体系。
   */
  mailUid?: number;
  /**
   * 图片的缩略预览（data URL）。仅对图片、且体积在阈值内生成。
   *
   * 为什么不走「按需下载接口」：演示环境没有对象存储，图片本身就要经请求体传上来，
   * 直接带一个预览串最省事，气泡里能立刻看到图，点开还能放大。
   * 非图片或超过阈值的附件不带这个字段，前端仍按文件卡片展示。
   */
  preview?: string;
}

/** 平台发送能力：前端据此放开/禁用文件按钮，并如实展示平台边界 */
export interface SendCapabilities {
  platform: Platform;
  /** 当前实际通道：真实接口 / 本地模拟 */
  mode: DeliveryMode;
  text: boolean;
  file: boolean;
  maxFiles: number;
  maxFileBytes: number;
  /** 平台限制说明（如钉钉机器人需媒体上传权限） */
  note?: string;
}

/**
 * 手动待办标题长度上限（前后端同一份常量，避免两层阈值漂移）。
 * 待办标题是清单里的一行字，不替代正文，因此不需要消息正文那么长。
 */
export const TODO_TITLE_MAX = 120;

/**
 * 手动待办草稿（新建发送时「同时加为待办」填写，也可用于对已有消息手动加待办）。
 *
 * 设计：待办就是一条消息记录本身（不另造一条幽灵消息），所以这里只带
 * 用户手填的补充信息——标题默认用消息内容，截止时间不填 = 未设置截止。
 */
export interface TodoDraft {
  /** 待办标题（选填，最长 120 字符）；不填时展示消息内容 */
  title?: string;
  /** 截止时间（ISO 8601，选填）；不填 = 未设置截止，前端不伪造时间 */
  dueAt?: string;
}

/**
 * 从统一入口「主动」向指定平台发送请求（赛题 A 功能需求 3）。
 * 与 reply 的区别：不依赖先收到某条消息，可指定平台 + 目标会话 + 文本 + 文件。
 */
export interface ComposeRequest {
  platform: Platform;
  /** 目标会话：飞书 chat_id / 钉钉 openConversationId / 微信会话名 / 邮箱收件地址 */
  conversationId?: string;
  conversationType?: 'group' | 'p2p';
  /**
   * 目标会话的展示名（来自选择器的名字）。
   * 主动发送时后端拿不到会话名，不传的话这条消息在收件箱里会形成一个**没有名字的会话**；
   * 传了就记进 conversation.title，新建会话直接显示人话。
   */
  conversationTitle?: string;
  /**
   * 「直接发给通讯录里的某个人」——赛题 A 层次 3 的核心入口。
   *
   * 与 conversationId 的区别：conversationId 要求**先有这个会话**（收到过消息，或
   * 平台会话列表里已经存在），而 targetUserId 是平台侧的人员 ID（飞书 open_id /
   * 钉钉 userId），首次给一个人发消息靠它——平台会自己把单聊会话建起来。
   *
   * 给了 targetUserId 时 conversationId 可以不传；两者同时给时以 targetUserId 为准，
   * conversationTitle 仍会用作会话显示名。
   */
  targetUserId?: string;
  /** 邮箱平台专用：从哪个邮箱账号发出（MAIL_<KEY> 的 key）；不填则用首个已配置账号 */
  mailAccount?: string;
  /**
   * 指定本次发送身份（本人 / 机器人）。不填 = 用该平台的 `effectiveSend`。
   * 服务端会校验：请求的身份当前不可用时回 400 中文错误，绝不悄悄换身份。
   */
  identity?: IdentityRole;
  text: string;
  attachments?: OutboundAttachment[];
  /**
   * 手动加一条待办（选填）：发送的这条消息同时进入待办清单。
   * 不传 = 普通发送；传 `{}` = 只加待办、标题与截止都用默认（标题回退消息内容）。
   * 服务端在同一条消息记录上原子写入，不额外发一次「加入待办」请求，避免并发竞态。
   */
  todo?: TodoDraft;
}

/** 主动发送回执：与 reply 的 202 响应同构，便于前端复用同一套状态推进 */
export interface ComposeAck {
  message: UnifiedMessage;
  taskId: string;
}

// ---------------------------------------------------------------------------
// 人工处理动作：状态流转 / 跨平台转发 / 优先级
//
// 这三个动作都复用既有的出站链路（connector.send + 限流 + 退避 + trace），
// 不新建旁路——否则「自动回复、人工回复、状态回执」会各走一套，状态回流对不上。
// ---------------------------------------------------------------------------

/**
 * 人工可设的优先级。
 *
 * 与 intent（意图）正交：意图说明「这是什么」，优先级说明「要先做哪个」。
 * AI / 规则只给默认值；用户随时可改，改动记进闭环日志形成 Feedback 样本。
 */
export type Priority = 'urgent' | 'normal' | 'low';

export const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, normal: 1, low: 2 };

export const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: '紧急',
  normal: '普通',
  low: '不急',
};

/** 状态流转请求：notify=true 时才向原会话发一条回执（默认只在内部生效） */
export interface StatusChangeRequest {
  status: MsgStatus;
  /**
   * 是否把这次状态变更回写到原平台会话。
   *
   * 默认 false：状态首先是处理人自己的进度记录。系统消息发多了会把真实对话
   * 顶出视野，属于「用功能换体验」的负优化；需要对方知道时由用户显式勾选。
   */
  notify?: boolean;
  /** 自定义回执文案；不传 = 「[LinkHub] 该消息已标记为「处理中」」 */
  note?: string;
}

/** 状态流转结果：notified 如实反映回执有没有真的发出（Mock 也算，但要带 mode） */
export interface StatusChangeResult {
  message: UnifiedMessage;
  notified: boolean;
  /** 回执实际走的通道；未发回执时不传 */
  notifyMode?: DeliveryMode;
  /** 未发回执 / 回执失败的原因 */
  notifyReason?: string;
}

/** 跨平台转发请求：把 A 平台的消息推到 B 平台的指定会话 */
export interface ForwardRequest {
  platform: Platform;
  /** 目标会话：飞书 chat_id / 钉钉 openConversationId / 企微 userid / 邮箱收件地址 */
  conversationId?: string;
  conversationType?: 'group' | 'p2p';
  conversationTitle?: string;
  /** 邮箱平台专用：从哪个邮箱账号发出 */
  mailAccount?: string;
  /** 本次发送身份；不填 = 平台策略 */
  identity?: IdentityRole;
  /** 转发时附加的说明（会拼在转发正文之前） */
  note?: string;
}

/** 优先级修改请求 */
export interface PriorityChangeRequest {
  priority: Priority;
}

/** 优先级修改结果：old 用于前端 toast 与闭环日志对照 */
export interface PriorityChangeResult {
  message: UnifiedMessage;
  old: Priority;
  source: 'manual';
}

// ---------------------------------------------------------------------------
// 自动回复规则（赛题 A 官方闭环：「自动或人工回复」里的「自动」那一半）
// ---------------------------------------------------------------------------

/**
 * 一条自动回复规则。
 *
 * 匹配刻意做得朴素：platform 过滤 + keyword 不区分大小写包含。
 * keyword 为空 = 该平台任何消息都命中（兜底规则）；platform 为空 = 所有平台。
 * 不用正则 / 语义匹配：规则要能在答辩现场一句话解释清楚。
 */
export interface AutoRule {
  id: string;
  platform?: Platform;
  keyword?: string;
  replyText: string;
  /** 数字越小越先匹配（同优先级按创建时间） */
  priority: number;
  enabled: boolean;
  /** 命中次数：看板据此举证「规则真的在用」 */
  hitCount: number;
  lastHitAt?: string;
  createdAt: string;
}

/** 新建/更新规则入参 */
export interface AutoRuleInput {
  /**
   * 适用平台。PATCH 传 null = 清空为「所有平台」；
   * JSON 序列化会保留显式 null（undefined 会被丢掉），服务端按 `'platform' in patch` 判断。
   */
  platform?: Platform | null;
  /** 关键词；空串 = 清空为该平台的兜底规则 */
  keyword?: string;
  replyText: string;
  priority?: number;
  enabled?: boolean;
}

// ---------------------------------------------------------------------------
// 统计看板（支撑「状态流转与数据反馈」的可视化证据）
// ---------------------------------------------------------------------------

export interface StatsOverview {
  totals: {
    messages: number;
    inbound: number;
    outbound: number;
    replied: number;
    pending: number;
    failed: number;
    todos: number;
    done: number;
  };
  byPlatform: Array<{
    platform: Platform;
    total: number;
    inbound: number;
    outbound: number;
    replied: number;
    pending: number;
    failed: number;
  }>;
  byStatus: Record<string, number>;
  delivery: { real: number; mock: number };
  dlq: number;
  /** 从「收到」到「发出」的平均秒数；没有可计算的样本时为 null（不伪造 0） */
  avgHandleSeconds: number | null;
  rules: { total: number; hits: number };
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// 通用接入通道：任何外部采集器按统一格式推消息进来（幂等）
// ---------------------------------------------------------------------------

export interface IngestRequest {
  platform: Platform;
  /** 平台内唯一消息 ID（幂等键）；缺失直接 400，不允许占住 unknown */
  externalId: string;
  sender?: { id?: string; name?: string };
  conversation?: { id: string; type?: 'group' | 'p2p'; title?: string };
  type?: MsgType;
  body: string;
  /** 平台侧消息时间（ISO）；不传 = 服务端当前时间 */
  createdAt?: string;
  /**
   * 调用方自带 traceId（便于与自己系统的日志对齐）；不传 = 服务端生成。
   * 校验：非空字符串、<=64 字符、且不得与已有消息撞键（traceId 是消息主键，
   * 撞键会整条覆盖既有消息，路由层直接 400）。
   */
  traceId?: string;
  /** 原始 payload。当前版本 raw 不入库（实现比契约更保守）；如需排障请走平台 webhook 原始日志。 */
  raw?: unknown;
}

// ---------------------------------------------------------------------------
// 身份能力（本人账号接收 / 本人账号发送）—— 见 docs/personal-identity.md
//
// 背景：机器人方案要求「每个人把自己的机器人拉进每个群」，不可接受。
// 本项目因此支持以员工【本人账号】收发；机器人身份保留为兼容/兜底，绝不删除。
// 任何状态下都必须如实标注当前是「本人 / 机器人 / Mock」，不允许含糊。
// ---------------------------------------------------------------------------

/** 一次收发实际使用的身份：机器人 / 用户本人 */
export type IdentityRole = 'bot' | 'user';

/**
 * 身份策略（每个平台独立配置）：
 *  - auto：已连接本人身份就用本人，否则用机器人；
 *  - bot ：固定机器人（即使已连接本人身份）；
 *  - user：固定本人，未连接/失效时显式报错，绝不悄悄回退机器人。
 */
export type IdentityPolicy = 'auto' | 'bot' | 'user';

/**
 * 本人身份连接状态（不含任何令牌值，可安全下发前端 / 写入日志）。
 *
 * 状态语义：
 *  - unavailable：本机/本环境不具备连接条件（飞书缺 App 凭据、钉钉没装 dws）；
 *  - not_linked ：具备条件但用户尚未授权；
 *  - linked     ：已连接且当前可用；
 *  - expired    ：授权过期（可用 refresh 自动续期，或需重新授权）；
 *  - error      ：探测/读取失败（令牌文件损坏、dws 异常等），hint 给修复方式。
 */
export interface UserIdentityStatus {
  state: 'unavailable' | 'not_linked' | 'linked' | 'expired' | 'error';
  /** 已连接且当前可用（state === 'linked'） */
  linked: boolean;
  /** 展示名：飞书授权用户名 / dws 档案显示名；可脱敏 */
  displayName?: string;
  /** 附加说明：dws 版本、档案 corp:user（脱敏）、令牌到期时间等 */
  detail?: string;
  /** 授权/令牌到期时间（ISO，仅本人身份通道有） */
  expiresAt?: string;
  /** 人类可读：当前状态 + 下一步怎么修（中文、可操作） */
  hint: string;
  /** 现在是否可以发起连接（飞书 App 凭据齐全 / dws 已安装） */
  canLink: boolean;
  /** 连接方式：飞书=oauth（浏览器授权页）；钉钉=cli（dws auth login） */
  linkMethod: 'oauth' | 'cli';
  /** 钉钉：用户需要在终端执行的命令（无浏览器/容器部署时展示） */
  loginCommand?: string;
}

/**
 * 一个平台的完整身份视图（`GET /api/accounts` 下发，前端直接渲染）。
 *
 * `effectiveSend/effectiveReceive` 是**本次实际生效**的身份：平台整体为 Mock 时
 * 统一给 'mock'，绝不把模拟通道说成本人或机器人。
 */
export interface PlatformIdentityView {
  /** 用户配置的策略（FEISHU_IDENTITY / DINGTALK_IDENTITY） */
  policy: IdentityPolicy;
  /** 本次发送实际身份；'mock' = 平台整体走本地模拟 */
  effectiveSend: IdentityRole | 'mock';
  /** 本次接收实际身份；'mock' = 平台整体走本地模拟 */
  effectiveReceive: IdentityRole | 'mock';
  user: UserIdentityStatus;
  /** 机器人通道是否可用（凭据齐全） */
  botAvailable: boolean;
  /** 机器人通道的人话说明（含不可用原因与修复方式） */
  botHint: string;
  /** 本次接收走什么通道的人话说明，例如「本人身份：飞书用户轮询（20s）」「机器人长连接」 */
  receiveHint: string;
  /** 本次发送走什么通道的人话说明 */
  sendHint: string;
}

/** 会话（真实回写必须知道发回哪里） */
export interface Conversation {
  id: string;
  type: 'group' | 'p2p';
  /** 群名称等展示用信息（平台返回才有，例如钉钉 conversationTitle；不参与发送） */
  title?: string;
}

/**
 * 统一消息标准格式：外部平台的事件无论长什么样，
 * 经适配器 convert 后都收敛成这一种结构，后端只认这一种。
 */
export interface UnifiedMessage {
  traceId: string; // 全链路追踪号，贯穿"接收→处理→发送→状态变更"
  platform: Platform;
  externalId: string; // 平台侧原始消息 ID
  sender: Sender;
  conversation?: Conversation; // 消息所属会话（群/单聊），真实回写使用
  /**
   * 本次发送的目标是「通讯录里的某个人」时才有的平台人员 ID。
   *
   * 只有主动发起（compose）会写它；收到别人消息 / 回复原会话时一律为空。
   * 适配器据此改走「按人投递」（飞书 receive_id_type=open_id、钉钉 --user），
   * 不再把 conversation.id 当成会话 ID 用——两者在钉钉上是完全不同的参数。
   */
  targetUserId?: string;
  type: MsgType;
  body: string;
  /**
   * 演示样例标记：由「先体验演示 / 注入示例消息」生成的合成消息。
   * 真实模式下它会挂到真实会话上以便演示回复，但界面必须如实标注「演示样例」，
   * 不能让评审误以为这是真实收到的平台消息。
   */
  demo?: boolean;
  intent?: string; // 大模型识别的意图
  /**
   * 意图来自哪条通道：真实大模型（llm）还是内置规则（rules）。
   * 与 DeliveryMode 同一原则——前端如实标注，绝不把规则结果说成大模型。
   */
  intentSource?: 'llm' | 'rules';
  /**
   * 生成这条建议时实际生效的厂商显示名与模型 ID（仅 source=llm 时存在）。
   * 消息保留「当时」的值：配置换了以后历史消息不会被回溯改写，前端标签也不再固定写「MiMo 识别」。
   */
  aiProvider?: string;
  aiModel?: string;
  /**
   * 模型本次给出的把握程度（0–1）与据此划分的精度档（仅 source=llm 时存在）。
   * 低精度**不等于失败**：结果仍来自真实模型，只是信息量不足，草稿更短、精度更低；
   * 前端如实标注，不把它伪装成高置信，也不回退成关键词规则。
   */
  aiConfidence?: number;
  aiPrecision?: 'high' | 'low';
  replyDraft?: string; // 大模型给出的可编辑回复草稿
  /**
   * 本次发送要**显式引用**的消息（用户右键/长按某条消息选择「回复」时才有）。
   * 不设置 = 普通发送，不带引用条。
   */
  quoteRef?: {
    /** 被引用消息在平台侧的 ID（钉钉 = openMessageId） */
    messageId: string;
    /** 被引用消息的发送者 ID（钉钉 = senderOpenDingtalkId） */
    senderId: string;
    senderName?: string;
    /** 被引用内容摘要，前端画引用条用 */
    text?: string;
  };
  reply?: string; // 用户最终回写的文本（回写时发送此内容）
  /**
   * 回复历史：**每次回复都追加一条**。
   *
   * `reply` 只保留最新一条（兼容旧逻辑 / 草稿 / 重试），但如果只靠它，
   * 同一会话里连发两条回复会互相覆盖，对话框里永远只剩最后一条 ——
   * 用户看到的就是"新发的把旧的顶掉了"。历史条目按 at 升序，渲染成独立气泡。
   */
  replies?: Array<{
    /** 回复正文（与当时实际发出的内容一致）；纯附件回复为空串 */
    text: string;
    /** 发送时间（ISO） */
    at: string;
    /** 这次回复引用了哪条消息（只有用户显式「回复某条」时才有） */
    quote?: { text: string; senderName: string };
    /**
     * 这次回复带的附件。纯文件回复没有正文，不记附件就会显示成一个空气泡。
     */
    attachments?: AttachmentInfo[];
    /**
     * 这次回复**实际**用哪个身份发出的（真实通道才写；Mock 不写，如实标注）。
     * 每条回复各记各的：同一条消息先后用本人 / 机器人回过时，气泡不能共用一个标签。
     */
    identity?: IdentityRole;
    /**
     * 这次回写失败了（没送到平台）。条目仍然保留，用户能看到"这条没发出去"并重试，
     * 而不是让气泡停在"发送中"永远不动。
     */
    failed?: boolean;
    /** 失败原因摘要（与 message.failureReason 同源，便于逐条展示） */
    failureReason?: string;
  }>;
  done?: boolean; // 是否已标记完成（待办类）
  /**
   * 稍后处理（Snooze）到期时刻（ISO）。评审 P1-6：
   * 到期前该消息不进收件箱列表（会话级由前端按当前时间过滤），到期由壳上的提醒
   * hook 提示一次并回到列表；`snoozedUntil` 只存时刻不解释语义，取消 = 清空。
   * 服务端不参与到期判定——纯时间流逝的判定留在客户端，30s 心跳驱动。
   */
  snoozedUntil?: string;
  /**
   * 本条消息是通过哪种身份收到的：本人账号接收 / 机器人接收。
   * 真实接收通道必填；Mock 演示消息不写（如实标注，绝不冒充真实接收）。
   */
  receivedAs?: IdentityRole;
  /**
   * 阅读状态：用户第一次在统一入口打开这条消息的时间（ISO）。
   * 未设置 = 未读。与 status（业务流转）正交——「已同步」不代表「我看过」。
   */
  readAt?: string;
  /**
   * 消息方向：`in` = 对方发来的，`out` = 通过 LinkHub 或本人账号发出的。
   *
   * 为什么需要：钉钉个人事件会把「自己刚发出的消息」再推回来（回声），
   * 平台不提供 openDingTalkId 因而无法按身份过滤。识别为 out 之后，
   * 会话列表不再把它算成新消息、不产生未读，聊天区渲染在右侧。
   * 缺省（旧数据 / Mock）按 `in` 处理，保持向后兼容。
   */
  direction?: 'in' | 'out';
  /**
   * 归属账号（本地账号体系的 user.id）。
   * 缺省 = 未归属的历史/演示数据，登录用户可「认领」收进自己的收件箱。
   * 用部署令牌（API_TOKEN，无人登录）访问时不按它过滤，保证单机演示零改动。
   */
  ownerId?: string;
  /**
   * 待办截止时间（ISO）。演示环境由服务端从正文做启发式推断（"明天 18:00"/"周三"/"12月3日"），
   * 解析不出就是 undefined —— 前端归入"未设置截止"，不伪造时间。
   */
  dueAt?: string;
  /**
   * 手动添加待办时用户自己填的标题。
   * 待办本身仍是一条消息（`type='todo'`），正文保留原消息内容；
   * 前端待办清单优先展示 todoTitle，没有时回退 body —— 不覆盖正文，回放仍看得到原话。
   */
  todoTitle?: string;
  /**
   * 处理优先级：AI / 规则给默认值，用户可人工改。
   * 缺省 = 还没判定（旧数据 / Mock），前端按「普通」展示但不写入消息。
   */
  priority?: Priority;
  /** 当前优先级来自哪条通道：llm / rules / manual。与 intentSource 同一原则，如实标注。 */
  prioritySource?: 'llm' | 'rules' | 'manual';
  needsReview?: boolean; // OCR 低置信/失败时标记“待人工确认”
  status: MsgStatus;
  createdAt: string;
  updatedAt: string;
  /** 仅后端内部使用：回写后平台返回的内容（不暴露敏感信息给前端） */
  platformReply?: string;
  /** 仅后端内部使用：邮箱回写需要的会话信息（账号 / 被回复的 Message-ID / 原主题） */
  mailMeta?: { account: string; inReplyTo: string; subject: string };
  /** 回写投递方式（成功后写入；Mock 模式也如实记录，便于前端标注"模拟发送"） */
  delivery?: DeliveryInfo;
  /**
   * 发送失败原因（人话摘要，最长约 300 字）：
   * 前端详情页 / toast 直接展示，用户不用去回放里翻。完整原因仍写入闭环日志与死信队列。
   */
  failureReason?: string;
  /**
   * 本次发送期望使用的身份（由统一入口显式指定时写入，随消息传给 connector.send）。
   * 不写 = 按平台的 `effectiveSend` 策略解析。connector 必须遵守：
   * 显式 user 时强制本人（不可用则中文报错），显式 bot 时强制机器人，绝不默默换身份。
   */
  sendIdentity?: IdentityRole;
  /**
   * 本次发送/接收携带的附件元数据（只有文件名、类型、大小，绝不含文件内容）。
   * 让「发送文件」这一步在统一入口与全链路回放里同样可追踪。
   */
  attachments?: AttachmentInfo[];
  /**
   * 回复时带的附件。
   *
   * 和 `attachments` 分开：`attachments` 是「这条消息自己带的附件」（对方发来的图片、
   * 或统一入口新建发送时附的文件）；回复附件属于那条回复，渲染时挂在回复气泡上，
   * 否则会跑到原消息上，看起来像「我把图发进了对方那句话里」。
   */
  replyAttachments?: AttachmentInfo[];
}

/**
 * 平台连接器统一接口：新增一个平台，只需要实现这一个接口。
 * 文档明确要求 verify/receive/send/convert 四件套，这是可扩展性加分点。
 */
export interface SendOptions {
  /**
   * 本次发送使用的平台授权槽位（LinkHub 账号 ID）。
   * 不传 = 默认槽位（机器主人 / 单用户部署）。
   */
  tokenAccount?: string;
}

export interface PlatformConnector {
  /** 回调验签：校验平台推过来的事件确实来自该平台（防伪造） */
  verify(payload: unknown, sig: string, headers?: Record<string, string | string[] | undefined>): boolean;
  /** 解密加密回调；不需要解密时返回原样 */
  decrypt?(payload: unknown): unknown;
  /** URL 验证握手：需要原样返回 challenge 时实现 */
  challenge?(payload: unknown): unknown | undefined;
  /** 外部事件 → 统一消息 */
  receive(raw: unknown): UnifiedMessage;
  /**
   * 统一消息 → 平台（真实发送 / Mock 模拟发送），结果必须带上是哪条通道。
   * `attachments` 为可选出站附件：文本与文件可同一笔发送，各平台适配器自行
   * 完成「上传媒体 → 发送文件消息」的格式转换；不支持时显式报错，绝不静默丢文件。
   *
   * `opts.tokenAccount`：本次发送该用**谁的**平台授权（多账号场景）。
   * 由服务层决定并传入——只有那一层知道「机器主人是谁」；适配器只管按槽位取令牌。
   * 不传 = 默认槽位（机器主人 / 单用户部署）。
   */
  send(msg: UnifiedMessage, attachments?: OutboundAttachment[], opts?: SendOptions): Promise<SendResult>;
  /**
   * 是否为「本进程刚发出的消息」被机器人作为入站事件收回。
   * 飞书用用户身份发送时，单聊里的消息会再次触发 im.message.receive_v1；
   * 中枢据此丢弃自环事件，避免自己给自己造一条新消息。
   */
  isSelfEcho?(raw: unknown): boolean;
  /** 统一消息 → 平台外部格式（回写前的格式转换） */
  convert(msg: UnifiedMessage): unknown;
}

/**
 * 消息服务接口（REST 暴露给前端）：
 * list 展示、reply 触发回写+状态机、markDone 标记完成、getTrace 全链路回放。
 */
export interface MessageService {
  list(filter?: { platform?: Platform; status?: MsgStatus }): UnifiedMessage[];
  reply(id: string, text: string, attachments?: OutboundAttachment[]): Promise<ComposeAck>;
  /** 从统一入口主动向指定平台发送文本 / 文件，并把全过程纳入同一条闭环 trace */
  compose(req: ComposeRequest): Promise<ComposeAck>;
  markDone(id: string): Promise<void>;
  getTrace(traceId: string): UnifiedMessage[];
}

/**
 * 闭环日志条目：每条消息的每次状态/事件变更都写一条，
 * 配合 traceId 即可"回放"任意一条消息的全链路（文档 1.3 持续优化/可回放）。
 */
export interface TraceEntry {
  traceId: string;
  platform: Platform;
  status: MsgStatus;
  event: string; // 例如 'receive' | 'reply' | 'send' | 'synced' | 'failed'
  detail?: string;
  at: string; // ISO 时间
}
