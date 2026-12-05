# 应用商店契约

## 目录发布

`catalog.bundle.json` 为 UTF-8 JSON，包含 base64 的 `payload` 和 `signature`。Ed25519 签名覆盖解码后的 UTF-8 目录字节。整个包最多 512 KiB。目录含 `schema_version=1`、正整数 `revision` 和应用集合 `apps`。

每个应用使用稳定 `id` 和从旧到新的 `releases`。每个发布含 `version`、服务到镜像引用的映射 `images` 和可选 `upgrade_from`。新增声明式应用含 `recipe`，描述名称、分类、资源、架构、服务、参数、端口和卷。没有 `recipe` 的应用引用已存在的中心配方。新修订保留之前的应用、配方和发布列表前缀。未知中心配方引用可在较老中心被跳过，已知的不合规配方拒绝整包。

## 中心接口

- `GET /api/v1/ops/catalog` 保留 `templates` 和 `categories`，追加 `sync`。
- `POST /api/v1/ops/catalog/refresh` 检查配置的官方 GitHub 制品。并发后台和手动请求共享一次读取。
- `POST /api/v1/ops/catalog/import` 直接提交整个目录包 JSON，使用与远端来源相同的签名信任和修订检查。
- `GET /api/v1/ops/overview` 追加 `catalog_sync`，用于已打开页面跟进后台更新。已安装应用的现有 `upgrade` 信息附带候选与阻塞原因。
- 目录预览、安装和升级保留现有 URL 及确认规则。所选发布的配方和镜像来自本次请求捕获的目录。
- 刷新和导入返回 `sync`。签名错误、版本回退、模式不兼容或包超限使用固定错误码。联网请求失败保留最近成功目录和检查状态。

`sync` 包含 `revision`、`source`、`online_enabled`、`checking`，以及可用时的 `checked_at`、`activated_at`、`error`。
