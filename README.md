# Orca Workspace Hygiene

0 Token、纯 TypeScript、秒级响应的 Orca 侧栏插件，面向多工作区与多 Agent 并行开发场景，提供 Worktree 体检与安全清理、占用冲突雷达、C 盘存储体检与跨机远端环境切换能力。

## 核心功能

1. **Worktree 体检与安全清理**
   - 整合 `orca worktree list`、`orca worktree ps --since 30d` 与有界并发 `git status --porcelain --branch`，按「可回收 / Dirty 僵尸（闲置 ≥ 3 天）/ 挂起分支 / 活跃占用」四态精准分桶（主仓 Root 自动排除在回收统计之外，提供默认关闭的「包含主仓 Root」开关）。
   - 支持按体积或闲置天数排序、关键词筛选、按需展开脏文件清单与精简 Diff。
   - 提供「删除工作区（可选 `--delete-branch` 安全删已合并分支）」「先导出 `.patch` 备份再删除」「打开目录」操作，所有删除均需二次确认并写入审计日志。
2. **Worktree 占用雷达**
   - 实时标注每个工作区挂载的 Agent 会话、终端数与分支状态；当同一工作区存在 `>= 2` 活跃会话或带脏改动被交叉占用时高亮「占用冲突预警」。
3. **Orca C 盘存储体检**
   - 后台异步渐进计算 + 基于 `mtime` 的本地缓存，保证首屏快速渲染不阻塞 UI。
   - 汇总 `workspaces` 按仓体积与 `%APPDATA%/orca`（macOS / Linux 自动回退至对应配置目录）Top 目录体积。
4. **跨机远端环境切换（`--environment`）**
   - 自动发现 `orca host list` 中已配对的远端 Orca Server，顶栏支持一键切换本机与远端环境。
   - 远端模式下诚实降级：不触碰本地 Git 或磁盘，体积与脏状态显示为 `—`，支持远端工作区列表、占用雷达与带强提示二次确认的远端删除；远端离线/超时提供重试与一键切回本机。

## 安装

```sh
orca plugin install 1inuxboy/orca-workspace-hygiene
```

安装时按提示确认插件权限指纹（`--approve <fingerprint>`）即可在 Orca 右侧栏打开 **Workspace Hygiene**。

## 权限与安全护栏

- **执行模式**：`trusted-worker`（本地 Node.js Worker 进程调用 `orca` / `git` CLI，零外部网络请求、零 LLM Token 消耗）。
- **声明能力**：仅 `storage:own`（用于持久化目录体积 `mtime` 缓存与操作审计日志）。
- **强制护栏**：
  - 永不允许删除主仓 Root 或处于 `working` 活跃占用状态的工作区（Worker 侧每次删除前均按实时态二次校验）。
  - `%APPDATA%/orca` 默认只读展示，仅严格白名单内的无状态缓存（`logs`、`acp-temp`、`Cache`、`Code Cache`、`GPUCache`）允许可选清理，永不触碰 `agy-sessions`、`ai-vault`、`bot-memory-history`、`antigravity-accounts`、`codex-accounts` 等核心目录。
  - 远端删除二次确认框强制提示「远端环境未探测本地未提交改动，请确认无未保存工作后再删除」。

## 本地开发与验证

```sh
orca plugin test .
orca plugin validate .
orca plugin check .
orca plugin dev load .
```

## License

[MIT](./LICENSE)
