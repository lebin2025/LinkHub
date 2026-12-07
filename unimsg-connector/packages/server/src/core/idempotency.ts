/**
 * 幂等键：平台可能重推同一事件，用 (platform, ownerId, externalId) 去重。
 *
 * 为什么必须带 ownerId：多账号部署下，同一个群消息会被**多个**账号的轮询读回来。
 * 只用 (platform, externalId) 的话，第一个入库的账号独占这条消息，
 * 另一个账号再读到时被判成「重复推送」直接丢掉——同一条群消息只会出现在
 * 一个账号的收件箱里，另一个账号永远看不到（实测踩到）。
 *
 * 归属为空（部署令牌 / webhook 未登录）时用空段，与旧键兼容：
 * 老数据仍然能被查到，存量消息不会因为加了一段而「凭空消失」。
 */
import { Platform } from '@unimsg/shared';

export function externalKey(platform: Platform, externalId: string, ownerId?: string): string {
  return `${platform}:${ownerId ?? ''}:${externalId}`;
}