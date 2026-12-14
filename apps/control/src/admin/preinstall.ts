import { eq } from "drizzle-orm";
import { createPush, readPush, type CatalogDeps } from "../apps/catalog.js";
import { apps, appVersions } from "../db/schema.js";
import type { AdminScope } from "../scope.js";

export interface PreinstallResult {
  appId: string;
  status: "installed" | "skipped_retired" | "failed";
  pushId?: string;
  error?: string;
}

/** 开通已经提交之后调用。单个应用失败只记在结果里，不抛出。 */
export async function installPreinstalledApps(
  deps: CatalogDeps,
  scope: AdminScope,
  userId: string,
  appIds: readonly string[],
): Promise<PreinstallResult[]> {
  const results: PreinstallResult[] = [];
  const seen = new Set<string>();
  for (const raw of appIds) {
    const appId = raw.trim();
    if (!appId || seen.has(appId)) continue;
    seen.add(appId);
    results.push(await installOne(deps, scope, userId, appId));
  }
  return results;
}

async function installOne(deps: CatalogDeps, scope: AdminScope, userId: string, appId: string): Promise<PreinstallResult> {
  const app = deps.db.select().from(apps).where(eq(apps.id, appId)).get();
  if (!app || app.source === "user") return { appId, status: "skipped_retired" };
  const versions = deps.db.select().from(appVersions).where(eq(appVersions.appId, appId)).all();
  const active = versions.filter((version) => version.status === "active");
  const chosen = active.filter((version) => version.recommended).sort(newest)[0] ?? active.slice().sort(newest)[0];
  if (!chosen) return { appId, status: "skipped_retired" };
  try {
    const pending: Array<Promise<void>> = [];
    const push = createPush(
      {
        ...deps,
        schedule: (work) => {
          pending.push(Promise.resolve().then(work));
        },
      },
      scope,
      appId,
      { versionId: chosen.id, userIds: [userId] },
    );
    await Promise.all(pending);
    const view = readPush(deps, scope, push.id);
    const target = view.targets.find((item) => item.userId === userId);
    if (target?.state === "installed") return { appId, status: "installed", pushId: push.id };
    return { appId, status: "failed", pushId: push.id, error: target?.error ?? "failed" };
  } catch {
    return { appId, status: "failed", error: "install_failed" };
  }
}

function newest(
  left: { createdAt: string; id: string },
  right: { createdAt: string; id: string },
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}
