import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { ScanRow } from "./scan-row.js";

type Routine = { id: string; cron: string; timezone: string; prompt: string; state: string; enabled: number; nextRunAt: string | null };
type Run = { id: string; scheduledAt: string; state: string; error: string | null; taskId: string | null };
type LedgerRun = Run & {
  startedAt?: string | null;
  durationMs?: number | null;
  source?: string | null;
  tokensUsed?: number | null;
  tokenBudget?: number | null;
  conversationId?: string | null;
};

const primaryButton = "ui-btn disabled:cursor-not-allowed";
const secondaryButton = "ui-btn-ghost disabled:cursor-not-allowed";
const dangerButton = "ui-btn-danger disabled:cursor-not-allowed";
const alertClass = "ui-alert";

function statusText(routine: Routine): string {
  if (routine.state === "draft") return "待确认";
  return routine.enabled ? "运行中" : "已暂停";
}

function statusClass(routine: Routine): string {
  if (routine.state === "draft") return "font-medium text-amber-fg";
  return routine.enabled ? "font-medium text-ok" : "text-muted";
}

function runStateText(state: string): string {
  switch (state) {
    case "succeeded":
      return "已完成";
    case "failed":
      return "失败";
    case "claimed":
      return "执行中";
    case "skipped":
      return "已跳过";
    case "missed":
      return "已错过";
    default:
      return state;
  }
}

export function Routines({ botId, initialHistory = null }: { botId: string; initialHistory?: string | null }) {
  const client = useQueryClient();
  const [history, setHistory] = useState<string | null>(initialHistory);
  const routines = useQuery({ queryKey: ["routines", botId], queryFn: () => api<{ routines: Routine[] }>(`/api/bots/${encodeURIComponent(botId)}/routines`) });
  const runs = useQuery({ queryKey: ["routine-runs", history], enabled: history !== null, queryFn: () => api<{ runs: Run[] }>(`/api/routines/${encodeURIComponent(history!)}/runs`) });
  const change = useMutation({
    mutationFn: ({ id, action, paused }: { id: string; action: "confirm" | "pause" | "run" | "delete"; paused?: boolean }) => api(`/api/routines/${encodeURIComponent(id)}${action === "delete" ? "" : `/${action}`}`, { method: action === "delete" ? "DELETE" : "POST", ...(action === "pause" ? { body: JSON.stringify({ paused }) } : {}) }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["routines", botId] }); await client.invalidateQueries({ queryKey: ["routine-runs"] }); },
  });
  return <section className="grid min-w-0 gap-3">
    <h2 className="px-1 text-xs font-normal text-muted">定时任务</h2>
    {routines.isLoading && <p className="text-sm text-muted">加载中…</p>}
    {routines.error && <p role="alert" className={alertClass}>{routines.error.message}</p>}
    {change.error && <p role="alert" className={alertClass}>{change.error.message}</p>}
    {routines.data?.routines.length === 0 && <p className="text-sm text-muted">暂无定时任务</p>}
    <ul>
      {routines.data?.routines.map((routine) => <li key={routine.id} className={`min-w-0 ${routine.state === "draft" ? "routine-draft" : "routine-live"}`}>
        <ScanRow
          subject={routine.prompt}
          meta={<>{routine.cron} · {routine.timezone}{routine.nextRunAt ? <span className="mt-0.5 block">下次运行：{new Date(routine.nextRunAt).toLocaleString()}</span> : null}</>}
          status={<span className={statusClass(routine)}>{statusText(routine)}</span>}
          actions={<>
            {routine.state === "draft" ? <button type="button" className={primaryButton} disabled={change.isPending} onClick={() => change.mutate({ id: routine.id, action: "confirm" })}>确认</button> : <>
              <button type="button" className={secondaryButton} disabled={change.isPending} onClick={() => change.mutate({ id: routine.id, action: "pause", paused: !!routine.enabled })}>{routine.enabled ? "暂停" : "恢复"}</button>
              <button type="button" className={secondaryButton} disabled={change.isPending} onClick={() => change.mutate({ id: routine.id, action: "run" })}>运行一次</button>
            </>}
            <button type="button" className={secondaryButton} onClick={() => setHistory(history === routine.id ? null : routine.id)}>运行记录</button>
            <button type="button" className={`${dangerButton} ml-auto`} disabled={change.isPending} onClick={() => change.mutate({ id: routine.id, action: "delete" })}>删除</button>
          </>}
        />
        {history === routine.id ? <div className="min-w-0 max-w-full pb-3 text-sm text-muted">{runs.isLoading ? "加载中…" : runs.error ? runs.error.message : !runs.data || runs.data.runs.length === 0 ? "没有运行记录" : <ul className="min-w-0">{runs.data.runs.map((run) => <RunRow key={run.id} botId={botId} run={run} />)}</ul>}</div> : null}
      </li>)}
    </ul>
    <AlertSettings />
    <WebhookList botId={botId} />
  </section>;
}

