import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { api, type ToolSummary } from "./api.js";
import { ScanRow } from "./scan-row.js";

export interface Approval {
  id: string;
  taskId: string;
  tool: string;
  args: unknown;
  summary?: string;
  headline?: Pick<ToolSummary, "action" | "target">;
  category?: string | null;
  consequence?: string;
  consequenceLabel?: string;
  consequenceNote?: string;
  allowTaskGrant?: boolean;
  allowBatch?: boolean;
  grantPreview?: { summary: string; ttlSec: number } | null;
  overdue?: boolean;
  fromBot?: boolean;
}

interface InstallCard {
  source: "catalog" | "remote" | "package";
  title: string;
  command: string;
  installLine?: string;
  config: Array<{ key: string; display: string }>;
  reason: string;
  riskyTools: string[];
  runsInstallScript: boolean;
}

interface PublishCard {
  kind: "app_publish";
  name: string;
  version: string;
  sha256: string;
  kinds: string[];
  files: number;
  command: string;
  routines: number;
  note: string;
  warning: string;
}

const primaryButton = "ui-btn disabled:cursor-not-allowed";
const secondaryButton = "ui-btn-ghost disabled:cursor-not-allowed";
const quietButton = "ui-btn-ghost border-0 disabled:cursor-not-allowed";
const alertClass = "ui-alert";
const detailClass = "grid min-w-0 gap-1 [overflow-wrap:anywhere]";
const preClass = "pre-scroll max-h-40 whitespace-pre-wrap break-all p-2 text-xs";

function formatTtl(sec: number): string {
  if (sec % 3600 === 0 && sec >= 3600) return `${sec / 3600} 小时`;
  if (sec % 60 === 0) return `${sec / 60} 分钟`;
  return `${sec} 秒`;
}

const riskText: Record<string, string> = {
  shell: "Shell 命令 · 以 bot 用户在 bot 的机器上运行，可读写或删除 bot 有权限的文件、启动进程、访问网络",
  fs_write: "写入文件 · 会新建或覆盖该路径的文件",
  bulk_delete: "批量删除 · 会删除列出的全部路径，不可撤销",
  browser: "浏览器操作 · 在 bot 的浏览器里操作当前网页，可能提交表单或触发网站上的动作",
  desktop: "桌面操作 · 在 bot 的电脑上操作鼠标或键盘",
  risky_tool: "高风险应用工具 · 影响范围由该应用决定，参数见下",
};

