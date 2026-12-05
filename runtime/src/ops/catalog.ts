import { fail } from "../shared/http.js";
import {registryTemplateSpec} from './registry-runtime.js';
import { buildCatalogDefinition, extendedCatalog, extendedInstallation } from "./catalog/index.js";
import { compose, define, port, volume, type CatalogDefinition, type CatalogTemplate } from "./catalog/types.js";
import type { CatalogApp, CatalogRelease } from "./appstore-package.js";
import { hostPortOverrides } from './application-ports.js';
import {catalogLinks} from './catalog/links.js';

type Input = Record<string, any>;
export const applicationCatalog: CatalogTemplate[] = [
  {id:'registry',name:'Docker Registry',description:'独立持久数据的私有镜像仓库；系统镜像缓存请从私有镜像管理安装。',category:'devops',version:'3.0.0',versions:['3.0.0'],managed_recommended:false,managed_reason:'本地仓库数据不会自动跨机迁移，建议明确指定机器。',parameters:[],spec:{...registryTemplateSpec(),compose:{services:{registry:registryTemplateSpec().compose.services.registry}},ports:registryTemplateSpec().ports.slice(0,1),mounts:registryTemplateSpec().mounts.slice(0,1)}},
  {
    id: "mysql",
    name: "MySQL",
    description: "独立数据目录的 MySQL 数据库，多套安装互不共享数据。",
    category: "database",
    version: "8.4",
    versions: ["8.4"],
    managed_recommended: false,
    managed_reason:
      "依赖本机持久数据；副本调度不会建立数据库复制或搬迁数据，建议手动模式。",
    parameters: [
      { key: "password", label: "Root 密码", type: "password", required: true },
      { key: "database", label: "数据库", type: "string", default: "app" },
      { key: "user", label: "应用用户", type: "string", default: "lightmoni" },
      {
        key: "user_password",
        label: "应用用户密码",
        type: "password",
        required: true,
      },
    ],
    spec: {
      mode: "compose",
      stateful: true,
      ports: [
        {
          name: "mysql",
          container_port: 3306,
          host_port: 0,
          protocol: "tcp",
          app_protocol: "tcp",
          service: "mysql",
        },
      ],
      compose: {
        services: {
          mysql: {
            image: "mysql:8.4",
            environment: {
              MYSQL_ROOT_PASSWORD: "[secret:password]",
              MYSQL_DATABASE: "app",
              MYSQL_USER: "lightmoni",
              MYSQL_PASSWORD: "[secret:user_password]",
            },
          },
        },
      },
      mounts: [{ type: "data", service: "mysql", target: "/var/lib/mysql" }],
    },
  },
  {
    id: "openresty",
    name: "OpenResty",
    description:
      "全局共享的网站入口，可部署到多个集群，监听 80/443。",
    category: "web",
    version: "1.27.1.2-0-alpine",
    versions: ["1.27.1.2-0-alpine"],
    managed_recommended: true,
    managed_reason:
      "无状态入口支持托管：固定监听 80/443，冲突节点跳过，换机验证成功后更新集群入口域名解析。",
    parameters: [],
    spec: {
      mode: "container",
      role: "openresty",
      network_mode: "host",
      image: "openresty/openresty:1.27.1.2-0-alpine",
      ports: [
        {
          name: "http",
          container_port: 80,
          host_port: 80,
          protocol: "tcp",
          app_protocol: "http",
        },
        {
          name: "https",
          container_port: 443,
          host_port: 443,
          protocol: "tcp",
          app_protocol: "https",
        },
      ],
      mounts: [],
    },
  },
  {
    id: "redis",
    name: "Redis",
    description: "可独立安装多套 Redis，默认启用 AOF 并保留本机数据。",
    category: "middleware",
    version: "7.4-alpine",
    versions: ["7.4-alpine"],
    managed_recommended: false,
    managed_reason:
      "默认启用本机持久化；故障调度不会复制数据或建立 Redis 主从。",
    parameters: [
      { key: "password", label: "访问密码", type: "password", required: true },
    ],
    spec: {
      mode: "container",
      stateful: true,
      image: "redis:7.4-alpine",
      command: [
        "sh",
        "-c",
        'exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD"',
      ],
      environment: { REDIS_PASSWORD: "[secret:password]" },
      ports: [
        {
          name: "redis",
          container_port: 6379,
          host_port: 0,
          protocol: "tcp",
          app_protocol: "tcp",
        },
      ],
      mounts: [{ type: "data", target: "/data" }],
    },
  },
  ...extendedCatalog,
];
for(const template of applicationCatalog){const links=catalogLinks[template.id];if(links){template.documentation=links.documentation??template.homepage;template.homepage=links.homepage;template.repository=links.repository;}}
export interface CatalogEntry {
  template: CatalogTemplate;
  definition?: CatalogDefinition;
  releases?: readonly CatalogRelease[];
  builtinVersion?: string;
}
export interface CatalogView {
  templates: CatalogTemplate[];
  entry: (id: string) => CatalogEntry | undefined;
}

