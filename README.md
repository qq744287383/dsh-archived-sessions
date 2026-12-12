# dsh-archived-sessions

DeepSeek Harness（DSH）的归档会话管理插件：只列出**已归档**的会话，支持取消归档、单条彻底删除，以及按 7 / 15 / 30 天批量彻底删除。

DSH 本身只能归档会话——归档只是把它从侧边栏收起，既没有集中的“取消归档”入口，也**没有任何删除会话的 API**（持久化层明确写着没有删除/保留接口，会话文件永不回收）。这个插件补上这些能力：在“设置”里新增一个页面，用归档集合作为唯一数据源，并把“彻底删除”实现为一次可审计的清理流程。

## 功能

- **只显示已归档会话**：页面只用工作区投影里的归档集合，未归档会话永不出现。每行显示标题、所属工作区、最近活动时间与“多少天前活动”。
- **取消归档**：把会话恢复到它原来的工作区位置（等价于侧边栏归档提示里的“撤销”）。
- **单条彻底删除**：行内二次确认后移除该会话在本机的全部可定位数据。
- **批量彻底删除**：三个按钮分别处理“最近活动早于 7 / 15 / 30 天”的归档会话。按钮上的数量来自 Host 侧实测；确认后由 Host **重新计算年龄**再删，客户端计数过期也不会误删。
- **中英双语**、`Esc` 可放弃确认、失败原因直接显示在页面上。

## 彻底删除到底删了什么

| 位置 | 内容 |
| --- | --- |
| `~/.dsh/sessions/<project>/<sessionId>/` | 会话日志（`session.v4.jsonl.zstd`）与租约文件 |
| `~/.dsh/storages/workspace.json` → `archivedSessionIds` | 归档条目 |
| `~/.dsh/storages/workspace.json` → `workspaces[*].sessionIds` | 工作区里的会话槽位 |
| `~/.dsh/storages/session_projcache/sessions/<id>.json` | 投影缓存（含 cwd、标题、统计） |
| 浏览器 localStorage | 以该会话 id 结尾的键（草稿、未读标记等） |
| `~/.dsh/storages/cremator/sessions/<id>/`、`~/.dsh/compaction-spine/shadow/<id>/` | 若存在，其它插件为该会话保留的副本 |

顺序是**先文件、后登记项**：中途失败最多留下一个孤儿目录（DSH 本来就允许这种残留），而不会留下一个看起来还能恢复的会话。

## 安全边界

只允许删除**已归档**的会话，并在以下任一情况拒绝执行，把原因显示在页面上：

- 会话当前在本机 DSH 中打开；
- 会话仍有未完成的运行（turn、后台任务、子代理、计划任务，与归档走同一套探测）；
- 目标目录名与会话 id 不一致（路径穿越防护）。

年龄判定取两个持久化事实中较新的一个：会话日志的 mtime 与会话头部的创建时间。归档集合不记录“归档时间”，所以用“最后活动时间”作为年龄；找不到存储文件的孤儿条目会被跳过并计入“跳过”。

## 安装

插件是一个 DSH bundle，两半（Host `index.js` + Client `client.js`）都在仓库里：

```sh
# 让 profile 指向本地目录安装
dsh plugin install /path/to/session-manager/dsh-archived-sessions
```

或在你的 DSH 会话里让 Agent 用 `plugin_manager` 安装该路径的 bundle（`install_bundle`），随后在插件列表中启用 `archived-sessions`。启用后打开 **设置 → 已归档会话**。

Host 侧改动需要 recompose 插件行；Client 侧改动需要刷新页面。

## 开发与测试

```sh
node test/host-smoke.mjs     # 删除序列、四类拒绝、年龄分桶、批量跳过、越权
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
- 另一个 DSH 进程若正在使用同一会话，本插件无法探测（Host 侧只能看到本进程的会话与 jsonl 文件锁，锁不可探测）。
- 不回收 `logs/` 等轮转日志。

---

# dsh-archived-sessions (English)

A DeepSeek Harness plugin that manages **archived sessions**: it lists only archived sessions and adds the two operations DSH itself lacks — unarchive, and permanent deletion (one row, or bulk for sessions untouched for 7 / 15 / 30 days).

DSH archives a session by hiding it from the sidebar; it has no delete API at all, and stored session files are never reclaimed. This bundle fills that gap: a Settings page whose only data source is the archive set, plus an auditable purge path.

Deletion removes the session's log directory, its archive entry, its workspace slots, its projection-cache record (which holds the project path and title), session-scoped browser storage keys, and recognizable per-session copies kept by other plugins (cremator restore store, live-compact shadows). Files go first and registry rows second, so an interruption leaves at most an orphan directory rather than a session that still looks restorable.

Deletion is refused when the session is open in this Host, still has pending work after archiving, or when the target directory does not own the session id. Age is the newer of the log file's mtime and the header's creation time, because the archive set records no archive timestamp; bulk buttons show the count the Host measured and the Host recomputes ages before deleting.

Attachments and image caches are content-addressed without a session index, so they are not reclaimed. A second DSH process using the same session cannot be detected from this Host.

```sh
node test/host-smoke.mjs
node test/client-smoke.mjs
```
