/**
 * 应用配置的写权限：只有机器主人能改。
 *
 * 这里装的是整台机器的平台凭据（App ID / App Secret / 运行模式）——
 * 普通成员登录后如果能改，等于任何一个同事都能把整个部署的飞书应用换掉，
 * 或者把所有人切到 Mock 让消息静默断掉。
 *
 * 读保持放开：账号页要展示「配了什么、缺什么」，但那部分本来就脱敏。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from '../services/llm';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { MessageService } from '../services/message';
import { UserStore } from '../services/users';
import { resetAuthRateLimit, setUserStore } from './auth';
import { makeTempDir } from '../utils/tempDir';

const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  setUserStore(new UserStore({ persist: false }));
  resetAuthRateLimit();
  // 配置落盘写到临时目录，别碰仓库里的真实配置
  process.env.DATA_DIR = makeTempDir('linkhub-appconfig-owner-');
});

async function withApp(fn: (base: string) => Promise<void>): Promise<void> {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  const server = http.createServer(createApp(svc, { corsOrigins: null }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(base);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  }
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function register(base: string, username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/register`, json({ username, password: 'secret123' }));
  assert.equal(res.status, 201);
  const body: any = await res.json();
  return body.data.token as string;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

test('成员账号：能读配置（账号页要展示），但改不了平台凭据', async () => {
  await withApp(async (base) => {
    await register(base, 'owner');       // 第一个注册的是机器主人
    const member = await register(base, 'colleague');

    const read = await fetch(`${base}/api/app-config`, { headers: auth(member) });
    assert.equal(read.status, 200, '读取应放行：账号页需要显示已配置/缺失情况');
    const readBody: any = await read.json();
    // 读到的必须是脱敏视图：不允许出现任何密钥明文
    assert.ok(!JSON.stringify(readBody).includes('secret123'));

    const write = await fetch(`${base}/api/app-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...auth(member) },
      body: JSON.stringify({ platforms: { feishu: { appId: 'cli_hijack' } } }),
    });
    assert.equal(write.status, 403, '成员不能修改机器级平台凭据');
    const denied: any = await write.json();
    assert.match(denied.error, /主人账号/);
  });
});

test('主人账号：同样的写入不应被守卫拦成 403', async () => {
  await withApp(async (base) => {
    const owner = await register(base, 'owner');
    const write = await fetch(`${base}/api/app-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...auth(owner) },
      body: JSON.stringify({ platforms: { feishu: { appId: 'cli_owner' } } }),
    });
    assert.notEqual(write.status, 403, '主人账号应能写（可能是 200 或参数类 400）');
  });
});