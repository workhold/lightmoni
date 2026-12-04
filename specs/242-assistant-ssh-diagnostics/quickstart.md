# 本地验收

1. 使用本仓库依赖运行 `npm run typecheck` 和 `npm run version:check`。
2. 用 `cd runtime && node --import tsx --test test/assistant-host-ssh.test.ts test/machine-agent-runtime.test.ts` 检查回环 SSH、会话工具和原生维护审批。
3. 从仓库根目录执行下列命令。浏览器夹具验证审批修订、过期取消、替换凭据核对和重新打开对话。
4. 在已授权的隔离环境中，登记可复用 SSH 凭据。用管理员对话请求检查测试机，同时让 Agent 心跳离线。确认结构化观测带有时间，并根据原生卡片处理测试维护记录。

```sh
npm --prefix web run build -- --outDir "$PWD/.local-dev/242-assistant-ssh-diagnostics/public"
LIGHTMONI_ASSISTANT_PUBLIC_DIR="$PWD/.local-dev/242-assistant-ssh-diagnostics/public" \
  LIGHTMONI_ASSISTANT_EVIDENCE="$PWD/.local-dev/242-assistant-ssh-diagnostics/browser" \
  node web/src/features/assistant/verify-conversation-ui.mjs
```

通用 SSH 用例在同一隔离主机登记可用凭据和可信指纹。对话生成完整多行脚本并展示登录身份。管理员批准后验证脚本只执行一次，检查真实退出码、标准输出和标准错误。凭据轮换须重新审阅。中断 SSH 连接时检查原记录保持可追溯。将筛选后的输出加入对话草稿，发送由用户触发。
