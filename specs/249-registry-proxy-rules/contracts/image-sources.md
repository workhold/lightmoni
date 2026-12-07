# 镜像来源设置契约

管理员 `GET /api/v1/ops/image-sources` 读取 `{revision, rules, updated_by, updated_at}`。`PUT` 接收 `{revision, rules}` 并返回同型设置。过期保存返回 `409 image_sources_revision_conflict`，无效设置返回 `400`，响应以静态错误码说明失败。

```json
{
  "revision": 2,
  "rules": [
    {"source": ["quay.io", "registry.k8s.io"], "action": "direct"},
    {"source": "docker.io", "target": "https://hub-mirror.example.com", "allow_upstream": false},
    {"source": "*", "target": "https://mirror.example.com/cache", "allow_upstream": false}
  ]
}
```

- `source` 可以是仓库 `host[:port]`、1–50 个仓库的数组或 `"*"`。规则最多 20 条。Docker Hub 别名归一为 `docker.io`，同一组内仓库唯一，规则间允许重叠。
- 代理地址为 HTTPS 仓库和可选仓库前缀，禁止地址携带凭据、查询或片段。显式指向原来源的规则无效。全部来源规则匹配到代理仓库自身时按直连处理。
- 由上至下取首条匹配。没有匹配或匹配直连时使用原镜像规则。代理失败仅在 `allow_upstream: true` 时允许回源，失败时跳过后续来源规则。
- 单来源生成 `proxy/prefix/repository:tag`。批量和全部来源生成 `proxy/prefix/source/repository:tag`。`private.example.com:5443` 对应来源路径段 `private.example.com__5443`。Docker Hub 官方镜像保留 `library/`。摘要优先于标签。
- 中心派发的 v1 和 v2 均使用 `{source, target, allow_upstream}` 形式的精确规则。有效代理来源数为 1–20 时使用 `operations.platform.image-sources.v1`，21–50 时使用 `operations.platform.image-sources.v2`。领取时匹配修订版本及冻结规则。
