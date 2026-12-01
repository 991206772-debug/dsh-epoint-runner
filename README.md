# Epoint 运行（DSH F10 / F9 & 前端统一工作台）

面向 Windows 上的 Epoint F10（Gradle `bootRun`）、Epoint F9（Maven + `tomcat7:run`）与配套/独立 Web 前端（Vite / Vue CLI）的 DeepSeek Harness（DSH）原生插件。在 DSH 会话和独立侧栏中提供清晰的文件夹树视图、前后端统一启停与访问、配置编辑、全局运行环境维护以及 IDEA 风格内置 Java 断点调试工作台。

## 主要能力

- **统一文件夹树与全局总览**：侧栏按外层项目文件夹分组包裹 F10、F9 与独立 Web 前端（单应用同样保留文件夹框，默认全部展开，支持一键全部折叠/展开）；点击文件夹名称可在右侧查看全局总览并按系统依赖顺序逐个启停。
- **前后端一致的操作与访问**：前端与后端作为平等节点在统一界面启停、查日志与编辑配置；自动过滤嵌在 `pom.xml` Maven 模块内作为静态资源打包的子前端；运行中提供 **打开访问 ↗** 按钮并支持自定义入口路径。
- **自主添加与清理**：支持 **+ 添加** 本地目录、按文件夹或单个子应用移出列表（仅从插件列表隐藏，不删除本地磁盘文件，运行中服务禁止移出以防孤儿进程），支持侧栏底栏即时撤销与在「清理」弹窗中随时恢复。
- **F9 多模块拓扑同步与热编译**：自动识别聚合父 POM、同级散装多模块与跨目录 BOM/源码依赖，支持启动前同步、手动 **同步模块**、自动探测 JDK 8 / Maven / `.devflow/local.json`，以及启用 JRebel 后的运行中 **热编译**。
- **F10 热加载 & 配置与数据库连通测试**：支持 F10 ClassFile 热编译与热部署 JAR、前端代理地址一键对齐，以及 `jdbc.properties`（含一键 TCP 连通性测试）、`epointframe.properties`、`pom.xml` 等白名单配置文件安全编辑。
- **IDEA 风格二级源码断点调试**：切换到 **断点调试** 后左侧切换为当前工程的「模块 → 紧凑包 → 类」树形导航（按模块懒加载，支持全工程搜索定位与断点计数提示），顶部收起为极简控制栏，主区全宽展示带 Java 语法高亮与页内 `Ctrl+F` 查找的代码编辑器，底部抽屉支持对照调用栈与局部变量、`print` 表达式求值、`F7/F8/F9` 快捷键、`jstack` 线程快照与「复制现场给 AI」。
- **全局环境探测与配置**：点击 **⚙ 环境** 可查看自动探测到的 Gradle、JDK 21、JDK 8、Maven、JRebel 与包管理器状态并按需手动维护，配置持久化保存于 `~/.dsh-f10-runner/settings.json`。

## GitHub 安装

仓库：`https://github.com/991206772-debug/dsh-f10-runner`

在 PowerShell 中通过 GitHub 地址直接安装到指定 DSH Profile（无需构建，零第三方 runtime 依赖）：

```powershell
# 桌面版
dsh plugin --profile desktop add github:991206772-debug/dsh-f10-runner

# Web 版
dsh plugin --profile web add github:991206772-debug/dsh-f10-runner
```

安装完成后重启对应 DSH 配置即可在侧栏与会话标签中打开 **Epoint 运行**。

## 本地开发与验证

```powershell
# 1. 语法与全部单元测试（Node >= 22）
npm run check
npm test

# 2. 打包本地离线安装归档（可选）
npm pack
dsh plugin --profile desktop add .\local-dsh-f10-runner-0.1.0.tgz
```

## 许可证

采用 [MIT License](LICENSE) 开源，Copyright (c) 2026 991206772-debug。
