import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from '../utils/tempDir';
import { listFeishuTokenAccounts } from './feishuUserAuth';

test('listFeishuTokenAccounts：只列出 refresh/access 尚未过期的账号令牌，过期账号不再起轮询空转', () => {
  const dir = makeTempDir('linkhub-feishu-tokens-');
  const base = join(dir, 'feishu-user-token.json');
  const users = join(dir, 'feishu-users');
  mkdirSync(join(users, 'acc-valid'), { recursive: true });
  mkdirSync(join(users, 'acc-expired'), { recursive: true });
  mkdirSync(join(users, 'acc-no-token'), { recursive: true });
  const now = Date.now();
  writeFileSync(join(users, 'acc-valid', 'token.json'), JSON.stringify({ accessExpiresAt: now - 1000, refreshExpiresAt: now + 86_400_000 }));
  writeFileSync(join(users, 'acc-expired', 'token.json'), JSON.stringify({ accessExpiresAt: now - 2000, refreshExpiresAt: now - 1000 }));
  // acc-no-token 没有 token.json，应被忽略

  const accounts = listFeishuTokenAccounts(base);
  assert.deepEqual(accounts, ['acc-valid']);
});
