/**
 * 真实接口验收测试的起服务/收服务工具（无任何 mock / 桩 / 假响应）。
 *
 * 原则：
 *  - 数据源 = 本机真实运行数据（unimsg-connector/data/）的临时副本，不写回真实目录；
 *  - 服务 = 真实的 packages/server 入口（tsx src/index.ts），走真实 Express 路由、
 *    真实账号库、真实快照仓储；
 *  - 只通过真实 HTTP 调用验证，不 import 业务模块、不替换依赖。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';

/** 取一个操作系统分配的空闲端口，避免和开发者已起的 3001/5173 冲突 */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** 在 unimsg-connector/ 下建临时数据目录（命中 .gitignore 的 .tmp-* 规则） */
export function makeTempDataDir(connectorRoot) {
  return mkdtempSync(join(connectorRoot, '.tmp-acceptance-'));
}

export function removeTempDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch {
    /* 清理失败不掩盖测试结论；目录在 .gitignore 内，可手工删除 */
  }
}

/**
 * 启动一个真实服务端实例。
 * @param {{connectorRoot: string, dataDir: string, apiToken: string, label?: string}} opts
 */
export async function startRealServer({ connectorRoot, dataDir, apiToken, label = 'linkhub' }) {
  const port = await getFreePort();
  const serverDir = join(connectorRoot, 'packages', 'server');

  const env = { ...process.env };
  // 关键：node --test 会给子进程注入 NODE_TEST_CONTEXT；若透传给被测服务，
  // config.ts 会进入 underTest（强制 Mock / 纯内存），测的就不是真实实例了。
  delete env.NODE_TEST_CONTEXT;

  // 环境配置：只做「隔离与关闭外呼」的生产开关，不改变任何业务行为、不 mock 接口。
  Object.assign(env, {
    SERVER_PORT: String(port),
    SERVER_HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DATA_FILE: join(dataDir, 'linkhub-state.json'),
    USERS_FILE: join(dataDir, 'users.json'),
    // 关闭入站轮询/长连接，避免测试期间去真实邮箱/钉钉取数或拉起 dws 子进程
    MAIL_ENABLED: 'false',
    FEISHU_STREAM: 'false',
    DINGTALK_STREAM: 'false',
    FEISHU_USER_RECEIVE: 'off',
    DINGTALK_USER_RECEIVE: 'off',
    API_TOKEN: apiToken,
  });

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const logLines = [];
  const capture = (buf) => {
    for (const line of String(buf).split(/\r?\n/)) {
      if (!line.trim()) continue;
      logLines.push(line);
      if (logLines.length > 120) logLines.shift();
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);

  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  for (;;) {
    if (exited) {
      throw new Error(`[${label}] 服务进程提前退出 ${JSON.stringify(exited)}\n--- 服务日志 ---\n${logLines.join('\n')}`);
    }
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) break;
    } catch {
      /* 还没监听，继续等 */
    }
    if (Date.now() - started > 60_000) {
      try { child.kill(); } catch { /* ignore */ }
      throw new Error(`[${label}] 等待 /api/health 超时（60s）\n--- 服务日志 ---\n${logLines.join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    label,
    port,
    base,
    apiToken,
    logLines,
    raw: () => logLines.join('\n'),
    async stop() {
      if (!child || child.exitCode !== null) return;
      const pid = child.pid;
      if (process.platform === 'win32') {
        // Windows 下用 taskkill 连同子进程树一起收掉（tsx 会派生真实 node 进程）
        await new Promise((resolve) => {
          const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          killer.on('exit', resolve);
          killer.on('error', resolve);
        });
      } else {
        child.kill('SIGTERM');
      }
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

/**
 * 真实 HTTP 请求封装。
 * @returns {Promise<{status:number, headers:Headers, text:string, json:any, contentType:string}>}
 */
export async function http(base, method, path, { token, body, rawBody, headers } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (!h['Content-Type']) h['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${base}${path}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { /* 非 JSON 响应保留原始文本 */ }
  return { status: res.status, headers: res.headers, text, json, contentType: res.headers.get('content-type') ?? '' };
}

/** 生成一次运行内唯一的合法用户名（2-32 位，仅字母数字下划线） */
export function uniqueUsername(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}
