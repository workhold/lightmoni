# 本地验收

1. 在仓库根目录运行 `npm --prefix web run build -- --outDir <临时构建目录>`。
2. 设置 `LIGHTMONI_ASSISTANT_PUBLIC_DIR` 为临时构建目录、`LIGHTMONI_ASSISTANT_EVIDENCE` 为临时截图目录，然后运行 `node web/src/features/assistant/verify-conversation-ui.mjs`。
3. 核对有旧分类的历史、标题搜索、跨页、继续会话后排序、改名、多选归档恢复与窄屏抽屉。
