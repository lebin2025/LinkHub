/**
 * 环境变量拼写检查（doctor 用）。
 *
 * 新用户最常见的"静默失败"之一：把 `FEISHU_APP_ID` 写成 `FEISHU_APPID`、
 * 把 `MAIL_QQ_ADDRESS` 写成 `MAIL_QQ_ADRESS` —— dotenv 照收不误，程序读不到，
 * 平台就静默回退 Mock，用户完全不知道错在哪。这里在 doctor 里主动提示。
 *
 * 纯函数、不读 process.env（由调用方传入），可单测。
 */

/** 文档中定义的全部精确变量名（与 .env.example / config 保持一致） */
export const KNOWN_ENV_KEYS: readonly string[] = [
  // 服务 / 存储 / 鉴权 / 上传
  'SERVER_PORT',
  'SERVER_HOST',
  'CORS_ORIGINS',
  'API_TOKEN',
  'DATABASE_URL',
  'REDIS_URL',
  'MOCK',
  'MAX_UPLOAD_MB',
  'DATA_DIR',
  'DATA_FILE',
  'WEB_DIST',
  'HOST_PORT',
  'VITE_API_BASE',
  'VITE_API_TOKEN',
  'LINKHUB_DEPLOY_TOKEN',
  // 账号体系（登录 / 注册准入）
  'AUTH_REQUIRE_LOGIN',
  'AUTH_REGISTRATION',
  'AUTH_SIGNUP_CODE',
  // 运行模式
  'FEISHU_MODE',
  'DINGTALK_MODE',
  'WECHAT_MODE',
  'MAIL_MODE',
  // 边界 / 智能
  'OCR_CONFIDENCE_THRESHOLD',
  'SEND_MAX_RETRY',
  'RETRY_BASE_MS',
  'LLM_TIMEOUT_MS',
  'PLATFORM_TIMEOUT_MS',
  'LLM_PROVIDER',
  'LLM_API_KEY',
  'LLM_MODEL',
  'LLM_ENDPOINT',
  // GUI「AI 模型 Base URL」与旧版 .env 的兼容别名：runtime 会回退读取，不算拼错
  'LLM_BASE_URL',
  'LLM_MIN_CONFIDENCE',
  'OCR_PROVIDER',
  'OCR_API_KEY',
  'OCR_SECRET_ID',
  // 飞书
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'FEISHU_VERIFY_TOKEN',
  'FEISHU_ENCRYPT_KEY',
  'FEISHU_BASE_URL',
  'FEISHU_ACCOUNTS_BASE_URL',
  'FEISHU_STREAM',
  'FEISHU_SEND_AS',
  'FEISHU_REDIRECT_URI',
  'FEISHU_USER_TOKEN_FILE',
  // 飞书本人身份（接收 + 发送）
  'FEISHU_IDENTITY',
  'FEISHU_USER_RECEIVE',
  'FEISHU_USER_RECEIVE_SECONDS',
  'FEISHU_USER_CHAT_LIMIT',
  'FEISHU_USER_BACKFILL_HOURS',
  'FEISHU_USER_STATE_FILE',
  'FEISHU_USER_GROUP_SCOPE',
  // 钉钉（含旧版兼容名）
  'DINGTALK_CLIENT_ID',
  'DINGTALK_CLIENT_SECRET',
  'DINGTALK_ROBOT_CODE',
  'DINGTALK_AES_TOKEN',
  'DINGTALK_AES_KEY',
  'DINGTALK_STREAM',
  'DINGTALK_BASE_URL',
  'DINGTALK_APP_KEY',
  'DINGTALK_APP_SECRET',
  // 钉钉本人身份（dws CLI）
  'DINGTALK_IDENTITY',
  'DINGTALK_USER_RECEIVE',
  'DINGTALK_USER_EVENT_KINDS',
  'DWS_BIN',
  'DWS_PROFILE',
  // dws 登录态目录（fix-dingtalk.bat / 运行期自动发现都会用到，属于合法变量）
  'DWS_CONFIG_DIR',
  // 内置/自定义工具目录（pnpm run fetch:dws 可指定下载目标）
  'LINKHUB_TOOLS_DIR',
  'DWS_AUTH_TIMEOUT_MS',
  'DWS_SEND_TIMEOUT_MS',
  // 微信（RPA）
  'WECHAT_BRIDGE_URL',
  // 邮箱
  'MAIL_POLL_SECONDS',
  'MAIL_ENABLED',
  'MAIL_ACCOUNTS',
  'MAIL_STATE_FILE',
];

