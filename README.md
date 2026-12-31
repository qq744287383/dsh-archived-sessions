# dsh-archived-sessions

DeepSeek Harness（DSH）的归档会话管理插件：只列出**已归档**的会话，支持取消归档、单条彻底删除，以及按 7 / 15 / 30 天批量彻底删除。

DSH 可以归档会话，但没有集中的“取消归档”入口。这个插件在“设置”里新增一个页面，用归档集合作为唯一数据源，并把“彻底删除”接到 DSH 0.4 的永久删除能力上。

> 需要 DSH **^0.4.0-rc.2**（使用 `ctx.workspaceRegistry.deleteSession()` 与 `workspace/session-stop`）。

## 功能

- **只显示已归档会话**：页面只用工作区投影里的归档集合，未归档会话永不出现。每行显示标题、所属工作区、最近活动时间与“多少天前活动”。
- **取消归档**：把会话恢复到它原来的工作区位置（等价于侧边栏归档提示里的“撤销”）。
- **单条彻底删除**：行内二次确认后调用 DSH 的永久删除。
- **批量彻底删除**：三个按钮分别处理“最近活动早于 7 / 15 / 30 天”的归档会话。按钮上的数量来自 Host 侧实测；确认后由 Host **重新计算年龄**再删，客户端计数过期也不会误删。
- **中英双语**、`Esc` 可放弃确认、失败原因直接显示在页面上。

## 彻底删除做了什么

主删除走 DSH 官方接口 `ctx.workspaceRegistry.deleteSession(sessionId)`，因此具备它全部的一致性保证：

| 由 DSH 完成 | 说明 |
| --- | --- |
| 停止运行中的工作 | 先派发 `workspace/session-stop` 让相关插件停下并释放该会话，再继续 |
| 获取写锁 | 逐个会话拿写锁；被其它进程占用时拒绝，不写任何状态 |
| 删除存储历史 | 会话日志目录（含子代理 / 侧边对话的后代，先删后代） |
| 清理注册表引用 | 工作区归属、归档集合、置顶集合、头部索引，并广播 `workspace/session-deleted` |

插件自己补清官方删除不覆盖的部分：

| 由插件清理 | 原因 |
| --- | --- |
| `session_projcache` 记录（含 cwd、标题、统计） | 投影缓存没有监听 `workspace/session-deleted`，不会自行失效 |
| `~/.dsh/storages/cremator/sessions/<id>/`、`~/.dsh/compaction-spine/shadow/<id>/` | 其它插件为同一会话保留的副本（存在才删） |
| 浏览器中以该会话 id 结尾的 localStorage 键 | 草稿、未读标记等页面侧状态 |

## 安全边界

- 只允许删除**已归档**的会话；未归档会话一律拒绝。
- 会话当前在本机 DSH 中打开（有活动的 Session）时拒绝，避免删掉正在看的会话。
- 官方删除自身还会拒绝：带创建者的子代理会话、不支持删除的存储后端、被其它进程持有写锁的会话、运行工作未在超时内释放的会话。
- 归档条目指向一个已经不存在的会话（孤儿条目）时，不报错，直接取消归档并清掉残留缓存。

年龄判定取两个持久化事实中较新的一个：会话日志文件的 mtime 与会话头部的创建时间。归档集合不记录“归档时间”，所以用“最后活动时间”作为年龄。

## 安装

插件是一个 DSH bundle，两半（Host `index.js` + Client `client.js`）都在仓库里：

```sh
dsh plugin install /path/to/session-manager/dsh-archived-sessions
```

或在 DSH 会话里让 Agent 用 `plugin_manager` 安装该路径的 bundle（`install_bundle`）。启用后打开 **设置 → 已归档会话**。

Host 侧改动需要 recompose 插件行；Client 侧改动通过 Client HMR 到达已打开的页面，必要时刷新。

## 开发与测试

```sh
node test/host-smoke.mjs     # deleteSession 契约、错误映射、孤儿条目、年龄分桶、批量跳过、越权
node test/client-smoke.mjs   # 真实 client.js + 假 React/假 ctx：只列归档、三档批量确认流、词典契约、错误边界
```

两个测试都离线运行，使用临时目录与假服务，不触碰 `~/.dsh`。

实现要点（便于二次开发）：

- Host 半注册 `/archived-sessions` Connection RPC 通道，只接受 owner 身份的浏览器请求；端点 `survey` / `inspect` / `delete` / `delete-older-than`。
- Client 半通过槽位标准 prop `useWorkspaces` / `useSessions` 取数（**注意**：`ctx.workspaces` 服务没有 `list`，归档集合只从这两个 hook 下发），词典是 `Record<string, string>` + `{name}` 占位符（**不能**写成函数）。
- 页面外包了一层错误边界：渲染异常会显示错误文字，而不是留一个空白面板。

## 已知限制

- 浏览器本地存储键只能按“会话 id 后缀”匹配删除；第三方插件若用别的命名保存会话数据，其键会留下。
- 附件（`~/.dsh/attachments`）与图片缓存按内容哈希存放、不记录所属会话，因此不会随会话删除，也无法从会话 id 反查。
- 不回收 `logs/` 等轮转日志。
- 年龄按“最后活动时间”而非“归档时间”计算：长期未动但刚归档的会话会立刻计入较老的一档，这是该数据模型的固有限制。

---

# dsh-archived-sessions (English)

A DeepSeek Harness plugin that manages **archived sessions**: it lists only archived sessions and adds unarchive plus permanent deletion (one row, or bulk for sessions untouched for 7 / 15 / 30 days).

Requires DSH **^0.4.0-rc.2**. Deletion goes through the official `ctx.workspaceRegistry.deleteSession()`, which stops the Session's work, takes its write lock, removes the stored history of the root and its subagent/side-conversation descendants, and drops every registry reference (workspace accounts, archive set, pin set, header index). The plugin additionally clears the projection-cache record (the cache has no `workspace/session-deleted` listener), recognizable copies kept by other plugins (cremator restore store, live-compact shadows), and session-scoped browser storage keys.

Deletion is refused for sessions that are not archived, that are open in this Host, or that DSH itself refuses (a subagent whose creator exists, a backend without delete support, a cross-process write lock, or running work that does not release in time). An archive entry whose session no longer exists is unarchived instead of failing.

Age is the newer of the log file's mtime and the header's creation time, because the archive set records no archive timestamp; bulk buttons show the count the Host measured and the Host recomputes ages before deleting.

Attachments and image caches are content-addressed without a session index, so they are not reclaimed.

```sh
node test/host-smoke.mjs
node test/client-smoke.mjs
```
