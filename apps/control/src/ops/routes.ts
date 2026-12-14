import type { FastifyInstance } from "fastify";
import { authenticated } from "../auth.js";
import type { AppDatabase } from "../db/index.js";
import { adminScope } from "../scope.js";
import { adminOverview, authorizeMetrics, clusterMembers, metricsSnapshot, renderMetrics, type ClusterWindow } from "./report.js";

export function registerOpsRoutes(
  app: FastifyInstance,
  deps: { db: AppDatabase; now: () => Date; metricsToken: string; taskTokenBudget?: number },
): void {
  app.get("/metrics", async (request, reply) => {
    if (!authorizeMetrics(header(request.headers.authorization), deps.metricsToken)) {
      return reply.code(401).send({ error: "未认证" });
    }
    reply.header("content-type", "text/plain; version=0.0.4");
    return renderMetrics(metricsSnapshot(deps.db, deps.now()));
  });

  app.get("/api/admin/overview", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth?.user.isAdmin) return reply.code(404).send({ error: "找不到" });
    return adminOverview(deps.db, deps.now(), adminScope(auth.user.id));
  });

  app.get<{ Querystring: { window?: string } }>("/api/admin/cluster/members", async (request, reply) => {
    const auth = authenticated.get(request);
    if (!auth?.user.isAdmin) return reply.code(404).send({ error: "找不到" });
    const raw = request.query.window ?? "24h";
    if (raw !== "24h" && raw !== "7d") return reply.code(400).send({ error: "window 只能是 24h 或 7d" });
    const window: ClusterWindow = raw;
    return { window, members: clusterMembers(deps.db, deps.now(), window, deps.taskTokenBudget) };
  });
}

function header(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}
