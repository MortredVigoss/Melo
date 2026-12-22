# 本地接口访问令牌 · 2026-12-22

## 为什么

桌面服务只监听 127.0.0.1，并已校验 Host（防 DNS 重绑定）和 Origin（防网页跨站写）。但本机任何程序都能直接调 `/api`，包括批准工具执行的 `/api/tools/permission-response`。现在每个 `/api` 请求都要带访问令牌。

## 令牌怎么生成、存在哪

- 文件：`<MELO_HOME>/desktop/local-api-token`，权限 0600，目录 0700。
- 服务启动、开始监听之前由 `src/web/localApiAuth.js:ensureLocalApiToken` 生成：32 字节随机数，base64url，43 个字符。
- 重启后沿用同一个令牌，已打开的窗口和桌宠不用重连。
- 轮换：停掉 Melo，删除这个文件，再启动。
- 令牌不写日志、不进响应体、不进 `runtime.json`。启动日志只打印文件路径。

## 客户端怎么带

| 调用方 | 方式 |
| --- | --- |
| 程序（CLI 诊断、桌宠、同步中继） | 请求头 `x-melo-token: <令牌>` |
| 浏览器界面（WKWebView 或普通浏览器） | HttpOnly、SameSite=Strict 的 cookie `melo_token_<端口>`。先打开一次 `/?melo_token=<令牌>`，服务端设置 cookie 并 303 跳回去掉令牌的地址 |

- Mac 应用（`desktop-app/main.swift`）：`/api/health` 正常后读令牌文件，`/api/launch/reset` 带请求头，界面用带令牌的地址打开一次。
- 桌宠：Mac 应用通过环境变量 `MELO_LOCAL_API_TOKEN` 传给 `desktop-pet/main.cjs`，后者读一次就从自身环境删除，`melo-client.cjs` 每个请求带请求头。
- CLI `melo doctor`：`src/runtime/identity.js:readDesktopDiagnostics` 读令牌文件（或 `MELO_LOCAL_API_TOKEN`）。
- 手机同步中继 `mobile-sync/desktop-relay.js`：只对本机服务带令牌，不发给远端同步地址。
- iPhone、Android 不直接调用桌面服务的 `/api`，不受影响。
- 普通浏览器开发时：打开 `http://127.0.0.1:<端口>/?melo_token=<令牌文件内容>`。

## 不需要令牌的请求

- `GET /api/health`：启动器先用它确认服务就绪和 home，再读令牌。
- `GET /api/files/signed…`：已有 HMAC 签名和过期时间。
- 非 `/api` 的静态页面和共享模块。

## 测试模式

`MELO_TEST_MODE=1` 的服务默认不校验令牌，现有路由测试不用改；设置 `MELO_LOCAL_API_AUTH=required` 就会校验。正式运行（未设 `MELO_TEST_MODE=1`）始终校验，`MELO_LOCAL_API_AUTH` 无法关闭它。

## 对现有环境的影响

- 自己写的脚本或工具如果直接调本机 `/api`，需要加 `x-melo-token` 请求头，否则返回 401 `UNAUTHORIZED`。
- 普通浏览器里打开的旧页面需要用带令牌的地址重新打开一次。
- 令牌只防其他程序，不防以同一用户身份能读 `MELO_HOME` 的程序。

## 验证

- `src/web/localApiAuth.test.js`：生成、复用、并发、权限、cookie 与请求头、公开路径、地址跳转。
- `src/runtime/localApiToken.http.test.js`：真实服务，校验 401、批准接口、请求头、cookie、Origin 仍生效、CLI 诊断能读到令牌。
- `desktop-pet/tests/melo-client.test.js`：桌宠每个请求都带令牌。
- 未验证：Swift 改动没有在 Mac 上编译和运行（本次环境是 Linux）。
