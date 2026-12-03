# Orbit 工作台前端

React + TypeScript + Vite 实现的本地 Agent 工作台。生产资源由 backend 在 `http://127.0.0.1:4331` 静态托管，不启动独立前端开发服务器。

## 页面

- 应用导航可切换对话与资料空间，并选择浅色、深色或跟随系统。桌面使用左侧竖栏，窄屏使用顶部导航。
- 资料空间支持搜索、按类型筛选、网格与列表、上传、预览、下载和删除。引用文件会返回当前会话，并将文件加入待发送附件。
- 对话左栏：持久化会话历史、新建与切换会话，显示真实任务状态；空会话复用，支持重命名和确认后删除。
- 中栏：消息、执行过程、精简工具状态、任务列表、提问回答、模型选择与历史消息重生成。
- 右栏：单实例只读实时投屏，以及当前会话的历史观察截图、元数据和点击位置。
- 桌面三栏可拖拽调宽、左右折叠，切换资料空间时保留会话栏折叠偏好；中小屏使用历史抽屉，窄屏在对话/手机视图间切换。

切换会话不会取消后台任务。所有会话共享一个全局串行执行槽：A 运行时可以查看 B、起草消息，但不能并行提交。实时视频属于设备，不随会话切换重建；历史观察属于所选会话，不能当作实时状态。

## 技术结构

- `src/app/`：API 类型、全局 SSE、按 conversation 分桶的快照与状态合并。
- `src/layout/WorkspaceLayout.tsx`：`react-resizable-panels` 三栏和响应式布局。
- `src/chat/`：纯事件投影、React 消息与工具卡、Composer、Markdown、滚动跟随。
- `src/device/`：WebCodecs 视频控制器、scrcpy 协议、实时面板和历史观察。
- `src/diagnostics/` 与 `src/context.tsx`：原始模型请求查看器。
- `src/components/`：少量共享按钮与品牌组件。

`react-resizable-panels` 独占面板宽度，视频只在面板内部按比例适配。Marked + DOMPurify 继续使用白名单渲染，原始 HTML 作为文本，Markdown 图片不发起远程请求。SSE 使用全局 cursor 续传、每会话 sequence 去重；`history_rewound` 只显示活动分支。

## 构建与测试

```sh
npm --prefix frontend install
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
```

`npm --prefix backend run ui` 的 `preui` 会调用同一生产构建。输出在 `frontend/dist`，包含工作台与原始上下文两个入口；不编辑生成文件。

浏览器视觉测试使用本机 Chrome 和固定 4331 服务：

```sh
npm --prefix frontend run test:visual
```

截图写入已被忽略的 `traces/workspace-visual/`。
