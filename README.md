# dsh-upgrade-guard（升级保险）v0.3.0

升级 DeepSeek Harness 前，先看 profile 里的插件会不会在新版本被拒；升级前打配置快照；出问题一条命令回滚。

插件靠 `engines.dsh` 或 `peerDependencies`（`@deepseek-ai/dsh*`）声明兼容的 DSH 版本，不满足时启动会被跳过/禁用；等装完新版才发现插件挂了就晚了。

## 用法（在 `D:\deepseek\dsh-upgrade-guard`，全局命令 `dsh-guard` 已装）

```powershell
dsh-guard latest                                                     # 查 feed 最新版本
dsh-guard check     --profile desktop --target 0.4.0-rc.2 --json report.json --md report.md
dsh-guard check     --profile desktop --target latest                # 目标版本直接用 feed 最新
dsh-guard preflight --profile desktop --target latest --out snapshots\before-xxx   # 快照 + 预检 一步完成
dsh-guard snapshot  --profile desktop --out snapshots\before-xxx
dsh-guard rollback  --profile desktop --snapshot snapshots\before-xxx
dsh-guard list      --profile desktop
dsh-guard diff      --profile desktop --snapshot snapshots\before-xxx      # 对比快照与当前：bundles/deps 增删改、配置文件哈希变化
```

- `check`：逐个看 profile `package.json` 里 bundles 列出的插件：
  - 有 `engines.dsh` → 只看它；
  - 否则看 `peerDependencies` 里 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 的范围，全部满足才算兼容；
  - 两者都没有 → 视为兼容；
  - 找不到包 → `MISSING`；`@deepseek-ai/*` 找不到 → `installation-managed`（随应用版本走，升级后人工核对）。
  - 退出码 0 = 没有阻塞项；1 = 有（可做 CI / 升级门禁）。可选 `--json`、`--md` 报告。
- `latest`：读官方 feed（`download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml`）的 `version`/`releaseDate`。
- `preflight`：先 `snapshot` 再 `check`，一步做完升级前检查。
- `snapshot`：复制 `package.json`、`cordis.patch.yml`、`cordis.yml`、锁文件到快照目录，写 `inventory.json`（每个 bundle 的版本与版本声明）。
- `rollback`：还原快照配置文件；还原前的当前配置另存到 `profile/.guard-pre-rollback-<时间>`。
- `list`：列出 bundles 及 profile node_modules 里的版本。

环境变量 `DSH_HOME` 可覆盖默认 `~/.dsh`。

## 局限（MVP）

- 只检查声明层面的版本门槛，不等价于运行时一定正常。
- semver 求值是手写简化实现（`||`、`^`、`~`、`>= <= > < =`、连字符范围），按 includePrerelease 处理 0.x 预发布版本，已按 DSH 0.3/0.4 的实例行为校准。
- 不感知“官方安装包是否移除了某个内置 bundle”；`installation-managed` 的项需要升级后跑 `list`/`check` 人工核对。
- 快照只备份 profile 配置文件，不备份整个 `node_modules`。

## 测试

`npm test` → 4 个集成测试（临时 `DSH_HOME` + 假 profile/插件），全部通过。

## v0.3 新增

- **`diff`**：对比一份快照和当前 profile：bundle 增/删、bundle 版本变化、dependency 规格变化、配置文件哈希变化（快照里没有的文件不会误报）
- **`inventory.json` 记录依赖规格**：snapshot 现在也保存 `dependencies` 的 name → spec，diff 才能看出来依赖变化
- **`--md` Markdown 预检报告**（v0.2 已有）