export function ApprovalList({ taskId, headingLevel = "h3" }: { taskId?: string; headingLevel?: "h2" | "h3" }) {
  const client = useQueryClient();
  const [selected, setSelected] = useState<Record<string, true>>({});
  const approvals = useQuery({ queryKey: ["approvals"], queryFn: () => api<{ approvals: Approval[] }>("/api/approvals"), refetchInterval: 3000 });
  const decide = useMutation({
    mutationFn: ({ id, decision, scope }: { id: string; decision: "allow" | "deny"; scope?: "once" | "task" }) => api(`/api/approvals/${encodeURIComponent(id)}/decide`, { method: "POST", body: JSON.stringify({ decision, ...(scope === "task" ? { scope: "task" } : {}) }) }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["approvals"] });
      void client.invalidateQueries({ queryKey: ["tasks"] });
      void client.invalidateQueries({ queryKey: ["approval-grants"] });
    },
  });
  const batch = useMutation({
    mutationFn: async ({ ids, decision }: { ids: string[]; decision: "allow" | "deny" }) => {
      const payload = await api<{ results: Array<{ ok: boolean; error?: string }> }>("/api/approvals/batch-decide", { method: "POST", body: JSON.stringify({ ids, decision }) });
      const failed = payload.results.filter((item) => !item.ok).map((item) => item.error).filter((item): item is string => Boolean(item));
      if (failed.length > 0) throw new Error(failed.join("；"));
    },
    onSuccess: () => {
      setSelected({});
      void client.invalidateQueries({ queryKey: ["approvals"] });
      void client.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
  const items = (approvals.data?.approvals ?? []).filter((item) => !taskId || item.taskId === taskId);
  const queue = !taskId;
  const chosen = items.filter((item) => selected[item.id]).map((item) => item.id);
  return <>
    {approvals.isError ? <p role="alert" className={alertClass}>无法加载审批</p> : null}
    {decide.isError ? <p role="alert" className={alertClass}>{decide.error.message}</p> : null}
    {batch.isError ? <p role="alert" className={alertClass}>{batch.error.message}</p> : null}
    {approvals.isPending ? <p className="text-sm text-muted">正在加载待批准操作…</p> : null}
    {approvals.data && items.length === 0 ? <p className="text-sm text-muted">{taskId ? "这条任务没有待批准操作" : "没有待批准操作"}</p> : null}
    {queue && items.length > 0 ? (
      <div data-testid="approval-batch" className="flex flex-wrap items-center gap-2">
        <button type="button" className={primaryButton} disabled={batch.isPending || chosen.length === 0} onClick={() => batch.mutate({ ids: chosen, decision: "allow" })}>批量允许</button>
        <button type="button" className={secondaryButton} disabled={batch.isPending || chosen.length === 0} onClick={() => batch.mutate({ ids: chosen, decision: "deny" })}>批量拒绝</button>
        <span className="text-xs text-muted">已选 {chosen.length} 条可逆写操作</span>
      </div>
    ) : null}
    <div className="grid gap-3">
      {items.map((item) => (
        <ApprovalCard
          key={item.id}
          item={item}
          pending={decide.isPending || batch.isPending}
          headingLevel={headingLevel}
          queue={queue}
          selected={Boolean(selected[item.id])}
          onToggle={(id, checked) => setSelected((current) => {
            const next = { ...current };
            if (checked) next[id] = true;
            else delete next[id];
            return next;
          })}
          onDecide={(decision, scope) => decide.mutate({ id: item.id, decision, ...(scope ? { scope } : {}) })}
        />
      ))}
    </div>
  </>;
}

export function ApprovalCard({ item, pending, onDecide, headingLevel = "h3", queue = false, selected = false, onToggle }: { item: Approval; pending: boolean; onDecide: (decision: "allow" | "deny", scope?: "once" | "task") => void; headingLevel?: "h2" | "h3"; queue?: boolean; selected?: boolean; onToggle?: (id: string, checked: boolean) => void }) {
  const view = approvalView(item);
  const Title = headingLevel;
  const allowDisabled = pending || (item.tool === "install_mcp" && !installCard(item.summary)) || (item.tool === "request_app_publish" && !publishCard(item.summary));
  const high = item.consequence !== undefined && item.consequence !== "reversible_write" && item.consequence !== "read_only";
  const batchReason = item.allowBatch ? "选择以批量处理" : item.fromBot ? "bot 消息触发，须逐条确认" : "高后果操作，须逐条确认";
  const grantClass = view.details
    ? "col-span-2 col-start-1 row-start-3 min-w-0 font-medium [overflow-wrap:anywhere] *:min-w-0 *:[overflow-wrap:anywhere] [&_*]:min-w-0 [&_*]:[overflow-wrap:anywhere] @min-[40rem]:col-span-1"
    : "col-span-2 col-start-1 row-start-2 min-w-0 font-medium [overflow-wrap:anywhere] *:min-w-0 *:[overflow-wrap:anywhere] [&_*]:min-w-0 [&_*]:[overflow-wrap:anywhere] @min-[40rem]:col-span-1";
  const actionClass = view.details
    ? "col-span-2 col-start-1 row-start-4 flex min-w-0 flex-wrap items-center gap-2 @min-[40rem]:col-span-1 @min-[40rem]:col-start-3 @min-[40rem]:row-start-3 @min-[40rem]:justify-end"
    : "col-span-2 col-start-1 row-start-3 flex min-w-0 flex-wrap items-center gap-2 @min-[40rem]:col-span-1 @min-[40rem]:col-start-3 @min-[40rem]:row-start-2 @min-[40rem]:justify-end";
  return (
    <article data-testid="approval-item" data-overdue={item.overdue ? "true" : "false"} className={`decide ${approvalTone(item)} @container min-w-0 p-3 text-sm${item.overdue ? " is-overdue" : ""}`}>
      {item.consequenceLabel ? <p data-testid="consequence-badge" data-consequence={item.consequence} className={`mb-2 text-xs font-medium [overflow-wrap:anywhere] ${high ? "text-amber-fg" : "text-secondary"}`}>{item.consequenceLabel}{item.consequenceNote ? ` · ${item.consequenceNote}` : ""}</p> : null}
      {item.overdue ? <p data-testid="approval-overdue" className="mb-2 text-xs font-medium text-amber-fg">等待已超过提醒时间，请处理</p> : null}
      {queue ? (
        <label className="mb-2 flex min-h-11 items-center gap-2 text-xs">
          <input data-testid={`batch-approval-${item.id}`} className="size-4 accent-primary" type="checkbox" disabled={!item.allowBatch || pending} checked={selected} aria-label={batchReason} onChange={(event) => onToggle?.(item.id, event.target.checked)} />
          <span>{batchReason}</span>
        </label>
      ) : null}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_5.5rem] items-start gap-x-3 gap-y-2 @min-[40rem]:grid-cols-[minmax(0,1fr)_5.5rem_minmax(0,18rem)]">
        <Title className="col-start-1 row-start-1 min-w-0 font-medium [overflow-wrap:anywhere]" data-testid={item.tool === "install_mcp" && installCard(item.summary) ? "install-title" : undefined}>{view.title}</Title>
        <p className="col-start-2 row-start-1 text-right font-medium text-amber-fg">待批准</p>
        {view.details ? <div className="col-span-2 col-start-1 row-start-2 min-w-0 text-secondary @min-[40rem]:col-span-1">{view.details}</div> : null}
        <div className={grantClass} data-testid="approval-grant">{view.grant}</div>
        <div className={actionClass}>
          {item.allowTaskGrant && item.grantPreview ? <p data-testid="task-grant-preview" className="basis-full min-w-0 text-xs text-secondary [overflow-wrap:anywhere]">本任务内同类放行：{item.grantPreview.summary}，{formatTtl(item.grantPreview.ttlSec)}后失效</p> : null}
          {item.allowTaskGrant ? <button type="button" className={secondaryButton} disabled={pending} data-testid={`task-grant-${item.id}`} onClick={() => onDecide("allow", "task")}>本任务内同类放行</button> : null}
          <button type="button" className={primaryButton} disabled={allowDisabled} data-testid={`allow-approval-${item.id}`} onClick={() => onDecide("allow")}>允许</button>
          <button type="button" className={secondaryButton} disabled={pending} data-testid={`deny-approval-${item.id}`} onClick={() => onDecide("deny")}>拒绝</button>
          {canRemember(item.tool) ? <RememberRule id={item.id} /> : null}
        </div>
      </div>
    </article>
  );
}

function approvalView(item: Approval): { title: string; details: ReactNode; grant: ReactNode } {
  if (item.tool === "install_mcp") return installView(item);
  if (item.tool === "request_app_publish") return publishView(item);
  if (item.tool === "update_bot_profile") return profileView(item);
  if (item.tool === "propose_approval_rule") return ruleView(item);
  if (item.tool === "mcp_call") return mcpCallView(item);
  return {
    title: item.tool,
    details: (
      <div className={detailClass}>
        {item.headline ? <p data-testid="approval-headline">{item.headline.action}{item.headline.target ? ` · ${item.headline.target}` : ""}</p> : null}
        <p data-testid="approval-risk">{item.category && Object.hasOwn(riskText, item.category) ? riskText[item.category] : "应用工具 · 影响范围由该应用决定，参数见下"}</p>
        <pre className={preClass}>{JSON.stringify(item.args, null, 2)}</pre>
      </div>
    ),
    grant: <p>批准后将执行工具 {item.tool}。</p>,
  };
}

function mcpCallView(item: Approval): { title: string; details: ReactNode; grant: ReactNode } {
  const app = stringArg(item.args, "app") ?? "未知应用";
  const tool = stringArg(item.args, "tool") ?? "未知工具";
  const parameters = item.args && typeof item.args === "object" && "arguments" in item.args
    ? (item.args as { arguments?: unknown }).arguments
    : undefined;
  let shown = "{}";
  try {
    shown = JSON.stringify(parameters ?? {}, null, 2);
  } catch {
    shown = "{}";
  }
  if (shown.length > 500) shown = `${shown.slice(0, 500)}…`;
  return {
    title: `调用 ${app} · ${tool}`,
    details: <pre className={preClass} data-testid="mcp-call-args">{shown}</pre>,
    grant: <p>批准后将调用应用 {app} 的工具 {tool}。</p>,
  };
}

function stringArg(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function installView(item: Approval): { title: string; details: ReactNode; grant: ReactNode } {
  const card = installCard(item.summary);
  if (!card) {
    return {
      title: "安装 MCP",
      details: null,
      grant: <p role="alert">安装详情不完整，不能批准。请拒绝后重新申请。</p>,
    };
  }
  const source = card.source === "catalog" ? "目录应用" : card.source === "remote" ? "远程 MCP" : "包";
  return {
    title: card.title,
    details: (
      <div className={detailClass}>
        <p>安装 MCP · {source}</p>
        {card.installLine ? <p>安装：{card.installLine}</p> : null}
        <p>启动：{card.command}</p>
        {card.config.length > 0 ? (
          <ul className="grid gap-1">
            {card.config.map((entry) => <li key={entry.key}>{entry.key}：{entry.display}</li>)}
          </ul>
        ) : null}
        <p>原因：{card.reason}</p>
      </div>
    ),
    grant: (
      <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
        {card.riskyTools.length > 0 ? <p>目录标记的风险工具：{card.riskyTools.join("、")}</p> : null}
        {card.runsInstallScript ? <p>会在你的机器上运行安装脚本。</p> : null}
        <p>批准后，该 MCP 会安装到你的机器上，并对你的所有 bot 启用。</p>
      </div>
    ),
  };
}

function installCard(summary: string | undefined): InstallCard | undefined {
  if (!summary) return undefined;
  try {
    const parsed = JSON.parse(summary) as Partial<InstallCard>;
    if (parsed.source !== "catalog" && parsed.source !== "remote" && parsed.source !== "package") return undefined;
    if (typeof parsed.title !== "string" || typeof parsed.command !== "string" || typeof parsed.reason !== "string") return undefined;
    if (!Array.isArray(parsed.config) || !Array.isArray(parsed.riskyTools)) return undefined;
    return {
      source: parsed.source,
      title: parsed.title,
      command: parsed.command,
      ...(typeof parsed.installLine === "string" ? { installLine: parsed.installLine } : {}),
      config: parsed.config.filter((entry): entry is { key: string; display: string } => Boolean(entry) && typeof entry.key === "string" && typeof entry.display === "string"),
      reason: parsed.reason,
      riskyTools: parsed.riskyTools.filter((name): name is string => typeof name === "string"),
      runsInstallScript: parsed.runsInstallScript === true,
    };
  } catch {
    return undefined;
  }
}

function publishView(item: Approval): { title: string; details: ReactNode; grant: ReactNode } {
  const card = publishCard(item.summary);
  if (!card) {
    return {
      title: "申请公开应用",
      details: null,
      grant: <p role="alert">发布详情不完整，不能批准。请拒绝后重新申请。</p>,
    };
  }
  return {
    title: "申请公开应用",
    details: (
      <div className={detailClass} data-testid="publish-approval">
        <p>{card.name} {card.version}</p>
        <p>SHA-256 {card.sha256}</p>
        <p>类型：{card.kinds.join("、") || "未识别"}</p>
        <p>文件数：{card.files}</p>
        <p className="whitespace-pre-wrap">MCP：{card.command}</p>
        <p>定时任务：{card.routines}</p>
        <p className="whitespace-pre-wrap">说明：{card.note}</p>
      </div>
    ),
    grant: <p>{card.warning}</p>,
  };
}

function publishCard(summary: string | undefined): PublishCard | undefined {
  if (!summary) return undefined;
  try {
    const parsed = JSON.parse(summary) as Partial<PublishCard>;
    if (parsed.kind !== "app_publish") return undefined;
    if (typeof parsed.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(parsed.sha256)) return undefined;
    if (typeof parsed.name !== "string" || typeof parsed.version !== "string" || typeof parsed.command !== "string" || typeof parsed.note !== "string" || typeof parsed.warning !== "string") return undefined;
    if (!parsed.warning.includes("批准后会提交给管理员") || !parsed.warning.includes("所有用户可见可安装")) return undefined;
    if (typeof parsed.files !== "number" || typeof parsed.routines !== "number" || !Array.isArray(parsed.kinds)) return undefined;
    return {
      kind: "app_publish",
      name: parsed.name,
      version: parsed.version,
      sha256: parsed.sha256,
      kinds: parsed.kinds.filter((item): item is string => typeof item === "string"),
      files: parsed.files,
      command: parsed.command,
      routines: parsed.routines,
      note: parsed.note,
      warning: parsed.warning,
    };
  } catch {
    return undefined;
  }
}

function profileView(item: Approval): { title: string; details: ReactNode; grant: ReactNode } {
  const card = profileCard(item.summary);
  if (!card) return { title: "修改 bot 资料", details: null, grant: <p>变更详情不完整。</p> };
  return {
    title: "修改 bot 资料",
    details: (
      <div data-testid="profile-diff" className={detailClass}>
        {card.changes.map((change) => (
          <div key={change.field} className="grid gap-1">
            <p className="font-medium">{change.field}</p>
            {change.diff ? <pre className={preClass}>{change.diff}</pre> : <p>{change.before ?? ""} → {change.after ?? ""}</p>}
          </div>
        ))}
      </div>
    ),
    grant: <p>批准后将按上面的差异修改这个 bot 的资料。</p>,
  };
}

function profileCard(summary: string | undefined): { changes: Array<{ field: string; before?: string; after?: string; diff?: string }> } | undefined {
  if (!summary) return undefined;
  try {
    const parsed = JSON.parse(summary) as { kind?: string; changes?: unknown };
    if (parsed.kind !== "bot_profile" || !Array.isArray(parsed.changes)) return undefined;
    return { changes: parsed.changes.filter((item): item is { field: string; before?: string; after?: string; diff?: string } => Boolean(item) && typeof (item as { field?: unknown }).field === "string") };
  } catch {
    return undefined;
  }
}

function ruleView(item: Approval): { title: string; details: ReactNode; grant: ReactNode } {
  const card = ruleCard(item.summary);
  const body = card ?? item.args;
  return {
    title: "提议自动审批规则",
    details: <pre className={preClass} data-testid="rule-proposal">{JSON.stringify(body, null, 2)}</pre>,
    grant: <p>批准后规则生效。这次批准不能被其他规则、始终允许或全部免审批跳过。</p>,
  };
}

function ruleCard(summary: string | undefined): { kind: string; category: unknown; match: unknown; expiresAt: string | null } | undefined {
  if (!summary) return undefined;
  try {
    const parsed = JSON.parse(summary) as { kind?: string; category?: unknown; match?: unknown; expiresAt?: unknown };
    if (parsed.kind !== "approval_rule") return undefined;
    return { kind: parsed.kind, category: parsed.category, match: parsed.match, expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : null };
  } catch {
    return undefined;
  }
}

function canRemember(tool: string): boolean {
  return tool === "shell_exec" || tool === "fs_write" || tool === "mcp_call" || tool.startsWith("browser_");
}

function approvalTone(item: Approval): string {
  if (item.tool === "request_app_publish") return "decide-info";
  if (item.tool === "install_mcp") {
    const card = installCard(item.summary);
    if (card && (card.runsInstallScript || card.riskyTools.length > 0)) return "decide-danger";
  }
  return "decide-amber";
}

function RememberRule({ id }: { id: string }) {
  const client = useQueryClient();
  const [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () => api(`/api/approvals/${encodeURIComponent(id)}/rule`, { method: "POST", body: "{}" }),
    onSuccess: () => {
      setDone(true);
      void client.invalidateQueries({ queryKey: ["approval-rules"] });
    },
  });
  return <button type="button" data-testid="rule-from-approval" className={secondaryButton} disabled={save.isPending || done} onClick={() => save.mutate()}>{done ? "已记住" : "以后对此自动批准"}</button>;
}

interface RuleRow {
  id: string;
  category: string;
  match: unknown;
  expiresAt: string | null;
  hitCount: number;
  lastHitAt: string | null;
}

export function ApprovalRules({ botId }: { botId: string }) {
  const client = useQueryClient();
  const rules = useQuery({ queryKey: ["approval-rules", botId], queryFn: () => api<{ rules: RuleRow[] }>(`/api/bots/${botId}/approval-rules`) });
  const settings = useQuery({ queryKey: ["approval-settings", botId], queryFn: () => api<{ approveNone: boolean; taskApprovalEnabled?: boolean }>(`/api/bots/${botId}/approval-settings`) });
  const [category, setCategory] = useState("shell");
  const [value, setValue] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [error, setError] = useState("");
  const toggle = useMutation({
    mutationFn: (approveNone: boolean) => api(`/api/bots/${botId}/approval-settings`, { method: "PUT", body: JSON.stringify({ approveNone }) }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["approval-settings", botId] }); },
  });
  const toggleTask = useMutation({
    mutationFn: (taskApprovalEnabled: boolean) => api(`/api/bots/${botId}/approval-settings`, { method: "PUT", body: JSON.stringify({ taskApprovalEnabled }) }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["approval-settings", botId] }); },
  });
  const create = useMutation({
    mutationFn: () => api(`/api/bots/${botId}/approval-rules`, {
      method: "POST",
      body: JSON.stringify({ category, match: matchFor(category, value), ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}) }),
    }),
    onSuccess: async () => {
      setError("");
      setValue("");
      await client.invalidateQueries({ queryKey: ["approval-rules", botId] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/bots/${botId}/approval-rules/${id}`, { method: "DELETE" }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["approval-rules", botId] }); },
  });
  return (
    <section data-testid="approval-rules" className="mt-6">
      <h3 className="text-xs text-muted">自动审批</h3>
      <label className="mt-3 flex items-center gap-2 text-sm">
        <input data-testid="approve-none" className="size-4 accent-primary" type="checkbox" checked={settings.data?.approveNone === true} onChange={(event) => toggle.mutate(event.target.checked)} />
        全部免审批
      </label>
      <label className="mt-3 flex min-h-11 items-center gap-2 text-sm">
        <input data-testid="task-approval-enabled" className="size-4 accent-primary" type="checkbox" checked={settings.data?.taskApprovalEnabled !== false} onChange={(event) => toggleTask.mutate(event.target.checked)} />
        允许本任务内同类放行
      </label>
      <p data-testid="approve-none-risk" className="mt-2 text-sm text-amber-fg">网页中的提示注入可能让 bot 在无人确认的情况下安装 MCP 或永久改写自己的提示词。</p>
      {rules.isPending ? <p className="mt-2 text-sm text-muted">正在加载规则…</p> : null}
      {rules.isError ? <p role="alert" className={`mt-2 ${alertClass}`}>{rules.error.message}</p> : null}
      <ul className="mt-2">
        {(rules.data?.rules ?? []).map((rule) => (
          <li key={rule.id}>
            <ScanRow
              subject={`${rule.category} ${JSON.stringify(rule.match)}`}
              meta={`命中 ${rule.hitCount}${rule.lastHitAt ? ` · 最近 ${rule.lastHitAt}` : ""}${rule.expiresAt ? ` · ${rule.expiresAt}` : ""}`}
              status={rule.expiresAt ? "限时" : "永久"}
              actions={<button type="button" className={quietButton} onClick={() => remove.mutate(rule.id)}>删除</button>}
            />
          </li>
        ))}
        {rules.data && rules.data.rules.length === 0 ? <li className="py-2 text-sm text-muted">还没有规则</li> : null}
      </ul>
      <form className="mt-3 grid gap-2" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
        <select className="ui-field text-sm" value={category} onChange={(event) => setCategory(event.target.value)}>
          <option value="shell">命令前缀</option>
          <option value="browser">网页地址</option>
          <option value="fs_write">写入路径</option>
          <option value="mcp">应用工具</option>
        </select>
        <input className="ui-field text-sm" value={value} placeholder={category === "mcp" ? "应用名 工具名（工具名可空）" : "匹配内容"} onChange={(event) => setValue(event.target.value)} />
        <label className="grid gap-1 text-xs text-muted">过期时间（可选，留空则永久）
          <input data-testid="rule-expires" className="ui-field text-sm" type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} />
        </label>
        <button className={primaryButton} type="submit">添加规则</button>
      </form>
      {error ? <p role="alert" className={`mt-2 ${alertClass}`}>{error}</p> : null}
    </section>
  );
}

function matchFor(category: string, value: string): unknown {
  if (category === "shell") return { prefix: value };
  if (category === "browser") return { origin: value };
  if (category === "fs_write") return { pathPrefix: value };
  const [app, tool] = value.split(/\s+/, 2);
  return { app, ...(tool ? { tool } : {}) };
}

interface TaskGrantRow {
  id: string;
  scopeSummary: string;
  hitCount: number;
  active: boolean;
  expiresAt: string;
}

export function TaskGrantBar({ taskId }: { taskId: string }) {
  const client = useQueryClient();
  const grants = useQuery({
    queryKey: ["approval-grants", taskId],
    queryFn: () => api<{ grants: TaskGrantRow[] }>(`/api/tasks/${encodeURIComponent(taskId)}/approval-grants`),
  });
  const revoke = useMutation({
    mutationFn: () => api(`/api/tasks/${encodeURIComponent(taskId)}/approval-grants`, { method: "DELETE" }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["approval-grants", taskId] }); },
  });
  const rows = grants.data?.grants ?? [];
  if (grants.isError) return <p role="alert" className={alertClass}>{grants.error.message}</p>;
  if (!grants.data || rows.length === 0) return null;
  const active = rows.some((row) => row.active);
  return (
    <section data-testid="task-grants" className="grid gap-2 rounded-2xl bg-surface px-3 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">本任务临时授权</h2>
        {active ? <button type="button" className={secondaryButton} data-testid="revoke-task-grants" disabled={revoke.isPending} onClick={() => revoke.mutate()}>恢复严格审批</button> : null}
      </div>
      <ul className="grid gap-1">
        {rows.map((row) => (
          <li key={row.id} className="text-xs text-secondary [overflow-wrap:anywhere]">
            {row.active ? "生效" : "已失效"} · {row.scopeSummary} · 命中 {row.hitCount}
          </li>
        ))}
      </ul>
      {revoke.isError ? <p role="alert" className={alertClass}>{revoke.error.message}</p> : null}
    </section>
  );
}

export function Approvals() {
  return <section className="work-page grid min-w-0 gap-3">
    <div className="work-head">
      <h1 className="text-2xl font-semibold">待批准操作</h1>
    </div>
    <div className="work-approvals grid max-w-4xl gap-3">
      <ApprovalList headingLevel="h2" />
    </div>
  </section>;
}
