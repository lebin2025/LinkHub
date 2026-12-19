/**
 * 平台应用凭据字段定义（前端唯一来源）：
 *  - 字段键与 PUT /api/app-config 的 payload 对齐；
 *  - label 用普通客户能看懂的中文，envKey 只用于「也可写 .env」提示，不直接堆在界面上；
 *  - secret 类字段用 password 输入、保存后不回显。
 */
import type { AppConfigPlatformId } from '../../services/api';

export type AppConfigGroup = AppConfigPlatformId | 'llm';

export interface AppConfigFieldDef {
  key: string;
  label: string;
  /** secret 类字段：password 输入 + 保存后不回显 */
  secret?: boolean;
  /** 可选字段（不填不影响主线） */
  optional?: boolean;
  placeholder?: string;
  /** 布尔开关（如 stream 长连接）；保存时提交 true/false */
  type?: 'text' | 'switch';
  /** 对应 .env 键名（仅提示用） */
  envKey?: string;
  note?: string;
}

export interface AppConfigGroupDef {
  id: AppConfigGroup;
  label: string;
  /** 分组说明（普通客户语言） */
  hint: string;
  fields: AppConfigFieldDef[];
}

export const APP_CONFIG_GROUPS: AppConfigGroupDef[] = [
  {
    id: 'feishu',
    label: '飞书',
    hint: '请管理员从飞书应用的「凭证与基础信息」复制 App ID 和 App Secret，分别填入下方。',
    fields: [
      { key: 'appId', label: 'App ID', placeholder: 'cli_xxxxxxxxxxxx', envKey: 'FEISHU_APP_ID' },
      { key: 'appSecret', label: 'App Secret', secret: true, envKey: 'FEISHU_APP_SECRET' },
      { key: 'contactSearch', type: 'switch', label: '允许按姓名查通讯录', optional: true,
        envKey: 'FEISHU_CONTACT_SEARCH', note: '请管理员先开通「搜索用户」权限并发布应用。重启 LinkHub 后重新授权。' },
      { key: 'watchGroups', label: '接收普通发言的群', optional: true, placeholder: 'oc_…，多个群用逗号分隔',
        envKey: 'FEISHU_WATCH_GROUPS', note: '在飞书卡片点「检查连接状态」，检查通过后可查找并复制你有权接收的群 ID。其他群只收 @你的消息。' },
      {
        key: 'verifyToken',
        label: 'Verification Token',
        optional: true,
        envKey: 'FEISHU_VERIFY_TOKEN',
        note: '使用长连接可留空。用 Webhook 收消息时请填写。',
      },
      {
        key: 'encryptKey',
        label: 'Encrypt Key',
        secret: true,
        optional: true,
        envKey: 'FEISHU_ENCRYPT_KEY',
        note: '使用长连接可留空。开启消息加密时请填写。',
      },
      {
        key: 'stream',
        label: '使用长连接（Stream）',
        optional: true,
        type: 'switch',
        envKey: 'FEISHU_STREAM',
        note: '建议保持开启。仅在管理员已设置接收地址时关闭。',
      },
    ],
  },
  {
    id: 'dingtalk',
    label: '钉钉',
    hint: '用自己的账号时，打开「只用我的钉钉账号」并保存。使用机器人时再填写应用信息。',
    fields: [
      { key: 'clientId', label: 'Client ID', placeholder: 'dingxxxxxxxx', envKey: 'DINGTALK_CLIENT_ID' },
      { key: 'clientSecret', label: 'Client Secret', secret: true, envKey: 'DINGTALK_CLIENT_SECRET' },
      { key: 'robotCode', label: 'Robot Code', optional: true, envKey: 'DINGTALK_ROBOT_CODE' },
      { key: 'watchGroups', label: '接收普通发言的群', optional: true, envKey: 'DINGTALK_WATCH_GROUPS',
        note: '在下方选择最多 5 个允许接收消息的群，其他群保持原设置。' },
      {
        key: 'aesToken',
        label: 'AES Token',
        optional: true,
        envKey: 'DINGTALK_AES_TOKEN',
        note: '使用机器人接收消息时填写。',
      },
      {
        key: 'aesKey',
        label: 'AES Key',
        secret: true,
        optional: true,
        envKey: 'DINGTALK_AES_KEY',
        note: '使用机器人接收消息时填写。',
      },
      {
        key: 'stream',
        label: '使用长连接（Stream）',
        optional: true,
        type: 'switch',
        envKey: 'DINGTALK_STREAM',
        note: '建议保持开启。仅在管理员已设置接收地址时关闭。',
      },
    ],
  },
  {
    id: 'wechat',
    label: '微信',
    hint: '在这台电脑上登录微信。',
    fields: [
      {
        key: 'bridgeUrl',
        label: '辅助程序地址',
        placeholder: 'http://127.0.0.1:8787',
        optional: true,
        envKey: 'WECHAT_BRIDGE_URL',
        note: '通常保留默认地址。仅在管理员更换了微信助手地址时修改。',
      },
    ],
  },
  {
    id: 'llm',
    label: 'AI 模型（可选）',
    hint: '配置后「AI 辅助」会调用你的模型生成意图与回复草稿；不配置或调用失败时走本地关键词规则，不影响收发。这里填的是「协议类型」，不是厂商中文名。保存后必须重启后端才生效；历史消息可在详情页点「重新生成」用新配置重算。',
    fields: [
      {
        key: 'provider',
        label: '协议类型',
        optional: true,
        placeholder: 'openai',
        envKey: 'LLM_PROVIDER',
        note: '填 openai 即可：火山方舟 / DeepSeek / 通义千问 / 智谱 / MiMo 都是 OpenAI 兼容协议，厂商靠下面的 Base URL 区分。填厂商名也能自动识别；填 mock 则走内置规则。',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        secret: true,
        optional: true,
        envKey: 'LLM_API_KEY',
        note: '只保存在本机服务端，不会下发到浏览器。',
      },
      {
        key: 'baseUrl',
        label: 'API Base URL',
        optional: true,
        placeholder: 'https://ark.cn-beijing.volces.com/api/v3',
        envKey: 'LLM_ENDPOINT',
        note: 'OpenAI 兼容端点（一般带 /v1 或 /api/v3）；旧的 LLM_BASE_URL 也兼容。端点与模型必须属于同一家服务商。',
      },
      {
        key: 'model',
        label: '模型 ID',
        optional: true,
        placeholder: 'doubao-seed-1-6-250615',
        envKey: 'LLM_MODEL',
        note: '必须填控制台里的「模型 ID」而不是显示名，且该模型已在控制台开通；否则接口会返回 404 并回退规则。',
      },
    ],
  },
];

