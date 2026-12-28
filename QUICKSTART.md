# dsh-windows-cua 快速上手指南

## 1. 环境要求

- **操作系统**：Windows 11（交互式桌面会话）
- **运行时**：系统自带 Windows PowerShell 5.1 + .NET Framework 4.8（无需额外安装 Visual Studio / .NET SDK）
- **DSH 宿主**：`@deepseek-ai/dsh` `v0.2.2-rc.5`
- **Node / pnpm**：Node.js 20+ 与 pnpm

> **注意**：`DSH_HOME` 可能位于非默认盘（例如 `D:\DSH`），请以实际 `$env:DSH_HOME` 为准，勿假定 `~/.dsh`。

## 2. 新机器三步安装

```powershell
# 第一步：进入插件目录安装依赖并构建（包内 .npmrc 已指向官方 npmjs 镜像）
cd <绝对路径>
pnpm install
pnpm run build

# 第二步：运行隔离单测与真实 helper 冒烟测试（不注入真实键鼠输入）
pnpm test
pnpm run smoke

# 第三步：链接安装到 DSH 的 web profile 并启用
dsh plugin --profile web add link:<绝对路径>
```

在 DSH **Plugins** 页面或 `plugin_manager` 启用 `dsh-windows-cua` 后，**必须新建会话**（旧会话的 tool schema 已冻结）。

## 3. 离线拷贝部署

Node ESM 按 `realpath` 解析依赖。离线迁移到另一台 Windows 11 机器时，请完整拷贝以下目录（含构建产物与本地依赖）：

- `lib/`
- `node_modules/`
- `native/`
- `scripts/`
- `package.json`、`cordis.patch.yml`

在目标机执行 `dsh plugin --profile web add link:<目标机绝对路径>` 并启用即可。

## 4. 热重载开发流程

`dsh-hmr` 默认不监视插件模块文件，改码后请按顺序执行：

1. `pnpm run build`
2. 通过 `plugin_manager` 的 `set_plugin` 将 `dsh-windows-cua` **关→开**一次
3. **打开新会话**验证

## 5. 安全机制与配置说明

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `yieldQuietMs` | `2500` | 检测到真实用户输入后的静默让位窗口（毫秒） |
| `doubleEscWindowMs` | `800` | 连续两次真实 `Esc` 触发急停的最大间隔（毫秒） |
| `textEventIntervalMs` | `2` | `typeText` 逐字符 Unicode 注入间隔（毫秒） |
| `connectTimeoutMs` | `45000` | 等待 native helper `ready` 超时（含首次 `Add-Type` 编译） |
| `opTimeoutMs` | `15000` | 普通输入/窗口操作超时（毫秒） |
| `screenshotTimeoutMs` | `30000` | 截屏操作超时（毫秒） |
| `maxResponseBytes` | `67108864` | 单帧 JSONL 最大响应字节数（64MB） |
| `saveScreenshots` | `true` | 是否在 `%TEMP%\dsh-windows-cua` 留存最近 50 张 PNG |
| `helperPath` | `""` | 可选覆盖 `CuaNative.cs` 路径 |

## 6. 企业环境边界

- **WDAC / AppLocker**：若系统强制 PowerShell `ConstrainedLanguage` 模式或禁止 `Add-Type` 动态编译，helper 将发出 `fatal` 事件并 fail-closed 拒绝所有输入。
- **UIPI / UAC**：普通权限进程无法向管理员提权（Elevated）窗口注入键鼠事件。
- **锁屏与非交互会话**：锁屏状态下输入操作返回 `DESKTOP_LOCKED`（fail-closed），GDI `CopyFromScreen` 报错属预期行为；仅支持交互式用户桌面会话。
