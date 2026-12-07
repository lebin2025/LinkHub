/**
 * 接收侧多账号：每个已授权的 LinkHub 账号各起一条轮询。
 *
 * 之前只有机器主人那一条——别人的令牌即使落盘了，也没人去读，
 * 于是「第二个用户能收自己的飞书消息」根本不成立。
 *
 * 这里钉死四条：
 *  1. 扫令牌目录决定该起几条通道（没有 token.json 的目录不算）；
 *  2. 默认通道（机器主人）只在身份视图允许时启动；
 *  3. 重复 reconcile 不重复起（幂等）；
 *  4. 账号令牌被删掉 → 对应轮询被停掉。
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Platform, type PlatformIdentityView } from '@unimsg/shared';
import { config, forceMode } from '../config';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { IdentityChannelsCoordinator } from './identityChannels';
import { makeTempDir } from '../utils/tempDir';

const dirs: string[] = [];
const original = {
  tokenFile: config.feishuAuth.tokenFile,
  runtime: Object.fromEntries(
    Object.values(Platform).map((p) => [p, { ...config.runtime[p] }]),
  ) as Record<string, any>,
};

function tempDir(): string {
  const dir = makeTempDir('linkhub-channels-acct-');
  dirs.push(dir);
  return dir;
}

/** 造一个「已授权」的账号槽位 */
function makeAccount(dir: string, accountId: string): void {
  const slot = join(dir, 'feishu-users', accountId);
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, 'token.json'), '{"appId":"cli_x"}', 'utf8');
}

function makeSvc(): MessageService {
  return new MessageService(
    new InMemoryRepository(), connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
}

function viewStub(effectiveReceive: 'user' | 'bot' | 'mock'): PlatformIdentityView {
  return { effectiveReceive } as unknown as PlatformIdentityView;
}

beforeEach(() => {
  for (const p of Object.values(Platform)) forceMode(p, 'mock');
});

after(() => {
  config.feishuAuth.tokenFile = original.tokenFile;
  for (const [platform, snapshot] of Object.entries(original.runtime)) {
    Object.assign(config.runtime[platform as Platform], snapshot);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('已授权账号各起一条轮询；没有 token.json 的目录不算', async () => {
  const dir = tempDir();
  config.feishuAuth.tokenFile = join(dir, 'token.json');
  makeAccount(dir, 'acc-a');
  makeAccount(dir, 'acc-b');
  // 半成品目录：建了账号目录但没有 token.json（授权未完成），不应起通道
  mkdirSync(join(dir, 'feishu-users', 'acc-half'), { recursive: true });
  forceMode(Platform.FEISHU, 'real');

  const starts: Array<string | undefined> = [];
  const coordinator = new IdentityChannelsCoordinator(makeSvc(), {
    log: () => {},
    resolveView: ((p: Platform) => (p === Platform.FEISHU ? viewStub('bot') : viewStub('mock'))) as never,
    startFeishuPoller: (_svc, opts) => {
      starts.push(opts?.accountId);
      return { stop: () => {} };
    },
    startDingtalkStream: () => null,
    refreshDingtalkStatus: async () => {},
  });

  await coordinator.reconcile();
  assert.deepEqual(starts.sort(), ['acc-a', 'acc-b'], '只给真正有令牌的账号起通道');
  assert.equal(coordinator.snapshot().feishuUserPoller, true);

  // 幂等：再对齐一次不应重复起
  await coordinator.reconcile();
  assert.equal(starts.length, 2);
});

test('机器主人（默认通道）+ 已授权账号可以并存', async () => {
  const dir = tempDir();
  config.feishuAuth.tokenFile = join(dir, 'token.json');
  makeAccount(dir, 'acc-a');
  forceMode(Platform.FEISHU, 'real');

  const starts: Array<string | undefined> = [];
  const coordinator = new IdentityChannelsCoordinator(makeSvc(), {
    log: () => {},
    resolveView: ((p: Platform) => (p === Platform.FEISHU ? viewStub('user') : viewStub('mock'))) as never,
    startFeishuPoller: (_svc, opts) => {
      starts.push(opts?.accountId);
      return { stop: () => {} };
    },
    startDingtalkStream: () => null,
    refreshDingtalkStatus: async () => {},
  });

  await coordinator.reconcile();
  assert.deepEqual(starts.sort((a, b) => String(a).localeCompare(String(b))), ['acc-a', undefined]);
});

test('账号令牌被删 → 对应轮询被停掉，其余不受影响', async () => {
  const dir = tempDir();
  config.feishuAuth.tokenFile = join(dir, 'token.json');
  makeAccount(dir, 'acc-a');
  makeAccount(dir, 'acc-b');
  forceMode(Platform.FEISHU, 'real');

  const stopped: string[] = [];
  const coordinator = new IdentityChannelsCoordinator(makeSvc(), {
    log: () => {},
    resolveView: ((p: Platform) => (p === Platform.FEISHU ? viewStub('bot') : viewStub('mock'))) as never,
    startFeishuPoller: (_svc, opts) => ({
      stop: () => { stopped.push(opts?.accountId ?? 'default'); },
    }),
    startDingtalkStream: () => null,
    refreshDingtalkStatus: async () => {},
  });

  await coordinator.reconcile();
  assert.deepEqual(stopped, []);

  rmSync(join(dir, 'feishu-users', 'acc-b'), { recursive: true, force: true });
  await coordinator.reconcile();
  assert.deepEqual(stopped, ['acc-b'], '只有被撤销授权的那条通道该停');
});

test('Mock 模式下一律不起账号通道（不假装在收消息）', async () => {
  const dir = tempDir();
  config.feishuAuth.tokenFile = join(dir, 'token.json');
  makeAccount(dir, 'acc-a');

  const starts: Array<string | undefined> = [];
  const coordinator = new IdentityChannelsCoordinator(makeSvc(), {
    log: () => {},
    resolveView: ((p: Platform) => (p === Platform.FEISHU ? viewStub('bot') : viewStub('mock'))) as never,
    startFeishuPoller: (_svc, opts) => {
      starts.push(opts?.accountId);
      return { stop: () => {} };
    },
    startDingtalkStream: () => null,
    refreshDingtalkStatus: async () => {},
  });

  await coordinator.reconcile();
  assert.deepEqual(starts, []);
  assert.equal(coordinator.snapshot().feishuUserPoller, false);
});