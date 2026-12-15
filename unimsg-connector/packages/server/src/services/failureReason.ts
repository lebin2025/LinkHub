/**
 * 发送失败原因的人话化（P1-4）。
 *
 * 平台返回的原始报错常是英文 URL/JSON + log_id（如 `HTTP 400 {"code":230001,...}`），
 * 直接放到消息气泡/回复历史里对用户不可读。这里按「平台 + 错误特征」映射成中文摘要，
 * **保留错误码便于排查**；完整原始报错仍写入闭环日志（trace）与死信队列（DLQ）。
 */
export function describeSendFailure(platform: string, raw: string): string {
  const text = (raw ?? '').trim();
  if (!text) return '发送失败（平台未返回原因）';

  /** 从平台原始报错里提取错误码，仅用于中文摘要（原始 return 仍在 trace / DLQ 原文里保留） */
  const codeMatch = /"code"\s*:\s*(\d+)/.exec(text) ?? /\bcode[:\s=]+(\d+)/i.exec(text);
  const errCode = codeMatch?.[1];
  const looksLikeRawPlatformError = /^https?:\/\//.test(text)
    || /HTTP\s+\d{3}/i.test(text)
    || /^\s*\{[\s\S]*"code"/.test(text)
    || /\b(log_id|request_id|trace_id)\b/i.test(text);

  if (platform === 'feishu') {
    if (/230027/.test(text)) {
      return '飞书拒绝发送：当前身份缺少向该会话发消息的权限（错误码 230027）。请确认应用/账号权限，或从通讯录重新选择会话后再试。';
    }
    if (/230001|invalid receive_id/i.test(text)) {
      return '飞书拒绝发送：目标会话不存在，或当前身份无权向该会话发消息（错误码 230001）。请确认会话 ID 正确，或从通讯录重新选择会话。';
    }
    if (/230002/.test(text)) {
      return '飞书拒绝发送：机器人不在该会话中（错误码 230002）。请确认机器人已入群，或改用本人身份发送。';
    }
    if (/99991663|99991664|99991668|99991661|99991677|invalid access token|tenant_access_token/i.test(text)) {
      return '飞书授权已失效或权限不足（原始错误码见回放日志）。请到「平台账号」页重新授权后再试。';
    }
    if (/rate limit|frequency limit|99991400|\b429\b/i.test(text)) {
      return '飞书触发限流，请稍等几秒后重试（原始详情见回放日志）。';
    }
    if (looksLikeRawPlatformError) {
      return `飞书拒绝发送${errCode ? `（错误码 ${errCode}）` : ''}：请查看回放日志中的完整平台返回，确认权限、会话 ID 与凭据后重试。`;
    }
  }

  if (platform === 'dingtalk') {
    if (/未登录|load access token|not logged in/i.test(text)) return text.slice(0, 300);
    if (looksLikeRawPlatformError) {
      return `钉钉拒绝发送${errCode ? `（错误码 ${errCode}）` : ''}：请查看回放日志中的完整平台返回，确认本人登录态与目标会话后重试。`;
    }
    if (/MCP token exchange failed/i.test(text)) {
      return '钉钉本人身份授权失效（MCP token exchange failed）。请重新执行 `dws auth login`，或到「平台账号」页重新连接本人账号。';
    }
  }

  if (platform === 'mail') {
    if (/缺少收件人/.test(text)) return text.slice(0, 300);
    if (/535|AUTHENTICATIONFAILED|认证失败|invalid login/i.test(text)) {
      return '邮箱认证失败：授权码无效或已过期。请到「连接账号」页更新授权码后重试。';
    }
    if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|连不上|timeout/i.test(text)) {
      return '连不上邮箱服务器（网络超时或被拒绝）。请检查网络与 IMAP/SMTP 配置后重试。';
    }
  }

  // 其它平台/未知来源的原始平台报错同样不直接透出 URL/JSON
  if (looksLikeRawPlatformError) {
    return `发送失败${errCode ? `（错误码 ${errCode}）` : ''}：平台返回了原始错误，完整详情已记录到回放日志。`;
  }

  // 已经是中文可读原因（如「缺少目标会话」「你还没有添加自己的邮箱账号」）原样保留
  return text;
}
