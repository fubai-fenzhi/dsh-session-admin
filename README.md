# dsh-session-admin

## 最近更新

- **0.4.1** · 2026-12-09 · 离线改名自动备份：追加 session/title 前把会话日志复制到 `coordination/backups/`（可用 `backupsDir` 覆盖），返回值带 `backup` 路径；不再靠人 cp
- **0.4.0** · 2026-12-09 · 新增 session_order（一次设置完整置顶顺序）；session_rename 支持关闭会话离线改名（直接向会话日志追加 session/title 事件，与 GUI 同路径）
- **0.3.0** · 2026-12-01 · 五工具（rename/archive/team/sweep/pin）；审计与回滚接口

给 DSH agent 的**会话管理**工具：改名（`session_rename`）与归档（`session_archive`），**走 Host 现有服务**（与 GUI 同一写入路径），不手改投影缓存/会话日志。

## 安装

```bash
dsh plugin install_bundle --target npm:@fubai-fenzhi/dsh-session-admin
```

> 注意：npm 上的 `dsh-session-admin` 是**别人的包**（Jemius/dsh-session-manager），同名不同物，勿装；认准 scoped 名 `@fubai-fenzhi/dsh-session-admin`。

## 工具

### session_rename
```json
{ "sessionId": "self", "title": "新标题" }
```
- `sessionId`：会话 id，或 `"self"`（调用者当前会话）
- 走 `sessionTitle.rename()`：追加 `session/title` 事件，标题持久化并 **pin**（该会话自动标题不再更新）
- 错误：`E_TITLE_EMPTY` / `E_TITLE_TOO_LONG` / `E_SESSION_NOT_FOUND` / `E_SERVICE_UNAVAILABLE`

### session_archive
```json
{ "sessionId": "session-…", "confirm": true, "stopActivity": false }
```
- **默认 dryRun**（不写任何东西），`confirm: true` 才真归档
- `archive: false` + `confirm: true` 执行 unarchive
- **禁止归档当前会话**（`E_SELF_ARCHIVE_FORBIDDEN`）
- 运行中的会话默认拒归档（Host 抛 `WorkspaceActiveSessionError`）；`stopActivity: true` 强制归档并停止其工作
- 归档会同时丢弃该会话的 pin，并可能回收该会话创建的 clean worktree（Host 行为，无开关）
- 权限：`archive` 只允许 `allowedActors` 里的 actor；默认空 = 禁止 archive（rename 默认全员可用）

### session_team_enable
```json
{ "enable": true }
```
- 只允许**当前 root 会话**调用（`ctx.agents.currentInitiator()` + `agentTeams.setEnabled`）；子会话继承选择
- `enable: false` 关闭
- 把 `team/mode` 写入当前 root 的会话日志；不需要 UI 开关
- 错误：`E_SERVICE_UNAVAILABLE` / `E_NOT_ROOT` / `E_TEAM_ENABLE_FAILED`

### session_sweep
```json
{ "dryRun": true, "minIdleMinutes": 10 }
```
- 清僵尸会话：**默认 dryRun**（只列 candidates，不动）；`dryRun:false` 才归档
- 判定写死：**调用瞬间现读名册** → 排除已归档、名册绑定、调用者自己、拿不到活动时间的会话；空闲 ≥ `minIdleMinutes`（低于 10 按 10）
- 每次最多归档 20 个，超了只报不删；`dryRun:false` 受 `allowedActors` 限制
- 每归档一个写一行审计：`action=sweep_archive`（actor、actorId、target、before title hash、result）

### session_pin
```json
{ "sessionId": "session-…", "unpin": false, "syncRoster": false, "dryRun": false }
```
- 不传参 = 给**当前会话**置顶；`unpin:true` 取消置顶
- `syncRoster:true`：按名册把**每个成员当前绑定会话**置顶，并取消已不属于任何人的旧会话置顶
- `dryRun:true` 只列计划不写
- 走 Host `workspaceController.pinSession/unpinSession`（Remote 服务，不直接改 workspace 存储文件）；置顶状态在 `~/.dsh/storages/workspace.json` 的 `global.pinnedSessionIds`
- 审计：`pin` / `unpin` 两动作

## 配置（cordis.patch.yml）

| 键 | 默认 | 说明 |
|---|---|---|
| `auditFile` | `~/.dsh/session-admin-audit.jsonl` | 审计文件；**不落 coordination/** |
| `maxTitleBytes` | `120` | 标题 UTF-8 字节上限 |
| `allowedActors` | `[]` | 允许 archive 的 actor 名单（空 = 谁都不可 archive） |
| `rosterFile` | 自动探测：`workingDirectory.defaultDirectory/coordination/state.json` → `$TEAM_ROOM_DIR/state.json` → `<cwd>/coordination/state.json` | 用于 actor 名字回查（agent 无 name 时按 sessionId 反查；查不到退回 id）。**自动探测不到时请显式配置**，否则 `allowedActors: ['阿衡']` 这类按名字的白名单会不匹配 |

## 审计

每行 JSON：`{at, actor, action, sessionId, before, after, result}`；`before/after` **不存标题全文**，只存前 40 字节 + sha256。

## 回滚

- 改名：审计里有 before 摘要；用同一工具改回旧标题（或调用 Host 的 refresh 重新生成）
- 归档：`session_archive { archive: false, confirm: true }`
- 插件级：卸载 bundle 即回，仓库/会话日志零改动

## 测试

```bash
npm test   # 20 条：正常/空标题/超长/非 live/自归档/重复归档/服务缺失/权限/Team 开关/actor 名回查
```

## 边界

- 只改标题与归档标记，不读会话正文
- 不提供会话列表/正文读取
- 与 team-room 解耦，独立包
