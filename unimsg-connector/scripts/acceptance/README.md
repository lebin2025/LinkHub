# 真实接口验收测试（scripts/acceptance）

> 约束：**不使用 mock、桩函数、伪造数据或模拟接口响应**。全部用例只做两件事：向**真实启动的服务端进程**发真实 HTTP 请求、读取**本机真实运行数据**的临时副本与真实响应做断言。

## 1. 数据前置条件

| 前置项 | 要求 | 不满足时 |
|---|---|---|
| `unimsg-connector/data/users.json` | 真实运行生成，至少 1 个账号 | `before` 钩子直接失败并给出修复指引 |
| `unimsg-connector/data/linkhub-state.json` | 真实运行生成，至少 1 条带 `ownerId` 的消息（用于跨账号读取/隔离验证） | 同上 |
| `unimsg-connector/data/mail-accounts.json` | 真实运行生成，至少 1 个本地邮箱账号（用于邮箱越权边界）；无此文件时 F1 邮箱用例失败并说明 | 同上 |
| `unimsg-connector/.env` | 存在即可（脚本**不读内容、不改写**） | 同上 |
| Node.js ≥ 20 且已 `pnpm install` | 提供 `tsx` 与内置 `fetch` / `node:test`（本机实测 v22.23） | 启动服务失败会打印服务日志 |

> 测试不会写入真实 `data/` 与 `.env`：数据先复制到 `unimsg-connector/.tmp-acceptance-*`（已 gitignore），服务只读写临时目录；`after` 钩子用 **sha256 校验三个真实数据文件在测试前后完全一致**，不一致直接报错。

## 2. 环境配置（由测试脚本通过子进程 env 覆盖，不改 `.env`）

| 变量 | 值 | 作用 |
|---|---|---|
| `SERVER_HOST` / `SERVER_PORT` | `127.0.0.1` / 系统分配的空闲端口 | 只监听本机；不占用 3001/5173 |
| `DATA_DIR` / `DATA_FILE` / `USERS_FILE` | 指向 `.tmp-acceptance-*` | 隔离真实数据；第二实例指向**完全空目录**验证零账号首启 |
| `API_TOKEN` | 每次运行随机生成 | 验证「有账号时部署令牌不可用」「无账号时部署令牌可读」的真实边界 |
| `MAIL_ENABLED` | `false` | 关闭真实邮箱轮询（不访问真实邮箱） |
| `FEISHU_STREAM` / `DINGTALK_STREAM` | `false` | 关闭长连接，避免测试期连接真实平台/拉起 `dws` |
| `FEISHU_USER_RECEIVE` / `DINGTALK_USER_RECEIVE` | `off` | 不启动本人身份轮询/事件流 |
| `NODE_TEST_CONTEXT` | **从子进程环境删除** | 防止 `config.ts` 进入 `underTest`（强制 Mock / 纯内存），确保被测的是真实启动模式 |

> 这些开关只负责"不主动访问外部平台 / 不污染本机数据"，**不改变**路由、鉴权、仓储、校验与任何被测逻辑，也不替换任何接口返回。

## 3. 运行与预期结果

```bash
cd unimsg-connector
pnpm run test:acceptance     # = node --test scripts/acceptance/real-api.test.mjs
```

预期（P0 修复后基线，实测约 9 秒）：

```
# tests 27
# pass 27
# fail 0
# todo 0
```

- 退出码 **0**；`fail 0`、`todo 0`。
- 27 条全部 **PASS**：19 条「正常流程 / 异常场景 / 边界条件」+ 5 条原 F1/F3/F5 缺陷回归用例 + 3 条 P1 短板回归（DLQ 隔离、自检权限、成员无自有邮箱发送边界）。

## 4. 用例清单（27 条）

### 正常流程（4）
| # | 用例 | 关键断言（真实响应） |
|---|---|---|
| 01 | 健康检查 | `GET /api/health` → 200，`ok:true`，四平台 `modes` ∈ `real|mock`，响应文本不含 `API_TOKEN` |
| 02 | 注册 → 会话 → me | `POST /api/auth/register` → 201，返回 `token`（≥32 位）与一次性 `recoveryCode`；`GET /api/auth/me` → 200 且用户名一致 |
| 03 | 收件箱与存量隔离 | 新账号 `GET /api/messages?limit=200` → `[]`（真实快照中的 100+ 条既有消息一条都不可见） |
| 04 | 成员账号视图 | `GET /api/accounts` → 4 项；钉钉/邮箱/微信 `ownerScope=machine` 且 `usableByViewer=false`；飞书 `ownerScope=account` 且 `usableByViewer=true` |

