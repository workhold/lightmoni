import {yamlText,containerYAML} from './application-yaml';
export type ResourceKind =
  | "credential"
  | "dns_zone"
  | "acme_account"
  | "certificate"
  | "certificate_target"
  | "application"
  | "cluster"
  | "website";
export type Spec = Record<string, any>;
export type Resource = {
  upgrade?: Spec;
  logo_url?: string;
  logo_revision?: number;
  id: string;
  kind: ResourceKind;
  name: string;
  revision: number;
  spec: Spec;
  status: Spec;
  created_at: string;
  updated_at: string;
};
export type Agent = {
  id: string;
  hostname?: string;
  host_id?: string;
  last_seen?: string;
  capabilities?: unknown;
};
export type Run = {
  id: string;
  resource_id: string;
  resource_revision: number;
  agent_id: string;
  action: string;
  state: string;
  result: Spec;
  created_at: string;
  updated_at: string;
  job_id?: string;
};
export type Machine = { id: string; name: string; address?: string; ssh_address?:string; private_ips?:string[]; public_ips?:string[]; agent_id?: string; agent_status?: string; cluster_id?: string };
export type CatalogTemplate = {
 id:string; name:string; description?:string; description_en?:string; category?:string;
 version:string; versions?:string[]; managed_recommended:boolean; managed_reason?:string;
 homepage?:string; repository?:string; documentation?:string; notes?:string; notes_en?:string; resources?:{cpu:number;memory_mb:number}; deployment_modes?:string[]; architectures?:string[];
 parameters?:{key:string;label:string;label_en?:string;type:string;required?:boolean;default?:unknown;description?:string;description_en?:string;min?:number;max?:number;pattern?:string;format?:string;options?:{value:string;label:string;label_en?:string}[]}[];
 spec?:Spec;
};
export type CatalogSync = {
  revision: number;
  source: 'bundled' | 'online' | 'imported';
  online_enabled: boolean;
  checking: boolean;
  checked_at?: string;
  activated_at?: string;
  error?: string;
};
export type Overview = {
  catalog_sync?: CatalogSync;
  machines?: Machine[];
  resources: Resource[];
  agents: Agent[];
  runs: Run[];
  capabilities?: Spec;
};
export const ACTIONS: Record<ResourceKind, string[]> = {
  credential: ["test"],
  dns_zone: ["sync"],
  acme_account: ["register"],
  certificate: ["issue", "renew", "inspect"],
  certificate_target: ["sync", "inspect", "retry"],
  application: ["deploy", "inspect", "stop", "remove", "logs", "endpoints", "reconcile"],
  cluster: ["inspect"],
  website: ["deploy", "inspect", "disable"],
};
export const KIND_NAMES: Record<ResourceKind, [string, string]> = {
  website: ["网站", "Websites"],
  dns_zone: ["托管域名", "DNS zones"],
  certificate: ["证书", "Certificates"],
  certificate_target: ["同步任务", "Sync tasks"],
  application: ["应用", "Applications"],

  credential: ["云平台凭据", "Cloud credentials"],
  acme_account: ["ACME 账号", "ACME accounts"],
  cluster: ["集群", "Clusters"],
};
export const ACTION_NAMES: Record<string, [string, string]> = {
  test: ["测试凭据", "Test credentials"],
  sync: ["同步", "Synchronize"],
  register: ["注册账号", "Register account"],
  issue: ["签发证书", "Issue certificate"],
  renew: ["续期证书", "Renew certificate"],
  inspect: ["检查状态", "Inspect"],
  retry: ["重试同步", "Retry synchronization"],
  deploy: ["部署", "Deploy"],
  stop: ["停止", "Stop"],
  remove: ["移除容器", "Remove containers"],
  logs: ["读取日志", "Read logs"],
  reconcile: ["调度副本", "Reconcile replicas"],
  endpoints: ["检查服务发现", "Inspect discovery"],
  disable: ["停用网站", "Disable website"],
};
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
export function time(value?: string) {
  return value ? new Date(value).toLocaleString() : "—";
}
export function publishedApplicationRevisions(resource: Resource): number[] {
  return [...new Set(Object.values<Spec>(resource.status?.deployments ?? {})
    .filter(deployment => deployment.enabled && Number(deployment.desired_revision) > 0)
    .map(deployment => Number(deployment.desired_revision)))].sort((a,b) => a-b);
}
export function resourceState(resource: Resource): string {
  const s = resource.status ?? {};
  if (s.__loading) return 'loading';
  if (s.__error) return 'load_error';
  const current = (Array.isArray(s.instances) ? s.instances : []).filter((instance: Spec) => !instance.retired);
  if (resource.kind === "application" && Array.isArray(resource.spec.deployments)) {
    const published = Object.entries<Spec>(s.deployments ?? {}).filter(([, deployment]) => deployment.enabled && Number(deployment.desired_revision) > 0);
    if (published.length) {
      const publishedByCluster = new Map(published);
      const active = current.filter((instance: Spec) => publishedByCluster.has(instance.cluster_id));
      if (active.some((instance: Spec) => instance.state === "unknown" || typeof instance.unresolved_run_id === "string" && instance.unresolved_run_id.trim())) return "unknown";
      if (published.some(([, deployment]) => deployment.last_error) || active.some((instance: Spec) => ["failed", "error"].includes(instance.state))) return "failed";
      if (active.some((instance: Spec) => ["retained", "grace", "protected"].includes(instance.availability) ||
        instance.state === "running" && instance.availability !== "ready" ||
        instance.recovery?.state === "blocked" && (instance.recovery?.code ?? instance.recovery?.error) === "unknown_execution_result") || s.instances_truncated) return "unverified";
      const allApplied = published.every(([, deployment]) => Number(deployment.applied_revision) === Number(deployment.desired_revision));
      if (allApplied && resource.spec.deployment_mode === "managed" && published.every(([clusterID, deployment]) =>
        Number(deployment.desired_revision) === resource.revision &&
        resource.spec.deployments.find((value: Spec) => value.cluster_id === clusterID)?.replicas === 0 &&
        active.filter((instance: Spec) => instance.cluster_id === clusterID).every((instance: Spec) => ["stopped", "removed"].includes(instance.state)))) return "stopped";
      const allTargetsReady = published.every(([clusterID, deployment]) => {
        // The current spec cannot prove the target count for an older published revision.
        if (Number(deployment.desired_revision) !== resource.revision) return false;
        const target = resource.spec.deployments.find((value: Spec) => value.cluster_id === clusterID);
        const machines: string[] = target?.machine_ids ?? [];
        const expected = resource.spec.deployment_mode === "managed" ? Number(target?.replicas) : machines.length;
        const instances = active.filter((instance: Spec) => instance.cluster_id === clusterID);
        const managed = resource.spec.deployment_mode === "managed";
        const targets = managed ? instances.filter((instance: Spec) => {
          const slot = Number(instance.slot);
          return Number.isInteger(slot) && slot >= 0 && slot < expected && String(instance.slot) === String(slot);
        }) : instances;
        const extras = managed ? instances.filter((instance: Spec) => !targets.includes(instance)) : [];
        const counted = managed ? instances.filter((instance: Spec) => !String(instance.slot).startsWith("surge-")).length : expected;
        if (managed && expected === 0) return Number(deployment.instances_total) === counted &&
          Number(deployment.ready_instances) === 0 && instances.every((instance: Spec) => ["stopped", "removed"].includes(instance.state));
        return Number.isInteger(expected) && expected > 0 && targets.length === expected &&
          (!managed || new Set(targets.map((instance: Spec) => Number(instance.slot))).size === expected && extras.every((instance: Spec) => ["stopped", "removed"].includes(instance.state))) &&
          Number(deployment.instances_total) === counted && Number(deployment.ready_instances) === expected &&
          (resource.spec.deployment_mode === "managed" || machines.every(machineID => instances.some((instance: Spec) => instance.machine_id === machineID))) &&
          targets.every((instance: Spec) => instance.state === "running" && instance.healthy === true &&
            instance.availability === "ready" && String(instance.observed_generation) === String(deployment.desired_revision));
      });
      if (allApplied && allTargetsReady) return "running";
      if (published.some(([, deployment]) => Number(deployment.desired_revision) !== resource.revision)) return "unverified";
      return "pending";
    }
    if (Object.keys(s.deployments ?? {}).length) {
      if (s.instances_truncated || current.some((instance: Spec) => !["stopped", "removed"].includes(instance.state))) return "unverified";
      return "stopped";
    }
    if (s.instances_truncated || current.some((instance: Spec) => !["stopped", "removed"].includes(instance.state)) || s.state === "running") return "unverified";
    if (current.length) return "stopped";
  }
  if (s.state) return String(s.state);
  if (s.phase) return String(s.phase);
  if (s.last_error) return "failed";
  const instances = current;
  if (instances.length && instances.every((i: Spec) => i.state === "removed"))
    return "removed";
  if (instances.length && instances.every((i: Spec) => ["stopped", "removed"].includes(i.state)))
    return "stopped";
  if (instances.some((i: Spec) => i.state === "unknown")) return "unknown";
  if (instances.some((i: Spec) => ["failed", "error"].includes(i.state)))
    return "failed";
  if (instances.length)
    return instances.every((i: Spec) => i.healthy || i.state === "running")
      ? "running"
      : "pending";
  if (s.fingerprint_sha256 || s.certificate_version) return "issued";
  if (s.last_synced_at || s.registered || s.records) return "observed";
  return "configured";
}
export const mapRows = (value?: Record<string, unknown>) =>
  Object.entries(value ?? {}).map(([key, value]) => ({
    key,
    value: String(value),
  }));