function RunRow({ botId, run }: { botId: string; run: LedgerRun }) {
  const source = run.source === "manual" ? "手动" : run.source === "schedule" ? "定时" : "";
  return <li className="min-w-0 max-w-full border-t border-line py-2 [overflow-wrap:anywhere]">
    <p>计划 {new Date(run.scheduledAt).toLocaleString()} · {runStateText(run.state)}{source ? ` · ${source}` : ""}</p>
    {run.startedAt ? <p>开始 {new Date(run.startedAt).toLocaleString()}{typeof run.durationMs === "number" ? ` · 耗时 ${formatDuration(run.durationMs)}` : ""}</p> : null}
    {typeof run.tokensUsed === "number" ? <p>token {run.tokensUsed}{typeof run.tokenBudget === "number" ? ` / ${run.tokenBudget}` : ""}</p> : null}
    {run.error ? <p>{run.error}</p> : null}
    {run.conversationId ? <a href={`/b/${encodeURIComponent(botId)}?conversationId=${encodeURIComponent(run.conversationId)}`}>查看对话</a> : null}
  </li>;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

type AlertView = {
  enabled: boolean;
  consecutiveFailureThreshold: number;
  stuckMinutes: number;
  cooldownMinutes: number;
  webhookEnabled: boolean;
  webhookUrl: string | null;
  morningDigestEnabled: boolean;
  morningDigestHour: number;
  morningDigestTimezone: string;
  lastDeliveryError: string | null;
};

function AlertSettings() {
  const client = useQueryClient();
  const settings = useQuery({ queryKey: ["routine-alerts"], queryFn: () => api<{ settings: AlertView }>("/api/routine-alerts/settings") });
  const current = settings.data?.settings;
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => api("/api/routine-alerts/settings", { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["routine-alerts"] }); },
  });
  return <details className="min-w-0 max-w-full">
    <summary className="cursor-pointer text-xs text-muted">告警与晨间汇总</summary>
    {settings.isLoading ? <p className="text-sm text-muted">加载中…</p> : null}
    {settings.error ? <p role="alert" className={alertClass}>{settings.error.message}</p> : null}
    {current ? <form className="grid min-w-0 gap-2 py-2 text-sm" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const secret = String(data.get("webhookSecret") ?? "").trim();
      save.mutate({
        enabled: data.get("enabled") === "on",
        consecutiveFailureThreshold: Number(data.get("consecutiveFailureThreshold")),
        stuckMinutes: Number(data.get("stuckMinutes")),
        cooldownMinutes: Number(data.get("cooldownMinutes")),
        webhookEnabled: data.get("webhookEnabled") === "on",
        webhookUrl: String(data.get("webhookUrl") ?? "").trim() || null,
        ...(secret ? { webhookSecret: secret } : {}),
        morningDigestEnabled: data.get("morningDigestEnabled") === "on",
        morningDigestHour: Number(data.get("morningDigestHour")),
        morningDigestTimezone: String(data.get("morningDigestTimezone") ?? "UTC"),
      });
    }}>
      <label className="flex min-w-0 items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={current.enabled} /> 开启例行告警</label>
      <label className="grid min-w-0 gap-1">连续失败阈值<input className="min-w-0" name="consecutiveFailureThreshold" type="number" min={1} defaultValue={current.consecutiveFailureThreshold} /></label>
      <label className="grid min-w-0 gap-1">卡死分钟<input className="min-w-0" name="stuckMinutes" type="number" min={1} defaultValue={current.stuckMinutes} /></label>
      <label className="grid min-w-0 gap-1">冷却分钟<input className="min-w-0" name="cooldownMinutes" type="number" min={1} defaultValue={current.cooldownMinutes} /></label>
      <label className="flex min-w-0 items-center gap-2"><input name="webhookEnabled" type="checkbox" defaultChecked={current.webhookEnabled} /> 外发告警</label>
      <label className="grid min-w-0 gap-1">外发地址<input className="min-w-0" name="webhookUrl" defaultValue={current.webhookUrl ?? ""} placeholder="https://" /></label>
      <label className="grid min-w-0 gap-1">外发密钥（留空则不改）<input className="min-w-0" name="webhookSecret" type="password" autoComplete="new-password" /></label>
      <label className="flex min-w-0 items-center gap-2"><input name="morningDigestEnabled" type="checkbox" defaultChecked={current.morningDigestEnabled} /> 晨间汇总</label>
      <label className="grid min-w-0 gap-1">小时<input className="min-w-0" name="morningDigestHour" type="number" min={0} max={23} defaultValue={current.morningDigestHour} /></label>
      <label className="grid min-w-0 gap-1">时区<input className="min-w-0" name="morningDigestTimezone" defaultValue={current.morningDigestTimezone} /></label>
      {current.lastDeliveryError ? <p role="alert" className={`${alertClass} [overflow-wrap:anywhere]`}>{current.lastDeliveryError}</p> : null}
      {save.error ? <p role="alert" className={alertClass}>{save.error.message}</p> : null}
      <button type="submit" className={primaryButton} disabled={save.isPending}>保存告警设置</button>
    </form> : null}
  </details>;
}