/** 邮箱账号的动态变量：MAIL_<KEY>_<字段>，KEY 可由用户自取 */
const MAIL_DYNAMIC_RE = /^MAIL_[A-Z0-9]+_(ADDRESS|AUTH_CODE|PROVIDER|LABEL|IMAP_HOST|IMAP_PORT|IMAP_SECURE|SMTP_HOST|SMTP_PORT|SMTP_SECURE|FOLDERS)$/;
const MAIL_SUFFIXES = ['ADDRESS', 'AUTH_CODE', 'PROVIDER', 'LABEL', 'IMAP_HOST', 'IMAP_PORT', 'IMAP_SECURE', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'FOLDERS'] as const;

/** 只有这些前缀的变量才参与拼写检查，避免把系统变量（PATH 等）算进来 */
const CHECK_PREFIXES = [
  'FEISHU_',
  'DINGTALK_',
  'WECHAT_',
  'MAIL_',
  'LLM_',
  'OCR_',
  'SERVER_',
  'DATA_',
  'WEB_',
  'HOST_',
  'VITE_',
  'LINKHUB_',
  // 钉钉本人身份 CLI（DWS_BIN / DWS_PROFILE / DWS_*_TIMEOUT_MS）
  'DWS_',
];

export interface SuspiciousEnvVar {
  name: string;
  /** 最接近的合法变量名（如果足够接近） */
  suggestion?: string;
  /** 可能的解释 */
  reason: string;
}

export function isKnownEnvKey(name: string): boolean {
  return KNOWN_ENV_KEYS.includes(name) || MAIL_DYNAMIC_RE.test(name);
}

/** 经典 Levenshtein 距离（变量名都很短，O(n*m) 足够） */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** 在已知变量名里找最接近的一个（距离 ≤ 3 且长度差 ≤ 3 才给建议，避免瞎猜） */
export function suggestEnvKey(name: string): string | undefined {
  let best: { key: string; dist: number } | undefined;
  for (const key of KNOWN_ENV_KEYS) {
    const dist = levenshtein(name, key);
    if (dist <= 3 && Math.abs(name.length - key.length) <= 3 && (!best || dist < best.dist)) {
      best = { key, dist };
    }
  }
  // 邮箱动态变量：把前缀保留，只纠正后缀（如 MAIL_QQ_ADRESS → MAIL_QQ_ADDRESS）
  const mailDynamic = name.match(/^(MAIL_[A-Z0-9]+_)([A-Z0-9]+)$/);
  if (mailDynamic) {
    for (const suffix of MAIL_SUFFIXES) {
      const dist = levenshtein(mailDynamic[2]!, suffix);
      if (dist <= 2 && (!best || dist < best.dist)) best = { key: `${mailDynamic[1]}${suffix}`, dist };
    }
  }
  return best?.key;
}

/**
 * 扫描环境变量里"看起来像本项目的、但文档里没有"的变量名。
 * 只报告非空值（空变量不影响运行，避免刷屏）。
 */
export function findSuspiciousEnvVars(env: NodeJS.ProcessEnv): SuspiciousEnvVar[] {
  const found: SuspiciousEnvVar[] = [];
  for (const [rawName, rawValue] of Object.entries(env)) {
    const name = rawName.trim();
    if (!name || isKnownEnvKey(name)) continue;
    if (!CHECK_PREFIXES.some((p) => name.startsWith(p))) continue;
    if (!String(rawValue ?? '').trim()) continue; // 空值多半只是模板残留，不提示

    const suggestion = suggestEnvKey(name);
    found.push({
      name,
      ...(suggestion ? { suggestion } : {}),
      reason: suggestion
        ? '未在文档中定义，疑似拼写错误——它不会被读取；是否回退 Mock 取决于同平台其他变量是否齐全'
        : '未在文档中定义，可能拼错或已废弃；它不会被读取（是否回退 Mock 取决于同平台其他变量），确认后删除或改用文档中的变量名',
    });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}