export function rowsMap(rows?: { key?: string; value?: string }[]) {
  return Object.fromEntries(
    (rows ?? [])
      .filter((row) => row.key?.trim())
      .map((row) => [row.key!.trim(), row.value ?? ""]),
  );
}
const headerText = (value?: Spec) =>
  Object.entries(value ?? {})
    .map(([key, value]) => key + ": " + value)
    .join("\n");
function parseHeaders(text?: string): Spec {
  const result: Spec = {};
  for (const line of (text ?? "").split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon < 1)
      throw Error("Header must use Name: Value / 请求头格式应为 名称: 值");
    const key = line.slice(0, colon).trim();
    if (Object.keys(result).some((k) => k.toLowerCase() === key.toLowerCase()))
      throw Error("Duplicate header / 请求头名称重复");
    result[key] = line.slice(colon + 1).trim();
  }
  return result;
}
export function editorValues(kind: ResourceKind, resource?: Resource) {
  const defaults: Partial<Record<ResourceKind, Spec>> = {
    credential: { provider: "aliyun" },
    dns_zone: {},
    acme_account: { directory_url: "letsencrypt-staging", terms_agreed: false },
    certificate: {
      source: "acme",
      auto_renew: true,
      renew_before_days: 30,
      validity_days: 90,
      domains: [],
    },
    certificate_target: {
      type: "directory",
      enabled: false,
      certificate_file: "fullchain.pem",
      private_key_file: "privkey.pem",
      mode: "0644",
      private_key_mode: "0600",
      product: "cdn",
      provider: "aliyun",
      interpreter: "/bin/sh",
      timeout_ms: 60000,
    },
    application: {
      mode: "container",
      network_mode: "bridge",
      cpu: 1,
      memory_mb: 512,
      source: { type: "custom" },
      deployment_mode: "manual",
      role: "generic",
      heartbeat_grace_minutes: 5,
      deployments: [{machine_ids: [], replicas: 1, min_available_percent: 60, cpu: 1, memory_mb: 512}],
      stateful: false,
      health: {},
      ports: [],
      mounts: [],
    },
    cluster: { machine_ids: [], port_start: 20000, port_end: 29999, nodes: [] },
    website: {
      routing_mode:"manual",
      dns_record_mode:"cname",
      cluster_policies:[],
      cluster_ids: [],
      bindings: [{ domains: [], https: false, dns_enabled: false, locations: [] }],
      mode: "proxy",
      https: false,
      dns_enabled: false,
      nginx: {
        body_size_mb: 20,
        keepalive_seconds: 75,
        gzip: false,
        gzip_level: 5,
        access_log: true,
        error_log_level: "warn",
        http2: false,
        redirect_https: false,
        tls_protocols: ["TLSv1.2", "TLSv1.3"],
        index: ["index.html"],
        spa_fallback: false,
        autoindex: false,
        expires_seconds: 0,
      },
    },
  };
  const spec = { ...defaults[kind], ...resource?.spec };
  if (kind === "certificate") spec.domain = spec.domains?.length === 1 ? spec.domains[0] : "";
  if (kind === "certificate_target") spec.target_scope = spec.cluster_id ? "cluster" : "machine";
  if (kind === "application" && !spec.deployments?.length && spec.cluster_id) spec.deployments = [{cluster_id:spec.cluster_id,machine_ids:spec.machine_ids??[],replicas:spec.replicas??1,cpu:spec.cpu??1,memory_mb:spec.memory_mb??512}];
  if (kind === "website" && !spec.cluster_ids?.length && spec.cluster_id) spec.cluster_ids = [spec.cluster_id];
  spec.env_rows = mapRows(spec.environment ?? spec.env);
  spec.file_rows = mapRows(spec.static_files);
  spec.public_address_rows = mapRows(spec.public_addresses);
  spec.command_rows = (spec.command ?? []).map((value: string) => ({ value }));
  spec.upstream_rows = (spec.upstreams ?? []).map((value: string) => ({
    value,
  }));
  if (kind === "website") {
    // Opening a legacy address-mode website migrates its next saved revision to CNAME.
    spec.dns_record_mode = "cname";
    spec.domain_routes = domainRouteValues(spec);
    spec.nginx = { ...spec.nginx, response_headers_text: headerText(spec.nginx?.response_headers) };
    spec.bindings = (spec.bindings ?? []).map((binding: Spec) => ({ ...binding, locations: (binding.locations ?? []).map((r: Spec) => ({ ...r,
      upstreams: (r.upstreams ?? []).map((u: any) => typeof u === "string" ? { url: u, weight: 1 } : u),
      request_headers_text: headerText(r.request_headers), response_headers_text: headerText(r.response_headers),
    })) }));
  }
  spec.mounts = (spec.mounts ?? []).map((mount: Spec) => ({
    ...mount,
    file_rows: mapRows(mount.files),
  }));
  if (typeof spec.compose === "object")
    spec.compose = yamlText(spec.compose);
  if(kind==='application'){spec.configuration_mode=spec.mode==='compose'?'yaml':spec.configuration_mode??'form';if(spec.mode==='container')spec.configuration_yaml=containerYAML(spec);}
  return { name: resource?.name ?? "", spec };
}
export function websiteDomainClusters(spec:Spec,domain:string,available:string[]):string[]{
  const selected=spec.domain_routes?.find((r:Spec)=>r.domain===domain)?.cluster_ids;
  return selected===undefined?available:available.filter(id=>selected.includes(id));
}
export function websiteDomainPolicy(spec:Spec,domain:string,clusterId:string):Spec{
  return {cluster_id:clusterId,enabled:true,weight:1,default:true,lines:[],...spec.cluster_policies?.find((p:Spec)=>p.cluster_id===clusterId),...spec.domain_routes?.find((r:Spec)=>r.domain===domain)?.cluster_policies?.find((p:Spec)=>p.cluster_id===clusterId)};
}
export function domainRouteValues(spec:Spec):Spec[]{
  return [...new Set<string>((spec.bindings??[]).flatMap((b:Spec)=>b.domains??[]))].map(domain=>{const row=spec.domain_routes?.find((r:Spec)=>r.domain===domain)??{domain};return {...row,custom_policy:row.cluster_policies!==undefined}});
}
export function serializeDomainRoutes(rows:Spec[]=[],membershipSpec?:Spec):Spec[]{
  return rows.map(row=>{
    // Traffic-only forms do not register cluster assignment inputs. Keep the
    // saved membership instead of silently widening it to follow-all.
    const ids=membershipSpec?membershipSpec.domain_routes?.find((r:Spec)=>r.domain===row.domain)?.cluster_ids:row.cluster_ids;
    return {domain:row.domain,...(ids!==undefined?{cluster_ids:ids}:{}),...(row.custom_policy?{cluster_policies:row.cluster_policies??[]}: {})};
  });
}
export function serializeSpec(kind: ResourceKind, values: Spec): Spec {
  const spec = { ...values };
  if (kind === "certificate") {
    if (typeof spec.domain === "string" && spec.domain.trim()) spec.domains = [spec.domain.trim()];
    delete spec.domain;
  }
  if (kind === "application") {
    spec.environment = rowsMap(spec.env_rows);
    spec.command = (spec.command_rows ?? [])
      .map((r: Spec) => r.value)
      .filter(Boolean);
    spec.mounts = (spec.mounts ?? []).map((m: Spec) => {
      const mount: Spec = { ...m, files: rowsMap(m.file_rows) };
      delete mount.file_rows;
      return mount;
    });

    if (spec.network_mode !== "bridge") delete spec.networks;
    if (spec.mode === "compose") {
      delete spec.image;
      delete spec.command;
      delete spec.environment;
      delete spec.networks;
      delete spec.network_mode;
      // Compose YAML is parsed and validated by the controller.
    } else delete spec.compose;
  }
  if (kind === "website") {
    spec.domain_routes = serializeDomainRoutes(spec.domain_routes);
    spec.static_files = rowsMap(spec.file_rows);
    spec.nginx = { ...spec.nginx, response_headers: parseHeaders(spec.nginx?.response_headers_text) };
    delete spec.nginx.response_headers_text;
    spec.bindings = (spec.bindings ?? []).map((binding: Spec) => {
      const result: Spec = { ...binding, locations: (binding.locations ?? []).map((r: Spec) => {
        const route: Spec = { ...r, request_headers: parseHeaders(r.request_headers_text), response_headers: parseHeaders(r.response_headers_text) };
        delete route.request_headers_text; delete route.response_headers_text;
        route.cluster_targets = (route.action === "return" ? [] : route.cluster_targets ?? []).map((target: Spec) => {
          const value = { ...target };
          if (value.target === "application") delete value.upstreams;
          else { delete value.application_id; delete value.port_name; }
          return value;
        });
        for (const key of ["application_id", "port_name", "upstreams", "target", "service_id"]) delete route[key];
        return route;
      }) };
      if (!result.https) delete result.certificate_id;
      if (!result.dns_enabled) delete result.dns_zone_id;
      return result;
    });
    if (spec.mode !== "static") delete spec.static_files;
    for (const key of ["domains", "https", "dns_enabled", "certificate_id", "dns_zone_id", "gateway_group_id", "service_id", "locations", "upstreams", "cluster_id", "openresty_application_id"]) delete spec[key];
  }
  if (kind === "application") {
    spec.deployments = (spec.deployments ?? []).map((deployment: Spec) => {
      const result = { ...deployment };
      if (spec.deployment_mode === "managed") delete result.machine_ids;
      else delete result.replicas;
      return result;
    });
    for (const key of ["cluster_id", "machine_ids", "replicas", "cpu", "memory_mb", "stateful_acknowledged"]) delete spec[key];
    if (!spec.service_name) delete spec.service_name;
    if (!spec.health?.type || !spec.health?.port_name) delete spec.health;
  }
  if (kind === "certificate_target") {
    spec.env = rowsMap(spec.env_rows);
    const fields: Record<string, string[]> = {
      directory: [
        "agent_id",
        "cluster_id",
        "path",
        "certificate_file",
        "private_key_file",
        "mode",
        "private_key_mode",
        "owner",
        "group",
      ],
      cloud: ["provider", "credential_id", "product", "domains"],
      hook: [
        "agent_id",
        "script",
        "interpreter",
        "timeout_ms",
        "env",
        "clear_env",
      ],
    };
    for (const field of Object.values(fields).flat())
      if (!fields[spec.type]?.includes(field)) delete spec[field];
    if (spec.type === "directory") {
      if (spec.target_scope === "cluster") delete spec.agent_id;
      else delete spec.cluster_id;
    }
    delete spec.target_scope;
  }
  if (kind === "certificate") {
    if (spec.source !== "acme") {
      delete spec.acme_account_id;
      delete spec.dns_zone_ids;
    }
    if (spec.source === "uploaded") spec.auto_renew = false;
  }
  for (const key of Object.keys(spec))
    if (
      key.endsWith("_rows") ||
      key.startsWith("has_") ||
      spec[key] === undefined ||
      spec[key] === ""
    )
      delete spec[key];
  return spec;
}

export function filterApplicationsByState(applications:Resource[],filter:string):Resource[]{
 return applications.filter(r=>{
  const state=resourceState(r);
  return filter==='all'||['loading','load_error'].includes(state)||(filter==='failed'?['failed','degraded','error','unknown'].includes(state):filter==='pending'?['pending','queued'].includes(state):state===filter);
 });
}
