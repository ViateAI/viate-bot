import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { appGhostClass } from "./apps-page.js";
import { ScanRow } from "./scan-row.js";
import { isWorkDesktop, resolveMasterId, useMasterReturn, useWorkDesktop } from "./work-layout.js";

interface ReviewListItem {
  id: string;
  name: string;
  version: string;
  kinds: string[];
  requester: string;
  bot: string | null;
  createdAt: string;
  state: string;
}

interface ReviewDetail {
  id: string;
  name: string;
  version: string;
  note: string;
  sha256: string;
  manifest: string;
  files: Array<{ path: string; size: number; executable: boolean }>;
  mcp: Array<{ name: string; command?: string; args?: string[]; url?: string }>;
  config: Array<{ key: string; secret: boolean }>;
  routines: Array<{ cron: string; timezone: string; prompt: string }>;
  diff: { added: string[]; removed: string[]; modified: string[] } | null;
  requester?: string;
  bot?: string | null;
  taskId?: string | null;
  origin?: "skill_proposal" | "user_package" | "upload";
  fileDiffs?: Array<{ path: string; diff: string }>;
}

interface ReviewFile {
  path: string;
  size: number;
  sha256: string;
  executable: boolean;
  binary: boolean;
  text?: string;
  truncated?: boolean;
}

const button = "ui-btn";
const field = "ui-field";

export function AdminReviews() {
  const client = useQueryClient();
  const reviews = useQuery({
    queryKey: ["admin-app-reviews"],
    queryFn: () => api<{ pendingCount: number; requests: ReviewListItem[] }>("/api/admin/app-reviews"),
  });
  const [selected, setSelected] = useState<string | null>(null);
  const desktop = useWorkDesktop();
  const masterReturn = useMasterReturn();
  const requests = reviews.data?.requests ?? [];
  const current = resolveMasterId(selected, requests.map((item) => item.id), desktop);
  return (
    <section className="work-page-wide grid min-w-0 gap-6" data-testid="admin-review-list">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">应用审批</h1>
      </div>
      {reviews.isError ? <p role="alert" className="ui-alert">无法加载审批</p> : null}
      {reviews.isPending ? <p className="text-sm text-muted">正在加载…</p> : null}
      {reviews.data && reviews.data.requests.length === 0 ? <p className="text-sm text-muted">没有发布申请</p> : null}
      <div className="review-split">
        <div className={current ? "work-master has-detail" : "work-master"} ref={masterReturn.master} tabIndex={-1}>
        <ul className="master-list" aria-label="应用审批列表">
          {requests.map((item) => (
            <li key={item.id}>
              <button
                className={`app-row min-h-11 w-full text-left text-sm ${current === item.id ? "is-selected border-primary bg-active" : "border-line bg-surface hover:bg-hover"}`}
                type="button"
                data-testid={`admin-review-${item.id}`}
                aria-pressed={desktop ? current === item.id : undefined}
                onClick={(event) => {
                  masterReturn.remember(event.currentTarget);
                  setSelected(item.id);
                }}
              >
                <ScanRow
                  tone="dark"
                  rule={false}
                  pad={false}
                  subject={`${item.name} ${item.version}`}
                  status={<span className={stateClass(item.state)}>{stateText(item.state)}</span>}
                  meta={`${item.kinds.join("、") || "未识别"} · ${item.requester} · ${item.bot ?? "页面提交"} · ${item.createdAt}`}
                />
              </button>
            </li>
          ))}
        </ul>
        </div>
        {current ? (
          <ReviewDetail
            key={current}
            id={current}
            onClose={() => { setSelected(null); masterReturn.restore(); }}
            onDecided={() => { void client.invalidateQueries({ queryKey: ["admin-app-reviews"] }); }}
          />
        ) : null}
      </div>
    </section>
  );
}

