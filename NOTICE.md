# 来源与复用范围

本项目从仓库所有者授权复用的本机 orca-feishu-bridge 源码中选取以下模块和测试，独立维护。保留原作者对相应代码的权利。所选源文件未附单独作者署名、版权头或许可证，原目录没有独立许可证文件。本次复用不授予其他分发权利。

| 来源 | 采用范围 |
| --- | --- |
| src/workspaces.js、src/project-control.js | 本机工作区发现、会话匹配、结果轮次核对及其测试思路 |
| src/orca.js、src/process.js、src/state.js | 本机 CLI 包装、无 shell 进程调用、摘要键算法 |
| src/notifications.js、src/notify.js、src/summary.js | 快照、投递去重、完成条件、摘要过滤和通知循环 |
| src/lark.js、src/config.js | 身份和接收人核验、机器人主动通知参数、配置绑定 |
| test/workspaces.test.js、test/notifications.test.js | 经整理的合成样例、工作区与通知回归测试 |

未迁入旧入站、访客、个人代发、聊天检索、旧配置、运行数据或旧 Git 历史。MCP 适配、交接账本、原生任务状态核对与相关测试由本项目维护。

安装依赖时请保留各第三方包的许可证与声明。直接依赖为 @modelcontextprotocol/sdk、Zod 和 marked，具体版本与传递依赖见 package-lock.json。