type WebhookItem = { id: string; name: string; promptTemplate: string; enabled: boolean; lastTriggeredAt: string | null; url: string };
type Delivery = { id: string; status: string; error: string | null; receivedAt: string; taskId: string | null; dedupeKey: string };

function WebhookList({ botId }: { botId: string }) {
  const client = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => { setSecret(null); setOpenId(null); }, [botId]);
  const hooks = useQuery({ queryKey: ["webhooks", botId], queryFn: () => api<{ webhooks: WebhookItem[] }>(`/api/bots/${encodeURIComponent(botId)}/webhooks`) });
  const deliveries = useQuery({ queryKey: ["webhook-deliveries", openId], enabled: openId !== null, queryFn: () => api<{ deliveries: Delivery[] }>(`/api/webhooks/${encodeURIComponent(openId!)}/deliveries`) });
  const create = useMutation({
    mutationFn: (body: { name: string; promptTemplate: string }) => api<{ secret: string }>(`/api/bots/${encodeURIComponent(botId)}/webhooks`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: async (created) => { setSecret(created.secret); formRef.current?.reset(); await client.invalidateQueries({ queryKey: ["webhooks", botId] }); },
  });
  const change = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "rotate" | "delete" | "disable" | "enable" }) => {
      if (action === "delete") return api(`/api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (action === "rotate") return api<{ secret: string }>(`/api/webhooks/${encodeURIComponent(id)}/rotate-secret`, { method: "POST" });
      return api(`/api/webhooks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ enabled: action === "enable" }) });
    },
    onSuccess: async (result) => {
      if (result && typeof result === "object" && "secret" in result && typeof result.secret === "string") setSecret(result.secret);
      await client.invalidateQueries({ queryKey: ["webhooks", botId] });
    },
  });
  return <details className="min-w-0 max-w-full">
    <summary className="cursor-pointer text-xs text-muted">事件触发</summary>
    <div className="grid min-w-0 gap-2 py-2 text-sm">
      {secret ? <p className="[overflow-wrap:anywhere]">密钥只显示这一次：<code>{secret}</code></p> : null}
      {hooks.error ? <p role="alert" className={alertClass}>{hooks.error.message}</p> : null}
      {create.error ? <p role="alert" className={alertClass}>{create.error.message}</p> : null}
      {change.error ? <p role="alert" className={alertClass}>{change.error.message}</p> : null}
      <form ref={formRef} className="grid min-w-0 gap-2" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        create.mutate({ name: String(data.get("name") ?? ""), promptTemplate: String(data.get("promptTemplate") ?? "") });
      }}>
        <input className="min-w-0" name="name" placeholder="名称" aria-label="事件名称" />
        <textarea className="min-w-0" name="promptTemplate" placeholder="收到事件后要做什么" aria-label="事件提示词" rows={2} />
        <button type="submit" className={secondaryButton} disabled={create.isPending}>创建事件触发</button>
      </form>
      <ul className="min-w-0">
        {hooks.data?.webhooks?.map((hook) => <li key={hook.id} className="min-w-0 border-t border-line py-2 [overflow-wrap:anywhere]">
          <p>{hook.name} · {hook.enabled ? "启用" : "停用"}</p>
          <p>接收地址 <code>POST {hook.url}</code></p>
          <div className="flex min-w-0 flex-wrap gap-2">
            <button type="button" className={secondaryButton} onClick={() => change.mutate({ id: hook.id, action: hook.enabled ? "disable" : "enable" })}>{hook.enabled ? "停用" : "启用"}</button>
            <button type="button" className={secondaryButton} onClick={() => change.mutate({ id: hook.id, action: "rotate" })}>轮换密钥</button>
            <button type="button" className={secondaryButton} onClick={() => setOpenId(openId === hook.id ? null : hook.id)}>投递记录</button>
            <button type="button" className={dangerButton} onClick={() => change.mutate({ id: hook.id, action: "delete" })}>删除</button>
          </div>
          {openId === hook.id ? <ul className="min-w-0">{deliveries.isLoading ? <li>加载中…</li> : deliveries.data?.deliveries?.length ? deliveries.data.deliveries.map((row) => <li key={row.id} className="[overflow-wrap:anywhere]">{new Date(row.receivedAt).toLocaleString()} · {deliveryText(row.status)}{row.error ? ` · ${row.error}` : ""}</li>) : <li>没有投递记录</li>}</ul> : null}
        </li>)}
      </ul>
    </div>
  </details>;
}

function deliveryText(status: string): string {
  if (status === "accepted") return "已接受";
  if (status === "failed") return "失败";
  return status;
}