function ReviewDetail({ id, onClose, onDecided }: { id: string; onClose: () => void; onDecided: () => void }) {
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!isWorkDesktop()) backRef.current?.focus();
  }, []);
  const detail = useQuery({
    queryKey: ["admin-app-review", id],
    queryFn: () => api<ReviewDetail>(`/api/admin/app-reviews/${encodeURIComponent(id)}`),
  });
  const [path, setPath] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const decide = useMutation({
    mutationFn: (body: { decision: "approve" } | { decision: "reject"; reason: string }) => {
      const suffix = body.decision === "approve" ? "approve" : "reject";
      return api(`/api/admin/app-reviews/${encodeURIComponent(id)}/${suffix}`, {
        method: "POST",
        ...(body.decision === "reject" ? { body: JSON.stringify({ reason: body.reason }) } : {}),
      });
    },
    onSuccess: () => {
      setReason("");
      onDecided();
      void detail.refetch();
    },
  });
  const file = useQuery({
    queryKey: ["admin-app-review-file", id, path],
    enabled: path !== null,
    queryFn: () => api<ReviewFile>(`/api/admin/app-reviews/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path ?? "")}`),
  });
  const card = detail.data;
  return (
    <div className="min-w-0">
      <button ref={backRef} className={`${appGhostClass} master-back mb-3`} type="button" onClick={onClose}>返回</button>
      {detail.isPending ? <p className="text-sm text-muted">正在加载详情…</p> : !card ? (
        <p role="alert" className="ui-alert">无法加载详情</p>
      ) : (
    <article className="master-detail grid min-w-0 gap-4 overflow-auto rounded-xl border border-line bg-surface p-4" data-testid="admin-review-detail">
      <div>
      <h2 className="text-lg font-medium [overflow-wrap:anywhere]">{card.name} {card.version}</h2>
        <p className="mt-2 whitespace-pre-wrap break-all text-sm text-secondary">说明：{card.note}</p>
        <p className="mt-2 break-all text-sm" data-testid="admin-review-origin">
          来源：{originLabel(card.origin)} · 申请人 {card.requester ?? "未知"}
          {card.bot ? ` · bot ${card.bot}` : ""}
          {card.taskId ? ` · 任务 ${card.taskId}` : ""}
        </p>
      </div>
      <p className="break-all rounded-lg bg-code px-2.5 py-1.5 font-mono text-xs">SHA-256 {card.sha256}</p>
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">manifest</h3>
        <div className="code-block">
          <pre className="overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-sm">{card.manifest}</pre>
          </div>
      </section>
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">文件</h3>
        <ul className="grid gap-1 text-sm">
          {card.files.map((item) => (
            <li key={item.path}>
              <button className={`min-h-11 w-full break-all rounded-lg px-2 py-1.5 text-left ${path === item.path ? "bg-active text-primary" : "hover:bg-hover"}`} type="button" aria-pressed={path === item.path} onClick={() => setPath(item.path)}>
                {item.path} · {item.size} 字节{item.executable ? " · 可执行" : ""}
              </button>
            </li>
          ))}
        </ul>
        {file.data ? <div className="code-block"><FileView file={file.data} /></div> : null}
      </section>
      <section className="grid gap-1 text-sm">
        <h3 className="font-medium">MCP</h3>
        {card.mcp.length === 0 ? <p>（没有 MCP）</p> : card.mcp.map((server) => (
          <p key={server.name} className="whitespace-pre-wrap break-all">{server.name}：{server.url ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")}</p>
        ))}
      </section>
      <section className="grid gap-1 text-sm">
        <h3 className="font-medium">配置</h3>
        {card.config.map((item) => <p key={item.key} className="break-all">{item.key}{item.secret ? " · secret" : ""}</p>)}
      </section>
      <section className="grid gap-2 text-sm">
        <h3 className="font-medium">定时任务</h3>
        {card.routines.map((item) => (
          <div key={`${item.cron}-${item.timezone}`}>
            <p className="break-all">{item.cron} · {item.timezone}</p>
            <p className="whitespace-pre-wrap break-all">{item.prompt}</p>
          </div>
        ))}
      </section>
      <section className="grid gap-1 text-sm">
        <h3 className="font-medium">与上一个已批准版本的差异</h3>
        {card.diff ? (
          <>
            <p className="break-all text-ok">新增：{card.diff.added.join("、") || "无"}</p>
            <p className="break-all text-danger">删除：{card.diff.removed.join("、") || "无"}</p>
            <p className="break-all text-amber-fg">修改：{card.diff.modified.join("、") || "无"}</p>
          </>
        ) : <p>没有更早的已批准版本</p>}
        {(card.fileDiffs ?? []).map((item) => (
          <details key={item.path} className="min-w-0" data-testid="admin-review-file-diff">
            <summary className="cursor-pointer break-all">{item.path}</summary>
            <pre className="overflow-auto whitespace-pre-wrap break-all text-sm">{item.diff}</pre>
          </details>
        ))}
      </section>
      {decide.isError ? <p role="alert">{decide.error.message}</p> : null}
      <div className="decide decide-info grid gap-3 p-3">
        <label className="grid gap-1 text-sm">
          驳回原因
          <input className={field} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <div className="flex flex-wrap gap-2">
        <button className={`${button} min-h-11`} type="button" data-testid="admin-review-approve" disabled={decide.isPending} onClick={() => decide.mutate({ decision: "approve" })}>通过</button>
        <button className={`${button} min-h-11`} type="button" data-testid="admin-review-reject" disabled={decide.isPending || reason.trim().length === 0} onClick={() => decide.mutate({ decision: "reject", reason })}>驳回</button>
      </div>
      </div>
    </article>
      )}
    </div>
  );
}

function FileView({ file }: { file: ReviewFile }) {
  if (file.binary) {
    return <p className="break-all text-sm" data-testid="admin-review-file">二进制 · {file.size} 字节 · SHA-256 {file.sha256}</p>;
  }
  return (
    <div data-testid="admin-review-file">
      <p className="break-all text-sm">SHA-256 {file.sha256}{file.truncated ? " · 只显示前 256 KB" : ""}</p>
      <pre className="overflow-auto whitespace-pre-wrap break-all text-sm">{file.text}</pre>
    </div>
  );
}

function stateText(state: string): string {
  switch (state) {
    case "pending":
      return "待审批";
    case "approved":
      return "已通过";
    case "rejected":
      return "已驳回";
    case "withdrawn":
      return "已撤回";
    default:
      return "状态未知";
  }
}

function stateClass(state: string): string {
  switch (state) {
    case "pending":
      return "font-medium text-amber-fg";
    case "approved":
      return "font-medium text-ok";
    case "rejected":
      return "font-medium text-danger";
    default:
      return "text-muted";
  }
}

function originLabel(origin: ReviewDetail["origin"]): string {
  if (origin === "skill_proposal") return "bot 技能提议";
  if (origin === "user_package") return "用户打包";
  return "上传";
}
