# 墨页

墨页是一个本地优先的中文 Markdown 桌面工具工程。目前交付的是 **Electron 桌面外壳和静态界面示意**，不是可用的 Markdown 文件管理器或编辑器。文件夹/文件访问、文件树、编辑、保存、自动保存和恢复均未实现；界面中的正文只是静态示意，不对应已打开的文档。请勿用它处理或保存真实文档。

## 环境要求

- Node.js **22.14.0 或更新版本**
- npm **10.9.0 或更新版本**
- 当前锁定 Electron **43.8.3**。首次安装需要网络访问 npm registry 和 Electron 发布文件；若所在环境限制网络、二进制下载或桌面 GUI，请按环境权限流程授权，不要关闭 Electron 沙箱或安全检查来绕过限制。

## 安装与启动

在项目根目录运行：

```bash
npm ci
npm run dev
```

`npm ci` 根据 `package-lock.json` 安装锁定依赖；安装脚本会下载与锁定 Electron 版本对应的桌面运行时（43.8.3）。安装依赖和 Electron 二进制均需要可用的网络及相应执行权限。本任务没有新增一次干净环境下完整 `npm ci` 的实测，因此不要把上述说明理解为 clean install 已在所有平台验证。

`npm run dev` **先执行生产构建，再启动 Electron**（等价于 `npm run build` 后运行 `npm start`），不是 Vite HTTP 开发服务器，也没有 HMR。单独运行 `npm start` 只会启动已有 `dist/` 构建产物；需要先运行 `npm run build`。没有安装包构建脚本或可发布安装包。

## 当前桌面外壳与安全边界

当前窗口展示中文侧栏、顶部栏、静态正文和状态栏，并通过单一只读桥接接口显示桌面运行时信息。渲染器开启 `sandbox` 和 `contextIsolation`，关闭 Node 集成；preload 只暴露 `getAppInfo`，不暴露通用 IPC、文件系统或任意路径访问。主进程校验 IPC 来源和参数，限制页面资源为应用内构建文件，拒绝导航、弹窗、下载和权限请求，并通过 CSP 禁止远程连接、内嵌脚本等内容。

这些措施描述的是 **当前静态桌面外壳**，不是未来文件功能的授权机制。当前应用没有用户 Markdown 文件读取/写入、目录授权、草稿或配置持久化功能；也没有通过外部链接或本地图片功能访问用户数据。后续加入这些能力时，必须另行实现并审查最小权限授权与路径边界，不能把当前的应用资源协议视为用户文件访问许可。

## 验证记录

实现报告记录的环境为 macOS **12.5.1 arm64**、Node.js **22.14.0**、npm **10.9.2**、Electron **43.8.3**。在该 Mac 上真实 Electron 窗口及桌面安全 smoke 已验证；Electron 运行时包声明的 macOS 最低版本为 12.0。Windows 10/11 x64 和 macOS Intel 仍是目标平台，**尚未实机验证**；未验证安装包、签名或公证。

实现阶段最近一轮记录了以下命令结果（这是实现报告中的测试，不是文档完成后的正式工作流验证）：

| 命令 | 实现阶段结果 |
| --- | --- |
| `npm run typecheck` | 退出码 0；覆盖前端、Electron、测试/配置/脚本类型检查。 |
| `npm run test:unit` | 退出码 0；2 个测试文件、35 项通过。 |
| `npm run build` | 退出码 0；生成 renderer、main 和 preload 构建产物。 |
| `npm run test:e2e` | 最近一次退出码 0；6/6 项真实 Electron e2e 通过，包含窗口、安全边界及关闭清理检查。 |

这不表示跨平台、文件管理或编辑闭环已验收。文档变更后仍需按工作流重新运行正式验证。

## Electron 版本维护风险

Electron 目前只支持最新三个稳定主版本。项目按已批准的兼容目标固定在 Electron 43.8.3；官方发布日程列出的 43 系列计划终止支持日期为 **2027 年 1 月 5 日（暂定）**。在此之前应安排兼容性评估和升级，不能将固定版本理解为长期获得安全更新的承诺。升级前也须重新验证 macOS 12 兼容目标以及 Windows/Intel 支持情况。日期以 [Electron 官方发布日程](https://releases.electronjs.org/schedule) 为准，可能随上游计划调整。

## 可用工程命令

```bash
npm run typecheck
npm run test:unit
npm run build
npm run test:e2e
npm run dev
```

当前无打包发布命令。文件管理、Markdown 编辑/即时排版、查找替换、自动保存、恢复、主题设置等均未实现。
