# 技术决策

- 参考 1Panel 的目录独立分发和本地目录检查。LightMoni 一次下载体积有界的签名 JSON，供中心缓存和内网导入共用。
- Ed25519 签名覆盖包内目录的准确字节，预置信任公钥。HTTPS 分发不替代签名。目录内容仅由受支持的数据类型解释。
- 使用 SQLite 保存当前目录和激活时间。内置目录负责首次启动，后台失败不回退版本。SQLite 备份可随平台保留最后成功目录。
- 目录按递增修订和每个应用的发布列表识别新内容。保留旧应用、旧发布和配方。通过发布者声明的来源版本控制升级路径。专用内置模板的一致旧行为由中心保留。
- 首个声明式应用 Uptime Kuma 使用上游的 3001 HTTP 端口和 `/app/data` 数据卷。2.5.12 与 2.5.13 使用已经查询的 amd64/arm64 OCI 索引摘要。 [上游部署说明](https://github.com/louislam/uptime-kuma/blob/master/README.md) · [上游版本](https://github.com/louislam/uptime-kuma/releases/tag/2.5.13)
