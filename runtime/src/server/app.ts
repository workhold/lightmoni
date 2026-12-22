import { registerReconciliation } from "../reconciliation/index.js";
import { registerAgentConfiguration } from "../reconciliation/agent-config.js";
import { initializeCenterSchema } from './schema.js';
import { connectManagedExecutorJobs } from "./managed-executor-jobs.js";
import { connectExecutorObservations } from './executor-observation.js';
import { registerCenterSSHDispatch } from './center-ssh-dispatch.js';
import { SystemLogs } from "./system-logs.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createReadStream } from "node:fs";
import { fileSize, selectAsset } from "./static-assets.js";
import { resolve, join, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { DB } from "../shared/sqlite.js";
import { ClickHouse } from "../shared/clickhouse.js";
import { Router } from "../shared/http.js";
import { hash } from "../shared/crypto.js";
import { stringifyJSON } from "../shared/json.js";
import type { Dependencies, Module } from "../shared/types.js";
import { Auth } from "./auth.js";
import { Catalog } from "./catalog.js";
import { Executor } from "./query.js";
import { Ingest } from "./ingest.js";
import { RuntimeMonitor } from "./monitor.js";
import { registerSettings } from "./settings.js";
import { registerInstall } from "./install.js";
import { registerTemplates } from "./templates.js";
import { registerCore } from "./core.js";
import { registerNodes } from "./nodes.js";
import { registerAgentCredentials } from "./agent-credentials.js";
import { registerMachineTerminal } from "./machine-terminal.js";
import { registerMachineFiles } from "./machine-files.js";
import { registerManagedMachines } from "./managed-machines.js";
import { registerServiceDeployments } from "./service-deployments.js";
import { registerAgentJobs } from "./agent-jobs.js";
import { registerTaskCenter } from "./task-center.js";
import { registerPrivilegedExecutors } from "./privileged-executors.js";
import { registerOperations } from "./operations.js";
import { registerOperationsPlatform } from "../ops/index.js";
import { registerOperationSchedules } from "./operation-schedules.js";
import { websiteDefinition } from "../operations/websites.js";
import { certificateDefinition } from "../operations/certificates.js";
import { composeDefinition } from "../operations/containers.js";
import { backupDefinition } from "../operations/backups.js";
import { ReleaseArtifactStore } from "../deployment/artifact-store.js";
import { registerAssistant } from "../assistant/index.js";
import { platformOperations } from "../assistant/platform-operations.js";
import { PlatformPlans } from "../assistant/platform-actions.js";
import { registerDashboards } from "../domains/dashboards.js";
import { registerLogs } from "../domains/logs.js";
import { registerAlerts } from "../domains/alerts.js";
import { AlertCapabilities } from "../domains/alert-capabilities.js";
import { CapabilityDispatcher, registerCapabilities } from "../capabilities/index.js";
import { CapabilityAccess } from "../capabilities/access.js";
import { TelemetryService } from "../domains/telemetry.js";
import { AlertProposalService } from "../assistant/alert-proposals.js";
import { LogReadService } from "../domains/log-read.js";
import { TraceReadService } from "../domains/trace-read.js";
import { ExecutionGrantRegistry } from "../capabilities/execution-grants.js";
import { DashboardReadService } from "../domains/dashboard-read.js";
import { InstrumentationService } from "../assistant/instrumentation.js";
import { Store as AssistantUsageStore } from "../assistant/usage.js";
import { McpAccess, registerMcpAccess, registerMcpServiceAccounts, isMcpExternalURL } from "../mcp/access.js";
import { registerMcpTransport } from "../mcp/transport.js";
export interface Config {
  dataDir: string;
  chURL: string;
  chUser: string;
  chPassword: string;
  externalURL: string;
  publicDir?: string;
  downloadsDir?: string;
  monitor?: boolean;
  trustedProxies?: string[];
}
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".ttf": "font/ttf",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};
export async function createApp(cfg: Config) {
  const db = new DB(join(cfg.dataDir, "lightmoni.db")),
    modules: Module[] = [];
  let monitor: RuntimeMonitor | undefined;
  let systemLogs: SystemLogs | undefined;
  const logger = {
    info: (...args: any[]) => {
      console.info(...args);
      systemLogs?.record("info", String(args[0] ?? ""));
    },
    warn: (...args: any[]) => {
      console.warn(...args);
      systemLogs?.record("warn", String(args[0] ?? ""));
    },
    error: (...args: any[]) => {
      console.error(...args);
      systemLogs?.record("error", String(args[0] ?? ""));
    },
  };
  const router = new Router(() => logger.error("HTTP request failed"));
  router.externalURL = cfg.externalURL;
  try {
    initializeCenterSchema(db);
    const auth = new Auth(db, cfg.dataDir, cfg.externalURL, router);
    router.auth = auth;
    auth.register();
    const ch = new ClickHouse(cfg.chURL, cfg.chUser, cfg.chPassword, "");
    await ch.exec("CREATE DATABASE IF NOT EXISTS lightmoni");
    ch.database = "lightmoni";
    const readerPassword = hash(auth.master),
      reader = new ClickHouse(cfg.chURL, "lightmoni_reader", readerPassword);
    await ch.exec(
      "CREATE USER IF NOT EXISTS lightmoni_reader IDENTIFIED WITH sha256_password BY '" +
        readerPassword +
        "'",
    );
    // Re-assert the derived password on every startup: CREATE IF NOT EXISTS
    // alone leaves a stale password behind after ClickHouse state drifts (for
    // example a restored data directory with a fresh master key), and queries
    // would then fail with 403 even though ingestion still works.
    await ch.exec(
      "ALTER USER lightmoni_reader IDENTIFIED WITH sha256_password BY '" +
        readerPassword +
        "'",
    );
    await ch.exec("ALTER USER lightmoni_reader SETTINGS readonly=2");
    const cat = new Catalog(db, ch, reader);
    // Table grants were only issued while each table was registered; re-issue
    // them for known tables so a drifted or restored ClickHouse user heals too.
    for (const table of await cat.list()) {
      try {
        await ch.exec(
          "GRANT SELECT ON lightmoni." + table.name + " TO lightmoni_reader",
        );
      } catch {
        // The ClickHouse table may be gone while its catalog row remains;
        // re-registration grants again when the table returns.
      }
    }
    const executor = new Executor(reader, cat),
      deps: Dependencies = {
        db,
        router,
        auth,
        cat,
        ch,
        reader,
        query: executor.execute.bind(executor),
        referencedTables: executor.referencedTables.bind(executor),
        externalURL: cfg.externalURL,
        encrypt: auth.encrypt,
        decrypt: auth.decrypt,
        now: () => new Date(),
        logger,
      };
    const agentCredentials = registerAgentCredentials(deps);
    // Agent jobs are registered before service deployments so an approved
    // deployment can enqueue its immutable pull-based job atomically with the
    // centre state transition. The job module itself never executes commands.
    const agentJobs = registerAgentJobs(deps, { agentCredentials });
    const executionGrants = new ExecutionGrantRegistry(deps);
    const managedMachines = registerManagedMachines(deps, { agentCredentials, dataDir: cfg.dataDir, downloadsDir: cfg.downloadsDir ?? join(root, "downloads"), executionGrants });
    modules.push(managedMachines);
    registerSettings(deps, agentCredentials);
    // Service delivery metadata is intentionally separate from Agent bootstrap
    // records: plans can be reviewed before an Agent executes them.
    const releaseArtifacts = new ReleaseArtifactStore(join(cfg.dataDir, "release-artifacts"));
    const serviceDeployments = registerServiceDeployments(deps, { jobs: agentJobs, artifacts: releaseArtifacts, executionGrants });
    modules.push(serviceDeployments);
    const reconciliation = registerReconciliation(deps);
    const platform = registerOperationsPlatform(deps, { jobs: agentJobs, dataDir: cfg.dataDir, reconciliation });
    modules.push(platform);
    const operations = registerOperations(deps, { jobs: agentJobs, credentials: agentCredentials, definitions: [websiteDefinition, certificateDefinition, composeDefinition, backupDefinition], executionGrants });
    const operationSchedules = registerOperationSchedules(deps, operations);
    modules.push(operations, operationSchedules);
    const ingest = new Ingest(cat, auth, (...args) =>
      monitor?.accepted(...args),
      agentCredentials,
    );
    ingest.register();
    registerTemplates(deps);
    registerInstall(
      deps,
      cfg.downloadsDir ?? join(root, "downloads"),
      agentCredentials,
    );
    const nodesModule = registerNodes(deps, {
        internalExporter: ingest.internal.bind(ingest),
        agentCredentials,
        trustedProxies: cfg.trustedProxies,
      });
    modules.push(nodesModule);
    modules.push(agentJobs);
    const taskCenter = registerTaskCenter(deps, { agentCredentials });
    modules.push(taskCenter);
    registerAgentConfiguration(deps, reconciliation);
    modules.push(reconciliation);
    const privilegedExecutors = registerPrivilegedExecutors(deps,{dataDir:cfg.dataDir});
    taskCenter.ordinaryTaskIdentity = (machineID,agentID,executorID,installGeneration) => privilegedExecutors.ordinaryTaskIdentity(machineID,agentID,executorID,installGeneration);
    const taskScriptCapabilities = privilegedExecutors.ordinaryTaskCapabilities.bind(privilegedExecutors);
    taskCenter.nodes.taskScriptCapabilities = taskScriptCapabilities;
    nodesModule.setTaskScriptCapabilities(taskScriptCapabilities);
    privilegedExecutors.taskRuns = taskCenter;
    modules.push(privilegedExecutors,managedMachines.registerExecutorBootstrap(privilegedExecutors));
    connectManagedExecutorJobs(deps,{jobs:agentJobs,executors:privilegedExecutors,artifacts:releaseArtifacts,resolvePlatform:platform.resolvePayload});
    modules.push(registerCenterSSHDispatch(deps,managedMachines,agentJobs,privilegedExecutors,undefined,1000,taskCenter,executionGrants));
    modules.push(connectExecutorObservations(deps,privilegedExecutors,ingest.internal.bind(ingest)));
    modules.push(agentCredentials);
    const dashboards = registerDashboards(deps);
    modules.push(dashboards);
    const dashboardReads = new DashboardReadService(dashboards);
    const logs = registerLogs(deps);
    modules.push(logs);
    const logReads = new LogReadService(logs), traceReads = new TraceReadService(deps);
    const alerts = registerAlerts(deps);
    modules.push(alerts);
    const alertCapabilities = new AlertCapabilities(alerts);
    const alertProposals = new AlertProposalService(deps.db, alertCapabilities, deps.now, deps.encrypt, deps.decrypt);
    let mcpAccess: McpAccess | undefined;
    if (isMcpExternalURL(cfg.externalURL)) {
      mcpAccess = new McpAccess(deps);
      registerMcpAccess(deps, mcpAccess);
    } else {
      // Existing LAN HTTP deployments remain usable while MCP requires a canonical secure origin.
      logger.warn("MCP is disabled: configure LIGHTMONI_EXTERNAL_URL as an HTTPS origin or local HTTP origin");
      deps.router.get("/api/v1/mcp-access", c => c.error(503, "MCP 接入需要将 LIGHTMONI_EXTERNAL_URL 配置为 HTTPS 域名或本机 HTTP 地址"));
      deps.router.post("/api/v1/mcp", c => c.error(503, "MCP is not configured"), {public:true});
    }
    const capabilityAccess = new CapabilityAccess(deps, mcpAccess);
    const telemetry = new TelemetryService(deps);
    const instrumentationRoot = process.env.LIGHTMONI_CODE_WORKSPACE;
    const instrumentation = instrumentationRoot?.trim() ? new InstrumentationService(instrumentationRoot, {now: deps.now, store: (() => {
      const store = new AssistantUsageStore(deps.db, deps.now);
      return { get: <T>(key: string) => { const saved = store.get<string>(key); return saved ? JSON.parse(deps.decrypt(saved)) as T : undefined; },
        put: (key, value) => store.put(key, deps.encrypt(JSON.stringify(value))) };
    })() }) : undefined;
    const platformPlans = new PlatformPlans(deps, platformOperations(db, {
      machines: managedMachines, services: serviceDeployments, schedules: operationSchedules, dashboards,
    }), capabilityAccess, executionGrants);
    if (mcpAccess) platformPlans.registerExternalReview();
    const capabilities = new CapabilityDispatcher(deps, capabilityAccess, {taskCenter, alerts:alertCapabilities, alertProposals, telemetry, logs:logReads, traces:traceReads, deployments:serviceDeployments, operations, operationSchedules, machines:managedMachines, dashboards:dashboardReads, instrumentation, executionGrants, platformPlans});
    if (mcpAccess) registerMcpServiceAccounts(deps, mcpAccess, capabilities.definitions);
    registerCapabilities(deps, capabilities, capabilityAccess, mcpAccess);
    if (mcpAccess) modules.push(registerMcpTransport(deps, mcpAccess, capabilities));
    modules.push(
      registerAssistant(deps, {
        machines: managedMachines,
        alerts: alertCapabilities,
        alertProposals,
        deployments: serviceDeployments,
        operations,
        taskCenter,
        telemetry,
        ...(instrumentation ? {instrumentationService: instrumentation} : {}),
        capabilities,
        taskProposals: capabilities.proposals,
        platformPlans,
      }),
    );
    if (cfg.monitor !== false) {
      monitor = new RuntimeMonitor(ingest, [cfg.chPassword]);
      modules.unshift(monitor);
    }
    registerCore(deps);
    const publicDir = resolve(cfg.publicDir ?? join(root, "public"));
    const fallback = async (req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (
        path.startsWith("/api/") ||
        path.startsWith("/v1/") ||
        path.startsWith("/downloads/")
      ) {
        res.writeHead(path.startsWith("/api/") && !auth.user(req) ? 401 : 404, {
          "content-type": "application/json",
        });
        res.end(
          stringifyJSON({
            error:
              path.startsWith("/api/") && !auth.user(req)
                ? "请先登录"
                : "not found",
          }),
        );
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      let relative: string;
      try {
        relative = decodeURIComponent(path);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      let file = resolve(publicDir, "." + relative);
      if (file !== publicDir && !file.startsWith(publicDir + sep)) {
        res.writeHead(404);
        res.end();
        return;
      }
      let size = await fileSize(file);
      if (size === undefined) {
        if (relative.startsWith("/assets/")) {
          res.writeHead(404, { "cache-control": "no-store" });
          res.end();
          return;
        }
        file = join(publicDir, "index.html");
        size = await fileSize(file);
      }
      if (size === undefined) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("Web assets are missing; run npm --prefix web run build");
        return;
      }
      const extension = extname(file);
      const hashed = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[^/.]+$/.test(relative);
      if (hashed && [".js", ".mjs", ".css"].includes(extension)) {
        res.setHeader("Vary", "Accept-Encoding");
        const asset = await selectAsset(file, size, req.headers["accept-encoding"]);
        if (!asset) {
          res.writeHead(406, { "cache-control": "no-store" });
          res.end();
          return;
        }
        if (asset.encoding !== "identity") res.setHeader("Content-Encoding", asset.encoding);
        file = asset.path;
        size = asset.size;
      }
      res.writeHead(200, {
        "content-type": mime[extension] ?? "application/octet-stream",
        "content-length": size,
        "cache-control": extension === ".html" ? "no-store"
          : hashed ? "public, max-age=31536000, immutable" : "public, max-age=3600",
        "x-content-type-options": "nosniff",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await pipeline(createReadStream(file), res);
    };
    const server = createServer((req, res) => {
      const start = performance.now();
      res.once("finish", () => {
        const signal = (req.url ?? "").split("?")[0].slice(4);
        if (
          req.method === "POST" &&
          ["logs", "metrics", "traces"].includes(signal)
        )
          monitor?.request(signal, res.statusCode, performance.now() - start);
      });
      void router
        .handle(req, res)
        .then((found) => (found ? undefined : fallback(req, res)))
        .catch(() => {
          if (!res.headersSent)
            res.writeHead(500, { "content-type": "application/json" });
          if (!res.writableEnded) res.end('{"error":"服务暂不可用"}');
        });
    });
    modules.push(registerMachineTerminal(deps, managedMachines, server,{resolveContainerTarget:platform.resolveContainerTarget}));
    modules.push(registerMachineFiles(deps, managedMachines));
    server.headersTimeout = 10000;
    server.requestTimeout = 30000;
    systemLogs = new SystemLogs(deps, ingest, [cfg.chPassword]);
    modules.unshift(systemLogs);
    for (const module of modules) await module.start?.();
    let closed = false;
    return {
      server,
      deps,
      router,
      async close() {
        if (closed) return;
        closed = true;
        const closedServer = new Promise<void>((r) => {
          if (!server.listening) {
            r();
            return;
          }
          server.close(() => r());
        });
        const timer = setTimeout(() => server.closeAllConnections(), 10000);
        timer.unref();
        for (const module of [...modules].reverse())
          try {
            await module.close?.();
          } catch {
            logger.warn("Module shutdown failed");
          }
        await closedServer;
        clearTimeout(timer);
        db.close();
      },
    };
  } catch (error) {
    try {
      for (const module of [...modules].reverse())
        try {
          await module.close?.();
        } catch {
          logger.warn("Module cleanup failed");
        }
    } finally {
      db.close();
    }
    throw error;
  }
}
