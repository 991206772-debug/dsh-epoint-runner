# Epoint 运行（DSH F10 / F9 & 前端统一工作台）

面向 Windows 上的 Epoint F10（Gradle `bootRun`）、Epoint F9（Maven + `tomcat7:run`）与配套/独立 Web 前端（Vite / Vue CLI）的 DeepSeek Harness（DSH）原生插件。在 DSH 会话和独立侧栏中提供清晰的文件夹树视图、前后端统一启停与访问、配置编辑、全局运行环境维护以及 IDEA 风格内置 Java 断点调试工作台。

## 主要能力

- **统一文件夹树与全局总览**：侧栏按外层项目文件夹分组包裹 F10、F9 与独立 Web 前端（单应用同样保留文件夹框，默认全部展开，支持一键全部折叠/展开）；点击文件夹名称可在右侧查看全局总览并按系统依赖顺序逐个启停。
- **前后端一致的操作与访问**：前端与后端作为平等节点在统一界面启停、查日志与编辑配置；自动过滤嵌在 `pom.xml` Maven 模块内作为静态资源打包的子前端；运行中提供 **打开访问 ↗** 按钮并支持自定义入口路径。
- **自主添加与清理**：支持 **+ 添加** 本地目录、按文件夹或单个子应用移出列表（仅从插件列表隐藏，不删除本地磁盘文件，运行中服务禁止移出以防孤儿进程），支持侧栏底栏即时撤销与在「清理」弹窗中随时恢复。
- **F9 多模块拓扑同步与热编译**：自动识别聚合父 POM、同级散装多模块与跨目录 BOM/源码依赖，支持启动前同步、手动 **同步模块**、自动探测 JDK 8 / Maven / `.devflow/local.json`，以及启用 JRebel 后的运行中 **热编译**。
- **F10 热加载 & 配置与数据库连通测试**：支持 F10 ClassFile 热编译与热部署 JAR、前端代理地址一键对齐，以及 `jdbc.properties`（含一键 TCP 连通性测试）、`epointframe.properties`、`pom.xml` 等白名单配置文件安全编辑。
- **IDEA 风格二级源码断点调试**：切换到 **断点调试** 后左侧切换为当前工程的「模块 → 紧凑包 → 类」树形导航（按模块懒加载，支持全工程搜索定位与断点计数提示），顶部收起为极简控制栏，主区全宽展示带 Java 语法高亮与页内 `Ctrl+F` 查找的代码编辑器，底部抽屉支持对照调用栈与局部变量、`print` 表达式求值、`F7/F8/F9` 快捷键、`jstack` 线程快照与「复制现场给 AI」。
- **运行耗时时间轴 & 侧栏监控/端口排查抽屉**：后端启动过程中在右侧日志顶部实时呈现各阶段进度与耗时（F9 支持精确到单个关联模块同步耗时），就绪后自动持久化历史参考耗时至 `~/.dsh-f10-runner/timings.json`；侧栏底部提供可折叠监控抽屉，实时轻量展示本机 CPU%/内存%、活跃耗时简报，并支持排查外部端口占用 PID 与安全确认一键释放。
- **全局环境探测与配置**：点击 **⚙ 环境** 可查看自动探测到的 Gradle、JDK 21、JDK 8、Maven、JRebel 与包管理器状态并按需手动维护，配置持久化保存于 `~/.dsh-f10-runner/settings.json`。

## GitHub 安装

**DSH 桌面版（Windows）**

1. 在侧栏打开「插件」，点击「添加插件」。
2. 输入 `github:991206772-debug/dsh-epoint-runner`，点击「安装」。
3. 安装完成后点击「立即启用」。如果应用提示重启，重启后在侧栏打开「Epoint 运行」。

更新前先停止插件启动的工程。在「插件 → 已安装」卸载旧版，再用同一个 GitHub 地址安装，也可以从 [GitHub Releases](https://github.com/991206772-debug/dsh-epoint-runner/releases) 下载指定版本的 `.tgz`，在「添加插件」输入文件的完整路径。新版继续从 `~/.dsh-f10-runner/` 读取项目列表和环境配置。

从 0.1.2 起，打开 DSH 后会检查 GitHub 最新正式版本。发现新版时，「Epoint 运行」侧栏图标会出现圆点。打开面板，点击「查看更新与安装」可进入该版本的 GitHub 发布页。「稍后」会推迟该版本的提醒 24 小时。GitHub 请求的结果缓存 6 小时。

**DSH Web 版**

```powershell
dsh plugin --profile web add github:991206772-debug/dsh-epoint-runner
```

重启 `dsh web` 后，在侧栏打开「Epoint 运行」。

首次启动前，在「环境」查看本机工具链。自动探测使用环境变量、PATH 或实际安装位置。缺少工具时，填写自己的 JDK、Maven、Gradle 或包管理器路径。F10 的 Gradle 脚本需能用 JDK 21 运行。

F9 的 JRebel 可填写与实际 JDK 匹配的 DLL，或填写完整发行包中的 `jrebel.jar`。使用 Eclipse 或独立安装时，可以通过 `ECLIPSE_HOME`、`JREBEL_HOME` 或 `JREBEL_JAR` 指向实际安装位置。

开启 JRebel 后，插件在启动时用本地 Maven 的依赖解析结果核对关联 Java 模块的版本，为匹配的模块挂载编译目录。启动完成后可在「源码模块已监控」状态中查看各模块，保存 Java 代码后点「热编译」。自动映射使用 Maven 本地已缓存的运行依赖和 `dependency:list` 插件，解析失败时会在运行日志提示原因，并使用工程原有的 JRebel 配置。

## 本地开发与验证

```powershell
# 1. 语法与全部单元测试（Node >= 22）
npm run check
npm test

# 2. 生成本地安装包（可选）
npm pack
```

在 DSH 桌面版的「添加插件」对话框输入生成的 `.tgz` 文件的完整路径，即可从本地安装。

发正式版本时，先更新 `package.json` 的版本，再给已验证的提交发布同版本的 GitHub Release（例如 `v0.1.2`），附上 `npm pack` 生成的安装包。插件内的更新提醒会读取这个 Release。

## 许可证

采用 [MIT License](LICENSE) 开源，Copyright (c) 2026 991206772-debug。
