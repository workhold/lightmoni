# 排序与分页依据

中心的 `Store.sessionSummaries` 先按归档状态筛选，再以 `updated_at DESC, id` 排序分页。复用此顺序可以让翻页、搜索结果和会话更新后的排列一致。页面以返回的 `next_offset` 确定是否还有更早的会话。
