# app

`config.ts` 从 backend/.env 和环境变量读取 API_KEY、BASE_URL、DEFAULT_MODEL，只检查必填项；不在此实现工具或决策逻辑。

`ui.ts` 为本地工作台唯一入口：加载 ui.config.toml、创建 Workspace 与 HTTP 服务、按需打开浏览器并处理退出。会话生命周期与路由位于 `workspace/`，前端位于根目录 `frontend/`。交互只通过 web 工作台进行，不再提供 CLI 前端。