/** 隔离档（个人账号收发）：只保留本人授权与个人收信筛选相关字段，机器人通道字段不显示。 */
const ISOLATED_GROUP_FIELDS: Record<string, { keys: string[]; hint: string; notes?: Record<string, string> }> = {
  feishu: {
    keys: ['appId', 'appSecret', 'watchGroups'],
    hint: '用你们公司的飞书自建应用：App ID 和 App Secret 用于让每位成员用自己的飞书账号授权登录；「接收普通发言的群」留空时所有群的普通发言都收，填写后只收所选群、其他群只收 @你的消息。',
    notes: { watchGroups: '留空 = 所有群的普通发言都接收；填了群 ID（点下方「从本人会话选群」勾选，或粘贴 oc_ 开头 ID，多个用逗号分隔）后，只有这些群收普通发言，其他群只收 @你的消息。' },
  },
  dingtalk: {
    keys: ['watchGroups'],
    hint: '用你自己的钉钉账号收发：这里只设置哪些群接收普通发言，不需要填任何应用凭据。留空时所有群的普通发言都收。',
    notes: { watchGroups: '留空 = 所有群的普通发言都接收；填了群 ID（点下方「从本人会话选群」勾选，最多 5 个，或直接粘贴，多个用逗号分隔）后，只有这些群收普通发言，其他群只收 @你的消息。' },
  },
};