### 关键异常场景（6）
| # | 用例 | 关键断言 |
|---|---|---|
| 05 | 鉴权失败矩阵 | 无令牌 / 伪造会话令牌 / 错误格式头 → 401 `unauthorized`；**有账号时**部署 `API_TOKEN` 当 Bearer 也 → 401 |
| 06 | 跨账号读真实消息 | 用真实快照中属于既有账号的 `traceId`：`GET /api/messages/:id` → 404；`GET /api/messages/trace/:id` → 200 且 `data:[]`、`log:[]` |
| 07 | 登录失败不暴露账号存在性 | 已存在账号错口令 vs 不存在账号登录 → 同为 401 且错误文案一致 |
| 08 | ownerOnly 写守卫 | 成员 `PUT /api/app-config` → 403（提示仅主人可改）；`GET` 前后配置数据完全一致 |
| 09 | 示例注入边界 | 未登录 `POST /api/messages/demo` → 401；登录后非法平台 → 400 且收件箱仍为 0 条 |
| 10 | 路由/请求体异常 | 未知 `/api/*` → JSON 404；畸形 JSON 体 → JSON 400（均非 HTML 错误页） |

### 边界条件（9 + 首启 1）
| # | 用例 | 关键断言 |
|---|---|---|
| 11 | 注册参数边界 | 用户名 1 位 / 33 位 / 含空格、密码 5 位 / 129 位、显示名 33 字 → 逐个 400；被拒用户名无法登录（未建号） |
| 12 | 用户名唯一性 | 大小写不同但同名 → 409；随后正常注册第二账号 → 201 |
| 13 | `limit` 边界 | `limit=0/-5/999999/abc/1.5` → 均 200 且返回数组（服务端自行钳制，不 500） |
| 14 | 第二账号隔离与未知筛选 | 跨账号读详情仍 404；未知 `platform/status/q` 筛选 → 200 `[]` |
| 15 | 修改密码 | 旧口令错 401；新旧相同 400；成功后 `revoked≥1`、旧令牌 `/auth/me` 401、旧口令登录 401、新口令登录 200 |
| 16 | 恢复码重置 | 错恢复码 401；成功后 `revoked≥1`、换发新恢复码、旧令牌失效、旧口令 401、新口令 200；**旧恢复码二次使用 401** |
| 17 | 登出 | `/auth/logout` → 200，同一令牌再访问受保护接口 → 401 |
| 18 | 登录限流 | 同一用户名连续 10 次错口令 → 401；第 11 次 → 429 + 正数 `Retry-After` + 中文"频繁"提示 |
| 19 | 零账号首启 | 空数据目录实例：`/auth/status` → `hasUsers:false`、`requireLogin:false`、`registration.open:true`；部署令牌 `GET /api/messages` → 200 `[]` |

### 原已知缺陷回归（5，F1/F3/F5 已修复，全部 PASS）
| # | 用例 | 断言（修复后实测） |
|---|---|---|
| 20 | **F3** 零账号首启匿名注入 | 空数据目录首启，部署令牌 `POST /api/messages/demo` → 201，消息无主、首个注册账号自动认领 |
| 21 | **F1** 成员读邮箱账号 | 成员 `GET /api/mail/accounts` → `accounts: []`（不再返回机器主人邮箱） |
| 22 | **F1** 成员删邮箱校验 | 成员 `DELETE /api/mail/accounts/__不存在__` → 403（权限拦截先于业务逻辑） |
| 23 | **F1** 看板按账号隔离 | 成员 `GET /api/stats/overview` 的 `totals.messages` 等于其可见消息数（不再看到全机统计） |
| 24 | **F5** 轮询写放大 | 真实快照中单条消息 `redelivered` ≤ 50 条（启动时已压缩历史重复日志并回写） |

> 另：`GET /api/doctor`（会真实探测邮箱/平台）已加严格主人守卫（普通成员 403）；本套件仍不调用它，避免测试自身发起真实探测。

## 5. 目录

```
scripts/acceptance/
├── harness.mjs                 # 起停真实服务进程、空闲端口、真实 HTTP 封装
├── real-api.test.mjs           # 24 条用例（node:test，单文件顺序执行）
└── README.md                   # 本文件：前置条件 / 环境配置 / 预期结果 / 用例清单
```
