# 数据模型

`ops_image_sources` 沿用 `id=1`、`revision`、`rules_json`、`updated_by` 和 `updated_at`。数组顺序就是优先级。`source` 为精确仓库字符串、仓库字符串数组或 `"*"`。代理保存 `target` 和 `allow_upstream`，直连保存 `action: "direct"`。

旧单来源代理对象仍是合法配置，原数据库记录直接读取。管理员写入时规范化地址和 Docker Hub 别名，并保存整个数组及新修订版本。

每个部署载荷可包含 `{version, revision, rules}`。其中 `rules` 仅包含该部署实际命中的、按保存规则顺序排列的精确代理规则。直连在中心解析。领取时由中心按快照中的镜像重新求值并与冻结载荷比较。