/**
 * 账号隔离档的高级配置只给「个人账号收发」用得上的分组：
 *  - 飞书：App ID / App Secret（本人 OAuth 授权用）+ 接收普通发言的群（个人收信筛选）；
 *  - 钉钉：仅接收普通发言的群（不填任何机器人应用凭据）；
 *  - AI 模型（可选）；
 *  - 钉钉机器人凭据 / 微信桥 / 长连接 / 校验等整机（桌面版）能力一律不显示。
 */
export function appConfigGroupsFor(isolated: boolean): AppConfigGroupDef[] {
  if (!isolated) return APP_CONFIG_GROUPS;
  return APP_CONFIG_GROUPS
    .filter((group) => group.id in ISOLATED_GROUP_FIELDS || group.id === 'llm')
    .map((group) => {
      const spec = ISOLATED_GROUP_FIELDS[group.id];
      if (!spec) return group;
      return {
        ...group,
        hint: spec.hint,
        fields: spec.keys
          .map((key) => group.fields.find((field) => field.key === key))
          .filter((field): field is AppConfigFieldDef => Boolean(field))
          .map((field) => (spec.notes?.[field.key] ? { ...field, note: spec.notes[field.key] } : field)),
      };
    });
}

export function findAppConfigGroup(id: AppConfigGroup): AppConfigGroupDef | undefined {
  return APP_CONFIG_GROUPS.find((group) => group.id === id);
}

/** 缺失环境变量键名 → 客户能看懂的名字（未知键原样展示，便于报给管理员） */
export const MISSING_KEY_LABELS: Record<string, string> = {
  FEISHU_APP_ID: '飞书 App ID',
  FEISHU_APP_SECRET: '飞书 App Secret',
  FEISHU_VERIFY_TOKEN: '飞书 Verification Token',
  FEISHU_ENCRYPT_KEY: '飞书 Encrypt Key',
  FEISHU_IDENTITY: '飞书身份策略',
  FEISHU_STREAM: '飞书长连接',
  FEISHU_USER_RECEIVE: '飞书本人身份接收',
  DINGTALK_CLIENT_ID: '钉钉 Client ID',
  DINGTALK_CLIENT_SECRET: '钉钉 Client Secret',
  DINGTALK_ROBOT_CODE: '钉钉 Robot Code',
  DINGTALK_AES_TOKEN: '钉钉 AES Token',
  DINGTALK_AES_KEY: '钉钉 AES Key',
  DINGTALK_IDENTITY: '钉钉身份策略',
  DINGTALK_STREAM: '钉钉长连接',
  WECHAT_BRIDGE_URL: '微信 RPA 桥地址',
  WECHAT_MODE: '微信运行模式',
  FEISHU_CONTACT_SEARCH: '飞书通讯录搜索',
  FEISHU_WATCH_GROUPS: '飞书指定接收群',
  DINGTALK_WATCH_GROUPS: '钉钉指定接收群',
  MAIL_ADDRESS: '邮箱地址',
  MAIL_AUTH_CODE: '邮箱授权码',
  OPENAI_API_KEY: 'AI API Key',
  LLM_API_KEY: 'AI API Key',
};

export function humanizeMissingKey(key: string): string {
  return MISSING_KEY_LABELS[key] ?? key;
}

export function humanizeMissingKeys(keys?: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  return keys
    .filter((key): key is string => typeof key === 'string' && key.trim().length > 0)
    .map((key) => humanizeMissingKey(key.trim()));
}

/** 字段长度上限（保存前简单校验；后端仍会做最终校验，上限必须与后端一致） */
export function maxLengthOf(field: string): number {
  if (field === 'appId' || field === 'clientId' || field === 'corpId') return 128;
  if (field === 'agentId' || field === 'model') return 128;
  if (field === 'robotCode') return 128;
  if (field === 'watchGroups') return 2048;
  if (field === 'provider') return 64;
  if (field === 'verifyToken') return 512;
  if (field === 'baseUrl') return 512;
  return 512;
}