export function applicationImages(spec: Input): Record<string, string> {
  return spec.mode === "container" ? { app: spec.image } : Object.fromEntries(
    Object.entries<Input>(spec.compose?.services ?? {}).map(([name, service]) => [name, service.image]),
  );
}

export function setApplicationImages(spec: Input, images: Record<string, string>) {
  if (spec.mode === "container") spec.image = images.app;
  else for (const [name, image] of Object.entries(images)) spec.compose.services[name].image = image;
}

function catalogView(entries: Map<string, CatalogEntry>): CatalogView {
  return { templates: Array.from(entries.values(), (entry) => entry.template), entry: (id) => entries.get(id) };
}
const builtinEntries = new Map(applicationCatalog.map((template) => [template.id, { template, builtinVersion: template.version }]));
export const builtinCatalog = catalogView(builtinEntries);

export function createCatalogView(apps: CatalogApp[]) {
  const entries = new Map<string, CatalogEntry>(builtinEntries);
  for (const app of apps) {
    const builtin = builtinEntries.get(app.id);
    const latest = app.releases[app.releases.length - 1];
    const versions = app.releases.map((entry) => entry.version).reverse();
    if (builtin) {
      const spec = structuredClone(builtin.template.spec);
      const names = Object.keys(applicationImages(spec));
      if (app.recipe || names.length !== Object.keys(latest.images).length ||
          !names.every((name) => Object.hasOwn(latest.images, name)))
        fail(400, "incompatible_catalog_template");
      // A newer platform build may bring its own newer builtin. Prefer it
      // until the independent catalog explicitly carries that baseline.
      if (!versions.includes(builtin.template.version)) continue;
      const builtinRelease = app.releases.find((entry) => entry.version === builtin.template.version)!;
      const builtinImages = applicationImages(spec);
      if (names.some((name) => builtinImages[name] !== builtinRelease.images[name]))
        fail(400, "incompatible_catalog_template");
      setApplicationImages(spec, latest.images);
      entries.set(app.id, {
        ...builtin,
        template: { ...builtin.template, version: latest.version, versions, spec },
        releases: app.releases,
      });
    } else if (app.recipe) {
      const { services, ports, parameters = [], ...metadata } = app.recipe;
      const definition = define({
        ...metadata,
        id: app.id,
        version: latest.version,
        versions,
        parameters,
        deployment_modes: Object.values(services).some((service) => service.volumes?.length)
          ? ["manual"] : ["manual", "managed"],
      }, (values) => compose(
        Object.fromEntries(Object.entries(services).map(([name, service]) => [name, {
          image: latest.images[name],
          environment: Object.fromEntries(Object.entries(service.environment ?? {}).map(([key, value]) =>
            [key, typeof value === "string" ? value : String(values[value.parameter] ?? "")])),
          volumes: service.volumes?.map(({name, target}) => volume(name, target)),
        }])),
        ports.map((mapping) => port(mapping.name, mapping.container_port, mapping.service, mapping.app_protocol, mapping.protocol)),
      ));
      entries.set(app.id, { template: definition.template, definition, releases: app.releases });
    }
  }
  return catalogView(entries);
}

export function catalogTemplate(id: string, catalog = builtinCatalog) {
  const entry = catalog.entry(id);
  if (!entry) fail(404, "application_template_not_found");
  return entry.template;
}

