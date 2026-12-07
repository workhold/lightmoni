import { useEffect, useState } from "react";
import { Alert, Button, Form, Input, Select, Space, Switch } from "../../shared/ui";
import { api } from "../../shared/api";
import { useI18n } from "../../shared/i18n";
import { errorText } from "./model";

type Rule =
  | { source: string | string[]; action: "direct" }
  | { source: string | string[]; target: string; allow_upstream: boolean };
type Settings = { revision: number; rules: Rule[] };
type Scope = "single" | "batch" | "all";
type RuleDraft = {
  scope: Scope;
  action: "proxy" | "direct";
  source?: string;
  target?: string;
  allow_upstream?: boolean;
};
type RuleForm = { rules: RuleDraft[] };

const splitSources = (value: string) => value.split(/[\s,，]+/).filter(Boolean);
const registryHost = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/i;

function ruleDraft(rule: Rule): RuleDraft {
  const scope = Array.isArray(rule.source) ? "batch" : rule.source === "*" ? "all" : "single";
  return {
    scope,
    source: Array.isArray(rule.source) ? rule.source.join("\n") : scope === "all" ? "" : rule.source,
    ...("action" in rule
      ? { action: "direct" }
      : { action: "proxy", target: rule.target, allow_upstream: rule.allow_upstream }),
  };
}

function settingsRule(rule: RuleDraft): Rule {
  const entered = (rule.source ?? "").trim().toLowerCase();
  const source = rule.scope === "batch" ? splitSources(entered) : rule.scope === "all" ? "*" : entered;
  return rule.action === "direct"
    ? { source, action: "direct" }
    : { source, target: rule.target?.trim() ?? "", allow_upstream: rule.allow_upstream === true };
}

