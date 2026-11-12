# app

`config.ts` 从 backend/.env 和环境变量读取 API_KEY、BASE_URL、DEFAULT_MODEL，只检查必填项；`main.ts` 将配置、工具、会话与任务运行器组装起来，处理 Ctrl+C 和资源释放。不在此实现工具或决策逻辑。

`ui.ts` 为本地工作台组合入口：加载 ui.config.json、创建 Workspace 与 HTTP 服务、按需打开浏览器并处理退出。会话生命周期与路由位于 `workspace/`，前端位于根目录 `frontend/`。