export function catalogInstallation(id: string, input: Input, preview = false, catalog = builtinCatalog) {
  const template = catalogTemplate(id, catalog);
  const entry = catalog.entry(id)!;
  const p = input.parameters ?? {};
  if (!p || typeof p !== "object" || Array.isArray(p))
    fail(400, "invalid_catalog_parameters");
  if (Object.keys(p).some(key => !template.parameters.some(parameter => parameter.key === key)))
    fail(400, "invalid_catalog_parameter");
  const version = input.version ?? template.version;
  if (!template.versions.includes(version))
    fail(400, "unsupported_template_version");
  const extended = entry.definition
    ? buildCatalogDefinition(entry.definition, input, preview)
    : extendedInstallation(id, input, preview);
  for (const parameter of extended ? [] : template.parameters)
    if (
      parameter.required &&
      (typeof p[parameter.key] !== "string" ||
        !p[parameter.key] ||
        p[parameter.key].length > 4096)
    )
      fail(400, "catalog_parameter_required");
  const spec: Input = extended ?? structuredClone(template.spec);
  const released = entry.releases?.find((release) => release.version === version);
  if (released) setApplicationImages(spec, released.images);
  if (id === "mysql") {
    const database = p.database ?? "app",
      user = p.user ?? "lightmoni";
    if (
      !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(database) ||
      !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(user) ||
      user === "root"
    )
      fail(400, "invalid_database_identity");
    const service: Input = spec.compose.services.mysql;
    service.environment = {
      MYSQL_ROOT_PASSWORD: p.password,
      MYSQL_DATABASE: database,
      MYSQL_USER: user,
      MYSQL_PASSWORD: p.user_password,
    };
    service.restart = "unless-stopped";
    service.healthcheck = {
      test: [
        "CMD-SHELL",
        "MYSQL_PWD=\"$MYSQL_ROOT_PASSWORD\" mysql -h127.0.0.1 -uroot --execute 'SELECT 1' >/dev/null 2>&1",
      ],
      interval: "2s",
      timeout: "3s",
      retries: 45,
      start_period: "5s",
    };
  }
  if (id === "redis") spec.environment.REDIS_PASSWORD = p.password;
  if (!extended && spec.ports.length && id !== 'openresty')
    spec.ports[0].host_port = 0;
  const overrides=hostPortOverrides(input.host_ports,spec.ports);
  if(id==='openresty'&&(overrides&&Object.keys(overrides).some(name=>overrides[name]!==spec.ports.find((p:Input)=>p.name===name)?.host_port)||input.listen_ip!==undefined))fail(400,'openresty_fixed_host_ports');
  if(input.listen_ip!==undefined&&!['0.0.0.0','127.0.0.1'].includes(input.listen_ip))fail(400,'invalid_listen_ip');
  spec.ports=spec.ports.map((port:Input)=>({...port,...(overrides&&Object.hasOwn(overrides,port.name)?{host_port:overrides[port.name]}:{}),...(input.listen_ip!==undefined?{host_ip:input.listen_ip}:{})}));
  return {
    template,
    name: input.name ?? template.name,
    spec: {
      ...spec,
      service_name: input.service_name,
      source: {
        type: "store",
        template_id: template.id,
        template_version: version,
      },
      role: id === "openresty" ? "openresty" : "generic",
      deployment_mode: input.deployment_mode ?? "manual",
      heartbeat_grace_minutes: input.heartbeat_grace_minutes,
      deployments: input.deployments ?? [],
      stateful: extended ? Boolean(spec.stateful) : id !== "openresty",
    },
  };
}

const categories = [
  {id:'database',name:'数据库',name_en:'Databases'},
  {id:'middleware',name:'中间件',name_en:'Middleware'},
  {id:'devops',name:'DevOps',name_en:'DevOps'},
  {id:'ai',name:'AI 项目',name_en:'AI projects'},
  {id:'tools',name:'工具',name_en:'Tools'},
  {id:'web',name:'网站与网关',name_en:'Web & gateways'},
  {id:'search',name:'搜索服务',name_en:'Search services'},
  {id:'storage',name:'云存储',name_en:'Cloud storage'},
];

export function catalogCategories(templates: CatalogTemplate[]) {
  return categories.map((category) => ({
    ...category,
    count: templates.filter((template) => template.category === category.id).length,
  }));
}
export const applicationCategories = catalogCategories(applicationCatalog);