function RouteFields({ index }: { index: number }) {
  const { t } = useI18n();
  return (
    <Form.Item noStyle shouldUpdate={(previous: RuleForm, next: RuleForm) =>
      previous.rules?.[index]?.scope !== next.rules?.[index]?.scope ||
      previous.rules?.[index]?.action !== next.rules?.[index]?.action
    }>
      {({ getFieldValue }) => {
        const scope = getFieldValue(["rules", index, "scope"]) as Scope;
        const batch = scope === "batch";
        const proxy = getFieldValue(["rules", index, "action"]) === "proxy";
        const sourceLabel = batch ? t("批量来源仓库", "Source registries") : t("来源仓库", "Source registry");
        const proxyLabel = t("代理仓库 / 路径前缀", "Proxy registry / path prefix");
        const fallbackLabel = t("代理失败后允许回源", "Allow origin fallback");
        return (
          <>
            {scope !== "all" && (
              <Form.Item
                name={[index, "source"]}
                label={sourceLabel}
                extra={batch && t("可用换行、逗号或空格分隔，最多 50 个仓库。", "Separate up to 50 registries with newlines, commas, or spaces.")}
                rules={[
                  { required: true, whitespace: true, message: t("请输入来源仓库", "Enter the source registry") },
                  { validator: async (_, value?: string) => {
                    if (!value?.trim()) return;
                    const sources = batch ? splitSources(value) : [value.trim()];
                    if (sources.length < 1 || sources.length > 50 || sources.some(source => !registryHost.test(source))) {
                      throw new Error(t("请输入有效的仓库地址，可包含端口。", "Enter valid registry hostnames, optionally with a port."));
                    }
                  } },
                ]}
              >
                {batch ? (
                  <Input.TextArea aria-label={sourceLabel} autoSize={{ minRows: 2, maxRows: 6 }} placeholder={"quay.io\nregistry.k8s.io"} spellCheck={false} />
                ) : (
                  <Input aria-label={sourceLabel} placeholder="docker.io" spellCheck={false} />
                )}
              </Form.Item>
            )}
            {proxy && (
              <>
                <Form.Item
                  name={[index, "target"]}
                  label={proxyLabel}
                  extra={scope !== "single" && t("转发路径会带上来源仓库，例如 /ghcr.io/team/app。", "The proxy path includes the source registry, for example /ghcr.io/team/app.")}
                  rules={[
                    { required: true, message: t("请输入代理地址", "Enter the proxy address") },
                    { pattern: /^https:\/\/[^/\s][^\s\\?#@%]*$/, message: t("请填写 HTTPS 仓库地址", "Enter an HTTPS registry address") },
                  ]}
                >
                  <Input aria-label={proxyLabel} placeholder="https://mirror.example.com" spellCheck={false} />
                </Form.Item>
                <Form.Item name={[index, "allow_upstream"]} label={fallbackLabel} valuePropName="checked">
                  <Switch aria-label={fallbackLabel} />
                </Form.Item>
              </>
            )}
          </>
        );
      }}
    </Form.Item>
  );
}

export default function ImageSourcesPanel() {
  const { t } = useI18n();
  const [form] = Form.useForm<RuleForm>();
  const [revision, setRevision] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  function showSettings(settings: Settings) {
    form.setFieldsValue({ rules: settings.rules.map(ruleDraft) });
    setRevision(settings.revision);
  }

  const load = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      showSettings(await api<Settings>("/ops/image-sources"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const save = async (values: RuleForm) => {
    if (revision === undefined || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api<Settings>("/ops/image-sources", {
        method: "PUT",
        body: JSON.stringify({ revision, rules: (values.rules ?? []).map(settingsRule) }),
      });
      showSettings(next);
      setNotice(t("已保存，下次部署或重试时生效。", "Saved. The rules apply on the next deployment or retry."));
    } catch (e) {
      const code = errorText(e).toLowerCase();
      setError(
        code === "image_sources_revision_conflict"
          ? t(
              "配置已被其他人更新，输入已保留。重新载入会替换当前编辑内容。",
              "Settings changed elsewhere. Your input is retained. Reload to replace your edits.",
            )
          : code === "invalid_image_sources"
            ? t(
                "请检查组内仓库是否重复，代理是否为 HTTPS 地址并指向不同的仓库。",
                "Check for repeated registries within a group and use an HTTPS proxy at a different registry.",
              )
            : errorText(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const scopeLabel = t("匹配范围", "Match scope");
  const actionLabel = t("处理方式", "Route");
  const saveLabel = t("保存镜像代理", "Save image proxies");
  const heading = t("镜像来源代理", "Image source proxies");
  return (
    <section className="lm-surface lm-image-source-panel" aria-label={heading}>
      <h3>{heading}</h3>
      <p className="lm-ops-note">
        {t(
          "规则从上到下匹配，首条命中生效。把例外放在「全部来源」规则上方。镜像准备优先使用本机镜像及已配置的集群缓存。",
          "Rules run from top to bottom. The first match wins. Place exceptions above the All sources rule. Local images and configured cluster caches take priority.",
        )}
      </p>
      {error && <Alert type="error" showIcon title={error} />}
      {notice && <Alert type="success" showIcon title={notice} />}
      <Form<RuleForm> form={form} layout="vertical" disabled={busy} onFinish={save}>
        <Form.List name="rules">
          {(fields, { add, remove, move }) => (
            <div className="lm-ops-repeater">
              {!fields.length && revision !== undefined && (
                <p className="lm-ops-note">{t("暂无规则，使用原镜像来源。", "With an empty list, images use their original sources.")}</p>
              )}
              {fields.map((field, index) => {
                const name = t(`规则 ${index + 1}`, `Rule ${index + 1}`);
                return (
                  <div className="lm-ops-mount" key={field.key} role="group" aria-label={name}>
                    <div className="lm-ops-subheading lm-image-source-rule-heading">
                      <strong>{name}</strong>
                      <Space wrap>
                        <Button disabled={busy || index === 0} onClick={() => move(index, index - 1)}>
                          {t("上移规则", "Move rule up")}
                        </Button>
                        <Button disabled={busy || index === fields.length - 1} onClick={() => move(index, index + 1)}>
                          {t("下移规则", "Move rule down")}
                        </Button>
                        <Button danger onClick={() => remove(index)}>
                          {t("移除此规则", "Remove rule")}
                        </Button>
                      </Space>
                    </div>
                    <div className="lm-ops-grid">
                      <Form.Item name={[field.name, "scope"]} label={scopeLabel} rules={[{ required: true }]}>
                        <Select aria-label={scopeLabel} options={[
                          { value: "single", label: t("单个来源", "Single source") },
                          { value: "batch", label: t("批量来源", "Multiple sources") },
                          { value: "all", label: t("全部来源", "All sources") },
                        ]} />
                      </Form.Item>
                      <Form.Item name={[field.name, "action"]} label={actionLabel} rules={[{ required: true }]}>
                        <Select aria-label={actionLabel} options={[
                          { value: "proxy", label: t("使用代理", "Use proxy") },
                          { value: "direct", label: t("直连", "Direct") },
                        ]} />
                      </Form.Item>
                      <RouteFields index={field.name} />
                    </div>
                  </div>
                );
              })}
              <Button disabled={busy || revision === undefined || fields.length >= 20} onClick={() => add({ scope: "single", action: "proxy" })}>
                {t("添加代理规则", "Add routing rule")}
              </Button>
            </div>
          )}
        </Form.List>
        <Space wrap>
          <Button type="primary" htmlType="submit" aria-label={saveLabel} loading={busy} disabled={busy || revision === undefined}>
            {saveLabel}
          </Button>
          <Button onClick={() => void load()}>{t("重新载入代理配置", "Reload proxy settings")}</Button>
        </Space>
      </Form>
    </section>
  );
}
