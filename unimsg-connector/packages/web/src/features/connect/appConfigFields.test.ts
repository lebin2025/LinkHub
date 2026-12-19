import { describe, expect, it } from 'vitest';
import {
  APP_CONFIG_GROUPS,
  appConfigGroupsFor,
  findAppConfigGroup,
  maxLengthOf,
} from './appConfigFields';
import { APP_CONFIG_LLM_FIELD_KEYS, APP_CONFIG_PLATFORM_FIELD_KEYS } from '../../services/api';

describe('appConfigFields 契约对齐（二轮审计 P3 #6）', () => {
  it('隔离档（个人账号收发）保留本人授权凭据与群筛选，不出现机器人凭据/微信桥/长连接等整机项', () => {
    expect(appConfigGroupsFor(false)).toBe(APP_CONFIG_GROUPS);
    const isolatedGroups = appConfigGroupsFor(true);
    expect(isolatedGroups.map((group) => group.id)).toEqual(['feishu', 'dingtalk', 'llm']);
    const feishu = isolatedGroups.find((group) => group.id === 'feishu');
    expect(feishu?.fields.map((field) => field.key)).toEqual(['appId', 'appSecret', 'watchGroups']);
    expect(feishu?.hint).toContain('接收普通发言的群');
    const dingtalk = isolatedGroups.find((group) => group.id === 'dingtalk');
    expect(dingtalk?.fields.map((field) => field.key)).toEqual(['watchGroups']);
    expect(dingtalk?.fields[0]?.note).toContain('从本人会话选群');
  });

  it('长度上限与后端一致：robotCode 128、provider 64、verifyToken 512', () => {
    expect(maxLengthOf('robotCode')).toBe(128);
    expect(maxLengthOf('provider')).toBe(64);
    expect(maxLengthOf('verifyToken')).toBe(512);
    // 其他常见键保持原上限
    expect(maxLengthOf('appId')).toBe(128);
    expect(maxLengthOf('baseUrl')).toBe(512);
  });

  it('LLM API Key 的 envKey 是 LLM_API_KEY（不是 OPENAI_API_KEY）', () => {
    const llm = findAppConfigGroup('llm');
    expect(llm?.fields.find((f) => f.key === 'apiKey')?.envKey).toBe('LLM_API_KEY');
  });

  it('stream 字段为可选布尔开关，且与后端字段键一致', () => {
    const feishuStream = findAppConfigGroup('feishu')?.fields.find((f) => f.key === 'stream');
    const dingtalkStream = findAppConfigGroup('dingtalk')?.fields.find((f) => f.key === 'stream');
    expect(feishuStream).toMatchObject({ type: 'switch', optional: true, envKey: 'FEISHU_STREAM' });
    expect(dingtalkStream).toMatchObject({ type: 'switch', optional: true, envKey: 'DINGTALK_STREAM' });
    expect(APP_CONFIG_PLATFORM_FIELD_KEYS.feishu).toContain('stream');
    expect(APP_CONFIG_PLATFORM_FIELD_KEYS.dingtalk).toContain('stream');
    expect(APP_CONFIG_LLM_FIELD_KEYS).toEqual(['provider', 'apiKey', 'baseUrl', 'model']);
  });

  it('四组字段键与后端 PUT 契约一致（不丢可选键）', () => {
    const keys = Object.fromEntries(APP_CONFIG_GROUPS.map((group) => [group.id, group.fields.map((f) => f.key)]));
    expect(keys.feishu).toEqual(APP_CONFIG_PLATFORM_FIELD_KEYS.feishu);
    expect(keys.dingtalk).toEqual(APP_CONFIG_PLATFORM_FIELD_KEYS.dingtalk);
    expect(keys.wechat).toEqual(APP_CONFIG_PLATFORM_FIELD_KEYS.wechat);
    expect(keys.llm).toEqual(APP_CONFIG_LLM_FIELD_KEYS);
  });
});
