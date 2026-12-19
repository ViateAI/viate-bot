import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readQuotaForm } from "./quota-input.js";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, type Me } from "./api.js";
import type { AdminChannel } from "./admin-channels.js";
import { ChannelModelPicker, firstChannelModel } from "./model-picker.js";
import { ScanRow } from "./scan-row.js";
import { workPageFrame } from "./work-layout.js";

interface AdminUser {
  id: string | null;
  email: string;
  name: string;
  status: string;
  provisioned: boolean;
  machineState: string | null;
  botCount: number;
  tasks7d: number;
  subject: string | null;
  maxBots: number | null;
  maxConcurrentTasks: number | null;
  maxRoutines: number | null;
  taskTokenBudget: number | null;
  taskMaxSteps: number | null;
  taskMaxDurationSec: number | null;
  showProcess: boolean;
}

interface Template {
  id: string;
  name: string;
  description: string;
  instructions: string;
  defaultModel: string;
  defaultChannelId?: string | null;
  initialMemories: string[];
  welcome: string;
  spec?: { cpu: number; memMb: number; diskGb: number } | null;
  maxBots?: number | null;
  maxConcurrentTasks?: number | null;
  maxRoutines?: number | null;
  taskTokenBudget?: number | null;
  taskMaxSteps?: number | null;
  taskMaxDurationSec?: number | null;
  preinstalledAppIds?: string[] | null;
}

interface AdminCatalogApp {
  id: string;
  name: string;
  source: string;
  versions: Array<{ id: string; version: string; status: string; recommended: boolean }>;
}

interface InstalledAppResult {
  appId: string;
  status: string;
  pushId?: string;
  error?: string;
}

interface BatchResult {
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  results: Array<{
    target: { userId?: string; subject?: string; email?: string; name?: string };
    status: "succeeded" | "skipped" | "failed";
    userId?: string;
    botId?: string;
    email?: string;
    error?: string;
    apps?: InstalledAppResult[];
  }>;
}

interface AdminMachine {
  id: string;
  userId: string;
  email: string;
  state: string;
  spec: { cpu: number; memMb: number; diskGb: number };
  image: string;
  createdAt: string;
  lastHeartbeatAt: string | null;
  statusDetail?: string | null;
}

const field = "ui-field";
const button = "ui-btn";

function splitConfinePaths(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}
const alertClass = "ui-alert";
const machineButton = "ui-btn-ghost min-h-8 px-2.5 text-xs";
const defaultSpec = { cpu: 1, memMb: 1024, diskGb: 10 };

function appInstallText(status: string): string {
  if (status === "installed") return "已安装";
  if (status === "skipped_retired") return "已跳过（下架）";
  if (status === "failed") return "安装失败";
  return status;
}

function appInstallTone(status: string): string {
  if (status === "installed") return "text-ok";
  if (status === "failed") return "text-danger";
  return "text-muted";
}

function batchStatusText(status: string): string {
  if (status === "succeeded") return "成功";
  if (status === "skipped") return "跳过";
  if (status === "failed") return "失败";
  return status;
}

function batchStatusTone(status: string): string {
  if (status === "succeeded") return "text-ok";
  if (status === "failed") return "text-danger";
  return "text-muted";
}

interface ProvisionNumbers {
  maxBots: number;
  maxConcurrentTasks: number;
  maxRoutines: number;
  taskTokenBudget: number | null;
  taskMaxSteps: number | null;
  taskMaxDurationSec: number | null;
}

interface ProvisionDraft {
  templateId: string;
  spec: { cpu: number; memMb: number; diskGb: number } | null;
  maxBots: string | null;
  maxConcurrentTasks: string | null;
  maxRoutines: string | null;
  taskTokenBudget: string | null;
  taskMaxSteps: string | null;
  taskMaxDurationSec: string | null;
}

/** 全部留空表示沿用所选模板。 */
function emptyDraft(templateId: string): ProvisionDraft {
  return {
    templateId,
    spec: null,
    maxBots: null,
    maxConcurrentTasks: null,
    maxRoutines: null,
    taskTokenBudget: null,
    taskMaxSteps: null,
    taskMaxDurationSec: null,
  };
}

/** 空串表示沿用全局（发送 null），0 是有效值。 */
function optionalLimit(text: string): number | null | undefined {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return undefined;
  return Number(value);
}

function readProvisionNumbers(values: {
  maxBots: string;
  maxConcurrentTasks: string;
  maxRoutines: string;
  taskTokenBudget: string;
  taskMaxSteps: string;
  taskMaxDurationSec: string;
}): { numbers?: ProvisionNumbers; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const bots = Number(values.maxBots);
  const tasks = Number(values.maxConcurrentTasks);
  const routines = Number(values.maxRoutines);
  if (!values.maxBots.trim() || !Number.isInteger(bots) || bots < 1) errors.maxBots = "maxBots 必须是正整数";
  if (!values.maxConcurrentTasks.trim() || !Number.isInteger(tasks) || tasks < 1) errors.maxConcurrentTasks = "maxConcurrentTasks 必须是正整数";
  if (!values.maxRoutines.trim() || !Number.isInteger(routines) || routines < 0) errors.maxRoutines = "maxRoutines 必须是非负整数";
  const budget = optionalLimit(values.taskTokenBudget);
  if (budget === undefined) errors.taskTokenBudget = "token 预算必须是非负整数";
  const steps = optionalLimit(values.taskMaxSteps);
  if (steps === undefined) errors.taskMaxSteps = "步数上限必须是非负整数";
  const duration = optionalLimit(values.taskMaxDurationSec);
  if (duration === undefined) errors.taskMaxDurationSec = "时长上限必须是非负整数";
  if (Object.keys(errors).length > 0) return { errors };
  return {
    errors,
    numbers: {
      maxBots: bots,
      maxConcurrentTasks: tasks,
      maxRoutines: routines,
      taskTokenBudget: typeof budget === "number" ? budget : null,
      taskMaxSteps: typeof steps === "number" ? steps : null,
      taskMaxDurationSec: typeof duration === "number" ? duration : null,
    },
  };
}

function parseRoster(text: string): Array<{ email: string; name?: string }> {
  const rows: Array<{ email: string; name?: string }> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    const email = (comma < 0 ? line : line.slice(0, comma)).trim();
    const name = comma < 0 ? "" : line.slice(comma + 1).trim();
    if (!email) continue;
    rows.push(name ? { email, name } : { email });
  }
  return rows;
}

function installedApps(results: InstalledAppResult[] | undefined): ReactNode {
  if (!results || results.length === 0) return null;
  return (
    <ul data-testid="provision-apps" className="grid gap-0.5 text-xs">
      {results.map((item) => (
        <li key={`${item.appId}-${item.status}`} data-testid="provision-app" className="min-w-0 [overflow-wrap:anywhere]">
          {item.appId}：<span className={appInstallTone(item.status)}>{appInstallText(item.status)}</span>
          {item.error ? <span className="text-danger"> · {item.error}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function AdminLayout() {
  const me = useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/api/me") });
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const frame = workPageFrame(pathname) ?? "work-page";
  if (me.isPending) return <p className={`${frame} text-muted`}>正在确认登录…</p>;
  if (!me.data?.isAdmin) return <p data-testid="not-found" className={frame}>404 页面不存在</p>;
  return <Outlet />;
}

export function AdminNav() {
  const reviews = useQuery({ queryKey: ["admin-app-reviews"], queryFn: () => api<{ pendingCount: number }>("/api/admin/app-reviews") });
  const pending = reviews.data?.pendingCount ?? 0;
  return (
    <nav className="anav" aria-label="管理">
      <div className="anav-head">
        <h2 className="text-sm font-medium">管理</h2>
      </div>
      <AdminTab to="/admin" testId="admin-users-link">分诊 / 用户</AdminTab>
      <AdminTab to="/admin/machines" testId="admin-machines-link">机器</AdminTab>
      <AdminTab to="/admin/templates" testId="admin-templates-link">模板</AdminTab>
      <AdminTab to="/admin/channels" testId="admin-channels-link">渠道</AdminTab>
      <AdminTab to="/admin/settings" testId="admin-settings-link">设置</AdminTab>
      <AdminTab to="/admin/metrics" testId="admin-metrics-link">看板</AdminTab>
      <AdminTab to="/admin/audit" testId="admin-audit-link">审计</AdminTab>
      <AdminFeedLink />
      <AdminTab to="/admin/apps" testId="admin-apps-link">应用</AdminTab>
      <AdminTab to="/admin/app-reviews" testId="admin-reviews-link">
        应用审批{pending > 0 ? <span data-testid="publish-review-badge"> {pending}</span> : null}
      </AdminTab>
    </nav>
  );
}

function AdminTab({ to, testId, children }: { to: "/admin" | "/admin/machines" | "/admin/templates" | "/admin/channels" | "/admin/settings" | "/admin/metrics" | "/admin/audit" | "/admin/feed" | "/admin/apps" | "/admin/app-reviews"; testId: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      data-testid={testId}
      className="anav-link"
      activeOptions={{ exact: true, includeSearch: false }}
      activeProps={{ className: "anav-link is-active" }}
      inactiveProps={{ className: "anav-link" }}
    >
      {children}
    </Link>
  );
}

function AdminFeedLink() {
  const settings = useQuery({
    queryKey: ["admin-settings"],
    queryFn: () => api<{ feedEnabled?: boolean }>("/api/admin/settings"),
  });
  if (settings.data?.feedEnabled === false) return null;
  return <AdminTab to="/admin/feed" testId="admin-feed-link">动态</AdminTab>;
}

export function AdminUsers() {
  const queryClient = useQueryClient();
  const users = useQuery({ queryKey: ["admin-users"], queryFn: () => api<{ users: AdminUser[] }>("/api/admin/users") });
  const reviews = useQuery({ queryKey: ["admin-app-reviews"], queryFn: () => api<{ pendingCount: number }>("/api/admin/app-reviews") });
  const machines = useQuery({ queryKey: ["admin-machines"], queryFn: () => api<{ machines: Array<{ state: string }> }>("/api/admin/machines") });
  const templates = useQuery({ queryKey: ["admin-templates"], queryFn: () => api<{ templates: Template[] }>("/api/admin/templates") });
  const channelCatalog = useQuery({ queryKey: ["admin-channels"], queryFn: () => api<{ channels: AdminChannel[] }>("/api/admin/model-channels") });
  const settings = useQuery({
    queryKey: ["admin-settings"],
    queryFn: () => api<{
      integration: string;
      defaultChannel: string | null;
      provisionDefaults: { maxBots: number; maxConcurrentTasks: number; maxRoutines: number; models: string[] };
    }>("/api/admin/settings"),
  });
  const localChannels = (channelCatalog.data?.channels ?? [])
    .filter((channel) => channel.enabled)
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      isDefault: channel.isDefault,
      allowCustomModels: channel.allowCustomModels,
      models: channel.models.filter((model) => model.enabled).map((model) => ({ id: model.id, label: model.label || model.id, vision: model.vision })),
    }));
  const [userId, setUserId] = useState("");
  const [localChannelId, setLocalChannelId] = useState("");
  const [email, setEmail] = useState("");
  const [channelId, setChannelId] = useState("");
  const [templateId, setTemplateId] = useState("general");
  const [draft, setDraft] = useState<ProvisionDraft | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [installed, setInstalled] = useState<InstalledAppResult[]>([]);
  const [batchTargets, setBatchTargets] = useState<string[]>([]);
  const [batchRoster, setBatchRoster] = useState("");
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);
  const [batchMessage, setBatchMessage] = useState("");
  const [batchError, setBatchError] = useState("");
  const defaults = settings.data?.provisionDefaults;
  const selectedTemplate = (templates.data?.templates ?? []).find((item) => item.id === templateId);
  // 只有当前所选模板的草稿才生效。切换模板时未改过的字段回落到新模板；模板查询刷新时保留正在编辑的内容。
  const active = draft && draft.templateId === templateId ? draft : null;
  function patchDraft(patch: Partial<Omit<ProvisionDraft, "templateId">>) {
    setDraft((current) => ({ ...(current && current.templateId === templateId ? current : emptyDraft(templateId)), ...patch, templateId }));
  }
  const specValue = active?.spec ?? selectedTemplate?.spec ?? defaultSpec;
  const templateBots = selectedTemplate?.maxBots ?? null;
  const templateTasks = selectedTemplate?.maxConcurrentTasks ?? null;
  const templateRoutines = selectedTemplate?.maxRoutines ?? null;
  const botsValue = active?.maxBots ?? (templateBots === null ? (defaults ? String(defaults.maxBots) : "") : String(templateBots));
  const tasksValue = active?.maxConcurrentTasks ?? (templateTasks === null ? (defaults ? String(defaults.maxConcurrentTasks) : "") : String(templateTasks));
  const routinesValue = active?.maxRoutines ?? (templateRoutines === null ? (defaults ? String(defaults.maxRoutines) : "") : String(templateRoutines));
  const budgetValue = active?.taskTokenBudget ?? (selectedTemplate?.taskTokenBudget == null ? "" : String(selectedTemplate.taskTokenBudget));
  const stepsValue = active?.taskMaxSteps ?? (selectedTemplate?.taskMaxSteps == null ? "" : String(selectedTemplate.taskMaxSteps));
  const durationValue = active?.taskMaxDurationSec ?? (selectedTemplate?.taskMaxDurationSec == null ? "" : String(selectedTemplate.taskMaxDurationSec));
  const configuredModels = defaults?.models ?? [];
  const templateModel = selectedTemplate?.defaultModel.trim() ?? "";
  const hasDefaultLocal = localChannels.some((channel) => channel.isDefault);
  const selectedLocalChannel = localChannels.find((channel) => channel.id === localChannelId)
    ?? localChannels.find((channel) => channel.id === (selectedTemplate?.defaultChannelId ?? ""))
    ?? localChannels.find((channel) => channel.isDefault);
  const envModelDefault = configuredModels.length > 0
    ? (templateModel && configuredModels.includes(templateModel) ? templateModel : configuredModels[0] ?? "")
    : templateModel;
  const defaultModel = selectedLocalChannel
    ? (templateModel && (selectedLocalChannel.models.some((item) => item.id === templateModel) || selectedLocalChannel.allowCustomModels)
        ? templateModel
        : firstChannelModel(selectedLocalChannel))
    : envModelDefault;
  const modelValue = model ?? defaultModel;
  const provision = useMutation({
    mutationFn: () => {
      const selected = users.data?.users.find((user) => (user.id ? `local:${user.id}` : `directory:${user.subject}`) === userId);
      if (!selected && !email.trim()) throw new Error("请选择用户或输入邮箱");
      const nextErrors: Record<string, string> = {};
      const read = readProvisionNumbers({
        maxBots: botsValue,
        maxConcurrentTasks: tasksValue,
        maxRoutines: routinesValue,
        taskTokenBudget: budgetValue,
        taskMaxSteps: stepsValue,
        taskMaxDurationSec: durationValue,
      });
      Object.assign(nextErrors, read.errors);
      if (!modelValue.trim()) nextErrors.model = "没有可用模型";
      else if (selectedLocalChannel) {
        if (!selectedLocalChannel.allowCustomModels && !selectedLocalChannel.models.some((item) => item.id === modelValue)) {
          nextErrors.model = `模型不在渠道可用列表内: ${modelValue}`;
        }
      } else if (configuredModels.length > 0 && !configuredModels.includes(modelValue)) nextErrors.model = `模型不在白名单内: ${modelValue}`;
      setFieldErrors(nextErrors);
      if (!read.numbers || Object.keys(nextErrors).length > 0) throw new Error("请修正标出的字段");
      const numbers = read.numbers;
      const provisionChannel = localChannels.length > 0
        ? (localChannelId.trim() || undefined)
        : (channelId.trim() || settings.data?.defaultChannel || undefined);
      return api<{ apps?: InstalledAppResult[] }>("/api/admin/users/provision", {
        method: "POST",
        body: JSON.stringify({
          ...(selected?.id ? { userId: selected.id } : {}),
          ...(selected?.subject ? { subject: selected.subject, email: selected.email, name: selected.name } : {}),
          ...(!selected ? { email: email.trim() } : {}),
          ...(provisionChannel ? { channelId: provisionChannel } : {}),
          spec: specValue,
          templateId: templateId || "general",
          model: modelValue,
          maxBots: numbers.maxBots,
          maxConcurrentTasks: numbers.maxConcurrentTasks,
          maxRoutines: numbers.maxRoutines,
          taskTokenBudget: numbers.taskTokenBudget,
          taskMaxSteps: numbers.taskMaxSteps,
          taskMaxDurationSec: numbers.taskMaxDurationSec,
        }),
      });
    },
    onSuccess: async (result) => {
      setMessage("已开通");
      setError("");
      setInstalled(Array.isArray(result?.apps) ? result.apps : []);
      await queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
    onError: (caught: Error) => {
      setMessage("");
      setInstalled([]);
      setError(caught.message);
    },
  });
  const quota = useMutation({
    mutationFn: (input: { id: string; maxBots: number; maxConcurrentTasks: number; maxRoutines: number; taskTokenBudget: number | null; taskMaxSteps: number | null; taskMaxDurationSec: number | null }) =>
      api(`/api/admin/users/${input.id}/quota`, {
        method: "PATCH",
        body: JSON.stringify({
          maxBots: input.maxBots,
          maxConcurrentTasks: input.maxConcurrentTasks,
          maxRoutines: input.maxRoutines,
          taskTokenBudget: input.taskTokenBudget,
          taskMaxSteps: input.taskMaxSteps,
          taskMaxDurationSec: input.taskMaxDurationSec,
        }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
  });
  const processDetail = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      api(`/api/admin/users/${input.id}/process-detail`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: input.enabled }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
  });
  const unprovisioned = (users.data?.users ?? []).filter((user) => !user.provisioned);
  const userKey = (user: AdminUser) => (user.id ? `local:${user.id}` : `directory:${user.subject}`);
  const batch = useMutation({
    mutationFn: () => {
      const nextErrors: Record<string, string> = {};
      const read = readProvisionNumbers({
        maxBots: botsValue,
        maxConcurrentTasks: tasksValue,
        maxRoutines: routinesValue,
        taskTokenBudget: budgetValue,
        taskMaxSteps: stepsValue,
        taskMaxDurationSec: durationValue,
      });
      Object.assign(nextErrors, read.errors);
      if (!modelValue.trim()) nextErrors.model = "没有可用模型";
      else if (selectedLocalChannel) {
        if (!selectedLocalChannel.allowCustomModels && !selectedLocalChannel.models.some((item) => item.id === modelValue)) {
          nextErrors.model = `模型不在渠道可用列表内: ${modelValue}`;
        }
      } else if (configuredModels.length > 0 && !configuredModels.includes(modelValue)) nextErrors.model = `模型不在白名单内: ${modelValue}`;
      const targets: Array<{ userId?: string; subject?: string; email?: string; name?: string }> = unprovisioned
        .filter((user) => batchTargets.includes(userKey(user)))
        .map((user) => (user.id ? { userId: user.id } : { ...(user.subject ? { subject: user.subject } : {}), email: user.email, name: user.name }));
      targets.push(...parseRoster(batchRoster));
      if (targets.length === 0) nextErrors.targets = "请至少选择一个未开通用户或输入名单";
      setFieldErrors(nextErrors);
      if (!read.numbers || Object.keys(nextErrors).length > 0) throw new Error("请修正标出的字段");
      const numbers = read.numbers;
      const channel = localChannels.length > 0
        ? localChannelId.trim()
        : channelId.trim() || settings.data?.defaultChannel || "";
      return api<BatchResult>("/api/admin/users/provision-batch", {
        method: "POST",
        body: JSON.stringify({
          templateId: templateId || "general",
          ...(channel ? { channelId: channel } : {}),
          model: modelValue,
          spec: specValue,
          maxBots: numbers.maxBots,
          maxConcurrentTasks: numbers.maxConcurrentTasks,
          maxRoutines: numbers.maxRoutines,
          taskTokenBudget: numbers.taskTokenBudget,
          taskMaxSteps: numbers.taskMaxSteps,
          taskMaxDurationSec: numbers.taskMaxDurationSec,
          installApps: true,
          targets,
        }),
      });
    },
    onSuccess: async (result) => {
      setBatchResult(result);
      setBatchMessage(`共 ${result.total} 人：成功 ${result.succeeded}，跳过 ${result.skipped}，失败 ${result.failed}`);
      setBatchError("");
      await queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
    onError: (caught: Error) => {
      setBatchResult(null);
      setBatchMessage("");
      setBatchError(caught.message);
    },
  });

  return (
    <div className="work-page grid min-w-0 gap-6">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">用户</h1>
      </div>
      <div className="triage" data-testid="admin-triage">
        <Link to="/admin/app-reviews" className={reviews.data && reviews.data.pendingCount > 0 ? "triage-amber" : ""}>待审发布 <strong>{reviews.data ? reviews.data.pendingCount : "…"}</strong></Link>
        <Link to="/admin/machines" className={machines.data && machines.data.machines.some((item) => item.state === "error") ? "triage-bad" : ""}>异常机器 <strong>{machines.data ? machines.data.machines.filter((item) => item.state === "error").length : "…"}</strong></Link>
        <a href="#provision" className={users.data && users.data.users.some((user) => !user.provisioned) ? "triage-info" : ""}>已登录未开通 <strong>{users.data ? users.data.users.filter((user) => !user.provisioned).length : "…"}</strong></a>
      </div>
      <form
        id="provision"
        className="grid min-w-0 gap-3.5 rounded-xl border border-line bg-surface p-4 md:grid-cols-4"
        onSubmit={(event) => {
          event.preventDefault();
          provision.mutate();
        }}
      >
        <h2 className="text-sm font-semibold md:col-span-4">开通新用户</h2>
        <label className="grid min-w-0 gap-1 text-sm">
          用户
          <select data-testid="provision-user" className={`${field} w-full min-w-0`} value={userId} onChange={(event) => { setUserId(event.target.value); setEmail(""); }} required={!email.trim()}>
            <option value="">选择用户</option>
            {(users.data?.users ?? []).filter((user) => !user.provisioned).map((user) => (
              <option key={user.id ?? user.subject} value={user.id ? `local:${user.id}` : `directory:${user.subject}`}>
                {user.email}
              </option>
            ))}
          </select>
        </label>
        {settings.data?.integration === "none" ? (
          <label className="grid gap-1 text-sm">
            或按邮箱预开通
            <input data-testid="provision-email" type="email" className={field} value={email} onChange={(event) => { setEmail(event.target.value); setUserId(""); }} />
          </label>
        ) : null}
        <label className="grid min-w-0 gap-1 text-sm">
          模板
          <select
            data-testid="provision-template"
            className={`${field} w-full min-w-0`}
            value={templateId}
            onChange={(event) => {
              setTemplateId(event.target.value);
              setDraft(null);
              setModel(null);
            }}
          >
            {(templates.data?.templates ?? []).map((template) => (
              <option key={template.id} value={template.id}>
                {template.name}
              </option>
            ))}
          </select>
        </label>
        {localChannels.length > 0 ? (
          <>
            <ChannelModelPicker
              channels={localChannels}
              channelId={localChannelId}
              model={modelValue}
              onChange={(next) => {
                setLocalChannelId(next.channelId);
                setModel(next.model || null);
              }}
              prefix="provision"
              allowEmptyChannel
              emptyChannelLabel="按模板 / 默认渠道"
              error={fieldErrors.model}
            />
            {!hasDefaultLocal && !selectedTemplate?.defaultChannelId ? (
              <p className="text-xs text-muted md:col-span-4">当前没有启用的全站默认渠道；未显式选择渠道时将按环境变量兜底。</p>
            ) : null}
          </>
        ) : (
          <>
            <label className="grid gap-1 text-sm">
              渠道 ID（留空使用默认渠道）
              <input data-testid="provision-channel" className={field} value={channelId} placeholder={settings.data?.defaultChannel ?? "用户的首个授权渠道"} onChange={(event) => setChannelId(event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm">
              模型
              {configuredModels.length > 0 ? (
                <select data-testid="provision-model" className={field} value={modelValue} onChange={(event) => setModel(event.target.value)}>
                  {configuredModels.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              ) : (
                <input data-testid="provision-model" className={field} value={modelValue} onChange={(event) => setModel(event.target.value)} />
              )}
              {fieldErrors.model ? <span className="text-danger">{fieldErrors.model}</span> : null}
            </label>
          </>
        )}
        <label className="grid gap-1 text-sm">
          bot 数
          <input data-testid="provision-bots" className={field} value={botsValue} onChange={(event) => patchDraft({ maxBots: event.target.value })} />
          {fieldErrors.maxBots ? <span className="text-danger">{fieldErrors.maxBots}</span> : null}
        </label>
        <label className="grid gap-1 text-sm">
          并发任务
          <input data-testid="provision-tasks" className={field} value={tasksValue} onChange={(event) => patchDraft({ maxConcurrentTasks: event.target.value })} />
          {fieldErrors.maxConcurrentTasks ? <span className="text-danger">{fieldErrors.maxConcurrentTasks}</span> : null}
        </label>
        <label className="grid gap-1 text-sm">
          定时任务
          <input data-testid="provision-routines" className={field} value={routinesValue} onChange={(event) => patchDraft({ maxRoutines: event.target.value })} />
          {fieldErrors.maxRoutines ? <span className="text-danger">{fieldErrors.maxRoutines}</span> : null}
        </label>
        <label className="grid gap-1 text-sm">
          单任务 token 预算（留空用全局值）
          <input data-testid="provision-budget" className={field} value={budgetValue} placeholder="沿用全局" onChange={(event) => patchDraft({ taskTokenBudget: event.target.value })} />
          {fieldErrors.taskTokenBudget ? <span className="text-danger">{fieldErrors.taskTokenBudget}</span> : null}
        </label>
        <label className="grid gap-1 text-sm">
          单任务步数上限（留空用全局值，0 表示不限制）
          <input data-testid="provision-steps" className={field} value={stepsValue} placeholder="沿用全局" onChange={(event) => patchDraft({ taskMaxSteps: event.target.value })} />
          {fieldErrors.taskMaxSteps ? <span className="text-danger">{fieldErrors.taskMaxSteps}</span> : null}
        </label>
        <label className="grid gap-1 text-sm">
          单任务时长上限秒（留空用全局值，0 表示不限制）
          <input data-testid="provision-duration" className={field} value={durationValue} placeholder="沿用全局" onChange={(event) => patchDraft({ taskMaxDurationSec: event.target.value })} />
          {fieldErrors.taskMaxDurationSec ? <span className="text-danger">{fieldErrors.taskMaxDurationSec}</span> : null}
        </label>
        {(["cpu", "memMb", "diskGb"] as const).map((key) => (
          <label key={key} className="grid gap-1 text-sm">
            {{ cpu: "CPU", memMb: "内存 MB", diskGb: "磁盘 GB" }[key]}
            <input data-testid={`provision-${key}`} type="number" min={key === "cpu" ? 0.1 : 1} step={key === "cpu" ? 0.1 : 1} required className={field} value={specValue[key]} onChange={(event) => patchDraft({ spec: { ...specValue, [key]: Number(event.target.value) } })} />
          </label>
        ))}
        <div className="flex items-end">
          <button data-testid="provision-submit" className={button} type="submit" disabled={provision.isPending}>
            开通
          </button>
        </div>
        {message ? <p data-testid="provision-result" className="self-end text-sm text-ok">{message}</p> : null}
        {error ? <p className="self-end text-sm text-danger">{error}</p> : null}
        {installed.length > 0 ? <div className="self-start">{installedApps(installed)}</div> : null}
      </form>
      <form
        id="batch"
        data-testid="batch-form"
        className="grid min-w-0 gap-3.5 rounded-xl border border-line bg-surface p-4"
        onSubmit={(event) => {
          event.preventDefault();
          batch.mutate();
        }}
      >
        <h2 className="text-sm font-semibold">批量开通</h2>
        <p className="text-sm text-muted">使用上方所选模板、模型、渠道、规格与配额，并为每人预装模板里勾选的应用。</p>
        {unprovisioned.length === 0 ? <p className="text-sm text-muted">没有未开通的用户</p> : (
          <ul className="grid gap-1 text-sm sm:grid-cols-2">
            {unprovisioned.map((user) => {
              const key = userKey(user);
              return (
                <li key={key}>
                  <label className="flex items-center gap-2">
                    <input
                      data-testid="batch-user"
                      type="checkbox"
                      value={key}
                      checked={batchTargets.includes(key)}
                      onChange={(event) => setBatchTargets((current) => (event.target.checked ? [...current, key] : current.filter((item) => item !== key)))}
                    />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{user.email}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        {settings.data?.integration !== "viate" ? (
          <label className="grid gap-1 text-sm">
            名单（每行 email 或 email,name）
            <textarea data-testid="batch-roster" className={`${field} min-h-24`} placeholder={"ada@example.com\nbob@example.com, 鲍勃"} value={batchRoster} onChange={(event) => setBatchRoster(event.target.value)} />
          </label>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <button data-testid="batch-submit" className={button} type="submit" disabled={batch.isPending}>
            批量开通
          </button>
          {fieldErrors.targets ? <p data-testid="batch-error" className="text-sm text-danger">{fieldErrors.targets}</p> : null}
          {batchError ? <p role="alert" className={alertClass}>{batchError}</p> : null}
        </div>
        {batchMessage ? <p data-testid="batch-summary" className="text-sm text-ok">{batchMessage}</p> : null}
        {batchResult && batchResult.results.length > 0 ? (
          <ul data-testid="batch-result" className="grid gap-2 text-sm">
            {batchResult.results.map((item, index) => (
              <li key={`${item.email ?? item.target.email ?? item.target.userId ?? item.target.subject ?? index}`} data-testid="batch-row" className="grid gap-1 rounded-lg border border-line bg-canvas p-2">
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                  {item.email ?? item.target.email ?? item.target.subject ?? item.userId ?? item.target.userId ?? "未命名"}
                </span>
                <span className={batchStatusTone(item.status)}>{batchStatusText(item.status)}</span>
                {item.error ? <span className="text-danger [overflow-wrap:anywhere]">{item.error}</span> : null}
                {installedApps(item.apps)}
              </li>
            ))}
          </ul>
        ) : null}
      </form>
      {users.isPending ? <p className="text-sm text-muted">正在加载用户…</p> : null}
      {users.isError ? <p role="alert" className={alertClass}>{users.error.message}</p> : null}
      {users.data && users.data.users.length === 0 ? <p className="text-sm text-muted">没有用户</p> : null}
      <div className="@container relative min-w-0 overflow-x-auto rounded-xl border border-line bg-canvas p-3">
        <table className="vb-user-table text-left text-sm">
          <thead className="bg-surface text-muted">
            <tr>
              <th id="vb-user-email" scope="col" className="py-2">邮箱</th>
              <th id="vb-user-name" scope="col">名字</th>
              <th id="vb-user-status" scope="col">状态</th>
              <th id="vb-user-provision" scope="col">开通</th>
              <th id="vb-user-machine" scope="col">机器</th>
              <th id="vb-user-bots" scope="col">bot</th>
              <th id="vb-user-tasks" scope="col">近 7 天任务</th>
              <th id="vb-user-quota" scope="col">配额</th>
            </tr>
          </thead>
          <tbody>
            {(users.data?.users ?? []).map((user) => (
              <tr key={user.id ?? user.subject ?? user.email} data-testid="user-row" className="border-t border-line">
                <UserCell id="vb-user-email">{user.email}</UserCell>
                <UserCell id="vb-user-name" label="名字" className="text-muted">{user.name}</UserCell>
                <UserCell id="vb-user-status" label="状态">{user.status}</UserCell>
                <UserCell id="vb-user-provision" label="开通" className="text-muted">{user.provisioned ? "已开通" : "未开通"}</UserCell>
                <UserCell id="vb-user-machine" label="机器" className="text-muted">{user.machineState ?? "无"}</UserCell>
                <UserCell id="vb-user-bots" label="bot" className="text-muted">{user.botCount}</UserCell>
                <UserCell id="vb-user-tasks" label="近 7 天任务" className="text-muted">{user.tasks7d}</UserCell>
                <td headers="vb-user-quota">
                  {user.id && user.provisioned ? (
                    <>
                      <span className="vb-user-label text-muted">配额</span>
                      <QuotaEditor
                        user={user}
                        onSave={(values) => quota.mutate({ id: user.id ?? "", ...values })}
                        onProcess={(enabled) => processDetail.mutate({ id: user.id ?? "", enabled })}
                      />
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function UserCell({ id, label, className, children }: { id: string; label?: string; className?: string; children: ReactNode }) {
  return <td headers={id} className={className}>{label ? <span className="vb-user-label text-muted">{label} </span> : null}{children}</td>;
}

function QuotaEditor({
  user,
  onSave,
  onProcess,
}: {
  user: AdminUser;
  onSave: (values: { maxBots: number; maxConcurrentTasks: number; maxRoutines: number; taskTokenBudget: number | null; taskMaxSteps: number | null; taskMaxDurationSec: number | null }) => void;
  onProcess: (enabled: boolean) => void;
}) {
  const [maxBots, setMaxBots] = useState(String(user.maxBots ?? 5));
  const [maxConcurrentTasks, setMaxConcurrentTasks] = useState(String(user.maxConcurrentTasks ?? 2));
  const [maxRoutines, setMaxRoutines] = useState(String(user.maxRoutines ?? 10));
  const [taskTokenBudget, setTaskTokenBudget] = useState(user.taskTokenBudget === null || user.taskTokenBudget === undefined ? "" : String(user.taskTokenBudget));
  const [taskMaxSteps, setTaskMaxSteps] = useState(user.taskMaxSteps === null || user.taskMaxSteps === undefined ? "" : String(user.taskMaxSteps));
  const [taskMaxDurationSec, setTaskMaxDurationSec] = useState(user.taskMaxDurationSec === null || user.taskMaxDurationSec === undefined ? "" : String(user.taskMaxDurationSec));
  const [quotaError, setQuotaError] = useState("");
  return (
    <div className="grid gap-2">
    <form
      data-testid="quota-editor"
      className="quota-grid"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const values = readQuotaForm({
            maxBots,
            maxConcurrentTasks,
            maxRoutines,
            taskTokenBudget,
            taskMaxSteps,
            taskMaxDurationSec,
          });
          setQuotaError("");
          onSave(values);
        } catch (caught) {
          setQuotaError(caught instanceof Error ? caught.message : "必须是非负整数");
        }
      }}
    >
      <label className="grid gap-1 text-xs text-muted">bot <input data-testid="quota-bots" className={`${field} w-full`} value={maxBots} onChange={(event) => setMaxBots(event.target.value)} /></label>
      <label className="grid gap-1 text-xs text-muted">并发 <input data-testid="quota-tasks" className={`${field} w-full`} value={maxConcurrentTasks} onChange={(event) => setMaxConcurrentTasks(event.target.value)} /></label>
      <label className="grid gap-1 text-xs text-muted">定时 <input data-testid="quota-routines" className={`${field} w-full`} value={maxRoutines} onChange={(event) => setMaxRoutines(event.target.value)} /></label>
      <label className="grid gap-1 text-xs text-muted">预算 <input data-testid="quota-budget" className={`${field} w-full`} placeholder="沿用全局" value={taskTokenBudget} onChange={(event) => setTaskTokenBudget(event.target.value)} /></label>
      <label className="grid gap-1 text-xs text-muted">步数 <input data-testid="quota-steps" className={`${field} w-full`} placeholder="沿用全局" value={taskMaxSteps} onChange={(event) => setTaskMaxSteps(event.target.value)} /></label>
      <label className="grid gap-1 text-xs text-muted">时长秒 <input data-testid="quota-duration" className={`${field} w-full`} placeholder="沿用全局" value={taskMaxDurationSec} onChange={(event) => setTaskMaxDurationSec(event.target.value)} /></label>
      <button className="ui-btn-ghost text-sm" type="submit">保存</button>
      {quotaError ? <p role="alert" className="text-xs text-danger">{quotaError}</p> : null}
    </form>
    <label className="flex items-center gap-2 text-xs text-secondary">
      <input data-testid="process-detail" type="checkbox" checked={user.showProcess} onChange={(event) => onProcess(event.target.checked)} />
      显示详细过程
    </label>
    </div>
  );
}

export function AdminMachines({ initialDeleteId = "" }: { initialDeleteId?: string } = {}) {
  const queryClient = useQueryClient();
  const machines = useQuery({ queryKey: ["admin-machines"], queryFn: () => api<{ machines: AdminMachine[] }>("/api/admin/machines") });
  const [confirmation, setConfirmation] = useState(initialDeleteId ? { id: initialDeleteId, email: "" } : null);
  const [error, setError] = useState("");
  const [stats, setStats] = useState("");
  useEffect(() => {
    const listed = machines.data?.machines;
    if (listed) setConfirmation((current) => current && !listed.some((item) => item.id === current.id) ? null : current);
  }, [machines.data]);
  const run = useMutation({
    mutationFn: (input: { id: string; action: string; body?: unknown }) =>
      api(`/api/admin/machines/${input.id}/${input.action}`, {
        method: "POST",
        ...(input.body ? { body: JSON.stringify(input.body) } : { body: "{}" }),
      }),
    onSuccess: async (_, { id, action }) => {
      if (action === "delete") setConfirmation((current) => current?.id === id ? null : current);
      setError("");
      await queryClient.invalidateQueries({ queryKey: ["admin-machines"] });
      await queryClient.invalidateQueries({ queryKey: ["admin-audit"] });
    },
    onError: async (caught: Error) => {
      setError(caught.message);
      await queryClient.invalidateQueries({ queryKey: ["admin-audit"] });
    },
  });

  function onDelete(event: FormEvent) {
    event.preventDefault();
    if (!confirmation) return;
    run.mutate({ id: confirmation.id, action: "delete", body: { email: confirmation.email } });
  }

  return (
    <div className="work-page grid min-w-0 gap-6">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">机器</h1>
        <Link to="/admin/audit" className="text-sm text-primary">查看审计日志</Link>
      </div>
      {machines.isPending ? <p className="text-sm text-muted">正在加载机器…</p> : null}
      {machines.isError ? <p role="alert" className={alertClass}>{machines.error.message}</p> : null}
      {machines.data && machines.data.machines.length === 0 ? <p className="text-sm text-muted">没有机器</p> : null}
      <ul className="rounded-xl border border-line bg-surface px-3">
        {(machines.data?.machines ?? []).map((machine) => (
          <li key={machine.id} data-testid="machine-row" className="text-sm">
            <ScanRow
              tone="dark"
              subject={machine.email}
              status={<span className={machineTone(machine.state)}>{machine.state}</span>}
              meta={<span>{machine.spec.cpu} CPU / {machine.spec.memMb} MB · {machine.image} · {machine.createdAt} · 健康检查 {machine.lastHeartbeatAt ?? "无"}{machine.statusDetail ? <span data-testid="machine-status-detail" className="text-danger"> · {machine.statusDetail}</span> : null}</span>}
              actions={<>
                <button data-testid="machine-stop" className={machineButton} type="button" onClick={() => run.mutate({ id: machine.id, action: "stop" })}>停止</button>
                <button data-testid="machine-start" className={machineButton} type="button" onClick={() => run.mutate({ id: machine.id, action: "start" })}>启动</button>
                <button className={machineButton} type="button" onClick={() => run.mutate({ id: machine.id, action: "restart" })}>重启</button>
                <button className={machineButton} type="button" onClick={() => run.mutate({ id: machine.id, action: "rebuild" })}>重建</button>
                <button data-testid="machine-delete" className={machineButton} type="button" onClick={() => setConfirmation({ id: machine.id, email: "" })}>删除</button>
                <button
                  data-testid={`machine-stats-${machine.id}`}
                  className={machineButton}
                  type="button"
                  onClick={() => {
                    void api<{ cpuPct: number; memMb: number }>(`/api/admin/machines/${machine.id}/stats`).then((result) => {
                      setStats(`${machine.email} CPU ${result.cpuPct}% 内存 ${result.memMb} MB`);
                    });
                  }}
                >
                  占用
                </button>
              </>}
            />
            {confirmation?.id === machine.id ? (
              <form className="mb-3 grid max-w-xl gap-3 rounded-xl border border-danger-border bg-danger-bg p-4" onSubmit={onDelete}>
                <p className="text-sm font-medium text-danger">删除 {machine.email} 的机器</p>
                <label className="grid gap-1 text-sm">
                  确认邮箱
                  <input data-testid="machine-delete-email" className={field} value={confirmation.email} onChange={(event) => setConfirmation({ id: machine.id, email: event.target.value })} />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button data-testid="machine-delete-submit" className="ui-btn-danger" type="submit">确认删除</button>
                  <button className={machineButton} type="button" onClick={() => setConfirmation(null)}>取消</button>
                </div>
              </form>
            ) : null}
          </li>
        ))}
      </ul>
      {error ? <p data-testid="machine-delete-error" className="text-sm text-danger">{error}</p> : null}
      {stats ? <p data-testid="machine-stats">{stats}</p> : null}
    </div>
  );
}

function machineTone(state: string): string {
  const base = "inline-flex max-w-full rounded-full px-2 py-0.5 text-xs font-medium";
  if (state === "error") return `${base} bg-danger-bg text-danger`;
  if (state === "running" || state === "运行中") return `${base} bg-ok-bg text-ok`;
  return `${base} bg-hover text-muted`;
}

interface TemplateResourceDraft {
  cpu: string;
  memMb: string;
  diskGb: string;
  maxBots: string;
  maxConcurrentTasks: string;
  maxRoutines: string;
  taskTokenBudget: string;
  taskMaxSteps: string;
  taskMaxDurationSec: string;
  appIds: string[];
}

interface ParsedResource {
  spec: { cpu: number; memMb: number; diskGb: number } | null;
  maxBots: number | null;
  maxConcurrentTasks: number | null;
  maxRoutines: number | null;
  taskTokenBudget: number | null;
  taskMaxSteps: number | null;
  taskMaxDurationSec: number | null;
  appIds: string[];
}

function emptyResourceDraft(): TemplateResourceDraft {
  return { cpu: "", memMb: "", diskGb: "", maxBots: "", maxConcurrentTasks: "", maxRoutines: "", taskTokenBudget: "", taskMaxSteps: "", taskMaxDurationSec: "", appIds: [] };
}

function resourceDraftFrom(template: Template): TemplateResourceDraft {
  const text = (value: number | null | undefined) => (value === null || value === undefined ? "" : String(value));
  return {
    cpu: template.spec ? String(template.spec.cpu) : "",
    memMb: template.spec ? String(template.spec.memMb) : "",
    diskGb: template.spec ? String(template.spec.diskGb) : "",
    maxBots: text(template.maxBots),
    maxConcurrentTasks: text(template.maxConcurrentTasks),
    maxRoutines: text(template.maxRoutines),
    taskTokenBudget: text(template.taskTokenBudget),
    taskMaxSteps: text(template.taskMaxSteps),
    taskMaxDurationSec: text(template.taskMaxDurationSec),
    appIds: template.preinstalledAppIds ?? [],
  };
}

/** 解析模板资源字段。留空表示不设置（创建时省略，PATCH 时发送 null 清除）。 */
function parseResource(draft: TemplateResourceDraft): { parsed?: ParsedResource; error?: string } {
  const specFields = [draft.cpu, draft.memMb, draft.diskGb].map((text) => text.trim());
  const filledSpec = specFields.filter((text) => text !== "").length;
  if (filledSpec > 0 && filledSpec < specFields.length) return { error: "CPU、内存 MB、磁盘 GB 需要同时填写或全部留空" };
  let spec: ParsedResource["spec"] = null;
  if (filledSpec === specFields.length) {
    const cpu = Number(draft.cpu.trim());
    const memMb = Number(draft.memMb.trim());
    const diskGb = Number(draft.diskGb.trim());
    if (![cpu, memMb, diskGb].every((value) => Number.isFinite(value))) return { error: "CPU、内存、磁盘必须是数字" };
    if (!(cpu > 0 && memMb > 0 && diskGb > 0)) return { error: "CPU、内存、磁盘必须是正数" };
    spec = { cpu, memMb, diskGb };
  }
  const numberFields = [
    ["maxBots", "bot 数上限", draft.maxBots],
    ["maxConcurrentTasks", "并发任务上限", draft.maxConcurrentTasks],
    ["maxRoutines", "定时任务上限", draft.maxRoutines],
    ["taskTokenBudget", "单任务 token 预算", draft.taskTokenBudget],
    ["taskMaxSteps", "单任务步数上限", draft.taskMaxSteps],
    ["taskMaxDurationSec", "单任务时长上限秒", draft.taskMaxDurationSec],
  ] as const;
  const limits: Record<string, number | null> = {};
  for (const [key, label, text] of numberFields) {
    const value = text.trim();
    if (value === "") {
      limits[key] = null;
      continue;
    }
    if (!/^\d+$/.test(value)) return { error: `${label}必须是非负整数` };
    if ((key === "maxBots" || key === "maxConcurrentTasks") && Number(value) < 1) return { error: `${label}必须是正整数` };
    limits[key] = Number(value);
  }
  return {
    parsed: {
      spec,
      maxBots: limits.maxBots ?? null,
      maxConcurrentTasks: limits.maxConcurrentTasks ?? null,
      maxRoutines: limits.maxRoutines ?? null,
      taskTokenBudget: limits.taskTokenBudget ?? null,
      taskMaxSteps: limits.taskMaxSteps ?? null,
      taskMaxDurationSec: limits.taskMaxDurationSec ?? null,
      appIds: draft.appIds,
    },
  };
}

function limitText(value: number | null | undefined): string {
  return value === null || value === undefined ? "默认" : String(value);
}

const templateNumberFields = [
  { key: "cpu", label: "CPU", hint: "留空省略" },
  { key: "memMb", label: "内存 MB", hint: "留空省略" },
  { key: "diskGb", label: "磁盘 GB", hint: "留空省略" },
  { key: "maxBots", label: "bot 数上限", hint: "留空沿用全局" },
  { key: "maxConcurrentTasks", label: "并发任务上限", hint: "留空沿用全局" },
  { key: "maxRoutines", label: "定时任务上限", hint: "留空沿用全局" },
  { key: "taskTokenBudget", label: "单任务 token 预算", hint: "留空沿用全局，0 表示不限制" },
  { key: "taskMaxSteps", label: "单任务步数上限", hint: "留空沿用全局，0 表示不限制" },
  { key: "taskMaxDurationSec", label: "单任务时长上限秒", hint: "留空沿用全局，0 表示不限制" },
] as const satisfies ReadonlyArray<{ key: Exclude<keyof TemplateResourceDraft, "appIds">; label: string; hint: string }>;

function TemplateResourceFields({
  draft,
  onChange,
  catalog,
  prefix,
}: {
  draft: TemplateResourceDraft;
  onChange: (next: TemplateResourceDraft) => void;
  catalog: AdminCatalogApp[];
  prefix: string;
}) {
  return (
    <>
      <div className="grid gap-3 md:grid-cols-3">
        {templateNumberFields.map((item) => (
          <label key={item.key} className="grid gap-1 text-sm">
            {item.label}
            <input
              data-testid={`${prefix}-${item.key}`}
              className={field}
              inputMode="numeric"
              placeholder={item.hint}
              value={draft[item.key]}
              onChange={(event) => onChange({ ...draft, [item.key]: event.target.value })}
            />
          </label>
        ))}
      </div>
      <fieldset className="grid min-w-0 gap-2">
        <legend className="text-sm">预装应用</legend>
        {catalog.length === 0 ? (
          <p className="text-sm text-muted">没有可预装的应用</p>
        ) : (
          <div className="grid gap-1 sm:grid-cols-2">
            {catalog.map((app) => (
              <label key={app.id} className="flex items-center gap-2 text-sm">
                <input
                  data-testid={`${prefix}-app`}
                  type="checkbox"
                  value={app.id}
                  checked={draft.appIds.includes(app.id)}
                  onChange={(event) => onChange({ ...draft, appIds: event.target.checked ? [...draft.appIds, app.id] : draft.appIds.filter((id) => id !== app.id) })}
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">{app.name}</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
    </>
  );
}

export function AdminTemplates() {
  const queryClient = useQueryClient();
  const templates = useQuery({ queryKey: ["admin-templates"], queryFn: () => api<{ templates: Template[] }>("/api/admin/templates") });
  const apps = useQuery({ queryKey: ["admin-apps"], queryFn: () => api<{ apps: AdminCatalogApp[] }>("/api/admin/apps") });
  const channelCatalog = useQuery({ queryKey: ["admin-channels"], queryFn: () => api<{ channels: AdminChannel[] }>("/api/admin/model-channels") });
  const templateChannels = (channelCatalog.data?.channels ?? []).map((channel) => ({
    id: channel.id,
    name: channel.name,
    isDefault: channel.isDefault,
    allowCustomModels: channel.allowCustomModels,
    models: channel.models.map((model) => ({ id: model.id, label: model.label || model.id, vision: model.vision })),
  }));
  const catalog = (apps.data?.apps ?? []).filter((app) => app.source !== "user");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [defaultChannelId, setDefaultChannelId] = useState("");
  const [welcome, setWelcome] = useState("");
  const [initialMemories, setInitialMemories] = useState("");
  const [resource, setResource] = useState<TemplateResourceDraft>(emptyResourceDraft);
  const [formError, setFormError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editResource, setEditResource] = useState<TemplateResourceDraft>(emptyResourceDraft);
  const [editModel, setEditModel] = useState("");
  const [editChannelId, setEditChannelId] = useState("");
  const [editError, setEditError] = useState("");
  const create = useMutation({
    mutationFn: () => {
      const read = parseResource(resource);
      if (!read.parsed) throw new Error(read.error ?? "模板资源字段有误");
      const parsed = read.parsed;
      setFormError("");
      return api("/api/admin/templates", {
        method: "POST",
        body: JSON.stringify({
          name,
          description,
          instructions,
          defaultModel,
          ...(defaultChannelId ? { defaultChannelId } : {}),
          welcome,
          initialMemories: initialMemories.split("\n").map((line) => line.trim()).filter((line) => line.length > 0),
          ...(parsed.spec ? { spec: parsed.spec } : {}),
          ...(parsed.maxBots === null ? {} : { maxBots: parsed.maxBots }),
          ...(parsed.maxConcurrentTasks === null ? {} : { maxConcurrentTasks: parsed.maxConcurrentTasks }),
          ...(parsed.maxRoutines === null ? {} : { maxRoutines: parsed.maxRoutines }),
          ...(parsed.taskTokenBudget === null ? {} : { taskTokenBudget: parsed.taskTokenBudget }),
          ...(parsed.taskMaxSteps === null ? {} : { taskMaxSteps: parsed.taskMaxSteps }),
          ...(parsed.taskMaxDurationSec === null ? {} : { taskMaxDurationSec: parsed.taskMaxDurationSec }),
          ...(parsed.appIds.length === 0 ? {} : { preinstalledAppIds: parsed.appIds }),
        }),
      });
    },
    onSuccess: async () => {
      setName("");
      setDescription("");
      setInstructions("");
      setDefaultModel("");
      setDefaultChannelId("");
      setWelcome("");
      setInitialMemories("");
      setResource(emptyResourceDraft());
      setFormError("");
      await queryClient.invalidateQueries({ queryKey: ["admin-templates"] });
    },
    onError: (caught: Error) => setFormError(caught.message),
  });
  const save = useMutation({
    mutationFn: (input: { id: string; resource: TemplateResourceDraft; model: string; channelId: string }) => {
      const read = parseResource(input.resource);
      if (!read.parsed) throw new Error(read.error ?? "模板资源字段有误");
      const parsed = read.parsed;
      return api(`/api/admin/templates/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          defaultModel: input.model,
          defaultChannelId: input.channelId || null,
          spec: parsed.spec,
          maxBots: parsed.maxBots,
          maxConcurrentTasks: parsed.maxConcurrentTasks,
          maxRoutines: parsed.maxRoutines,
          taskTokenBudget: parsed.taskTokenBudget,
          taskMaxSteps: parsed.taskMaxSteps,
          taskMaxDurationSec: parsed.taskMaxDurationSec,
          preinstalledAppIds: parsed.appIds.length === 0 ? null : parsed.appIds,
        }),
      });
    },
    onSuccess: async () => {
      setEditingId(null);
      setEditError("");
      await queryClient.invalidateQueries({ queryKey: ["admin-templates"] });
    },
    onError: (caught: Error) => setEditError(caught.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/admin/templates/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin-templates"] });
    },
  });

  return (
    <div className="work-page grid min-w-0 gap-6">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">模板</h1>
      </div>
      <div className="grid max-w-3xl gap-6">
      {templates.isPending ? <p className="text-sm text-muted">正在加载模板…</p> : null}
      {templates.isError ? <p role="alert" className={alertClass}>{templates.error.message}</p> : null}
      {apps.isError ? <p role="alert" className={alertClass}>{apps.error.message}</p> : null}
      {templates.data && templates.data.templates.length === 0 ? <p className="text-sm text-muted">没有模板</p> : null}
      <ul>
        {(templates.data?.templates ?? []).map((template) => (
          <li key={template.id} className="text-sm">
            <ScanRow
              tone="dark"
              subject={template.name}
              meta={(
                <span className="grid gap-0.5">
                  {template.description ? <span>{template.description}</span> : null}
                  <span>规格 {template.spec ? `${template.spec.cpu} CPU / ${template.spec.memMb} MB / ${template.spec.diskGb} GB` : "默认"} · 伙伴 {limitText(template.maxBots)} · 并发 {limitText(template.maxConcurrentTasks)} · 定时 {limitText(template.maxRoutines)}</span>
                  <span>任务上限 token {limitText(template.taskTokenBudget)} · 步数 {limitText(template.taskMaxSteps)} · 时长秒 {limitText(template.taskMaxDurationSec)}</span>
                  <span>默认模型 {template.defaultModel || "未指定"} · 默认渠道 {template.defaultChannelId ? (templateChannels.find((channel) => channel.id === template.defaultChannelId)?.name ?? template.defaultChannelId) : "按全站默认"}</span>
                  <span>应用 {template.preinstalledAppIds && template.preinstalledAppIds.length > 0 ? template.preinstalledAppIds.join("、") : "无"}</span>
                </span>
              )}
              actions={<>
                <button
                  data-testid="template-edit"
                  className={machineButton}
                  type="button"
                  onClick={() => {
                    setEditingId(template.id);
                    setEditResource(resourceDraftFrom(template));
                    setEditModel(template.defaultModel);
                    setEditChannelId(template.defaultChannelId ?? "");
                    setEditError("");
                  }}
                >
                  编辑
                </button>
                <button className="ui-btn-danger" type="button" onClick={() => remove.mutate(template.id)}>删除</button>
              </>}
            />
            {editingId === template.id ? (
              <form
                data-testid="template-edit-form"
                className="mb-3 grid gap-3 rounded-xl border border-line bg-canvas p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  save.mutate({ id: template.id, resource: editResource, model: editModel, channelId: editChannelId });
                }}
              >
                <p className="text-sm text-muted">留空的数字会清除该模板设置，改为沿用全局。</p>
                {templateChannels.length > 0 ? (
                  <ChannelModelPicker
                    channels={templateChannels}
                    channelId={editChannelId}
                    model={editModel}
                    onChange={(next) => {
                      setEditChannelId(next.channelId);
                      setEditModel(next.model);
                    }}
                    prefix="template-edit"
                    allowEmptyChannel
                    emptyChannelLabel="不指定渠道（按全站默认 / 环境兜底）"
                  />
                ) : (
                  <label className="grid gap-1 text-sm">默认模型 <input data-testid="template-edit-default-model" className={field} value={editModel} onChange={(event) => setEditModel(event.target.value)} /></label>
                )}
                <TemplateResourceFields draft={editResource} onChange={setEditResource} catalog={catalog} prefix="template-edit" />
                <div className="flex flex-wrap gap-2">
                  <button data-testid="template-edit-save" className={button} type="submit" disabled={save.isPending}>保存</button>
                  <button className={machineButton} type="button" onClick={() => setEditingId(null)}>取消</button>
                </div>
                {editError ? <p role="alert" className={alertClass}>{editError}</p> : null}
              </form>
            ) : null}
          </li>
        ))}
      </ul>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <label className="grid gap-1 text-sm">名字 <input data-testid="template-name" className={field} value={name} onChange={(event) => setName(event.target.value)} required /></label>
        <label className="grid gap-1 text-sm">说明 <input className={field} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
        <label className="grid gap-1 text-sm">指令 <textarea className={field} value={instructions} onChange={(event) => setInstructions(event.target.value)} /></label>
        {templateChannels.length > 0 ? (
          <ChannelModelPicker
            channels={templateChannels}
            channelId={defaultChannelId}
            model={defaultModel}
            onChange={(next) => {
              setDefaultChannelId(next.channelId);
              setDefaultModel(next.model);
            }}
            prefix="template"
            allowEmptyChannel
            emptyChannelLabel="不指定渠道（按全站默认 / 环境兜底）"
          />
        ) : (
          <label className="grid gap-1 text-sm">默认模型 <input data-testid="template-default-model" className={field} value={defaultModel} onChange={(event) => setDefaultModel(event.target.value)} /></label>
        )}
        <label className="grid gap-1 text-sm">欢迎消息 <input className={field} value={welcome} onChange={(event) => setWelcome(event.target.value)} /></label>
        <label className="grid gap-1 text-sm">初始记忆 <textarea className={field} placeholder="一行一条" value={initialMemories} onChange={(event) => setInitialMemories(event.target.value)} /></label>
        <TemplateResourceFields draft={resource} onChange={setResource} catalog={catalog} prefix="template" />
        <button className={button} type="submit" disabled={create.isPending}>添加模板</button>
        {formError ? <p role="alert" className={alertClass}>{formError}</p> : null}
      </form>
      </div>
    </div>
  );
}

export function AdminSettings() {
  const settings = useQuery({
    queryKey: ["admin-settings"],
    queryFn: () => api<{
      integration: string;
      defaultChannel: string | null;
      platformPrompt: { version: number; text: string };
      modelLimits: Record<string, { contextTokens: number; maxTokens: number }>;
      modelDefaults: { contextTokens: number; maxTokens: number };
      taskTokenBudget: number;
      models: string[];
      modelRate: { userPerMin: number; botPerMin: number };
      fsConfine: boolean;
      fsConfineConfig?: { enabled: boolean; allow: string[]; deny: string[] };
      crossUserBotMessaging?: boolean;
      taskApprovalGrants?: boolean;
      skillProposalPolicy?: {
        enabled: boolean;
        maxPerBotPerDay: number;
        maxPendingPerUser: number;
        maxPerTask: number;
        minTaskSteps: number;
        minContentChars: number;
      };
      feedEnabled?: boolean;
    }>("/api/admin/settings"),
  });
  const [prompt, setPrompt] = useState("");
  const [channel, setChannel] = useState("");
  const [saved, setSaved] = useState("");
  const [confineDraft, setConfineDraft] = useState<boolean | null>(null);
  const confineClient = useQueryClient();
  const confineOn = confineDraft ?? settings.data?.fsConfine ?? true;
  const [crossDraft, setCrossDraft] = useState<boolean | null>(null);
  const crossOn = crossDraft ?? settings.data?.crossUserBotMessaging ?? false;
  const [taskGrantDraft, setTaskGrantDraft] = useState<boolean | null>(null);
  const taskGrantsOn = taskGrantDraft ?? settings.data?.taskApprovalGrants ?? true;
  const policy = settings.data?.skillProposalPolicy;
  const [policyEnabled, setPolicyEnabled] = useState<boolean | null>(null);
  const [policyNumbers, setPolicyNumbers] = useState<Record<string, string> | null>(null);
  const [policyError, setPolicyError] = useState("");
  const [policySaved, setPolicySaved] = useState("");
  const policyOn = policyEnabled ?? policy?.enabled ?? true;
  const policyValue = (key: "maxPerBotPerDay" | "maxPendingPerUser" | "maxPerTask" | "minTaskSteps" | "minContentChars") =>
    policyNumbers?.[key] ?? (policy ? String(policy[key]) : "");
  const savePolicy = useMutation({
    mutationFn: () => api("/api/admin/skill-proposal-policy", {
      method: "PUT",
      body: JSON.stringify({
        enabled: policyOn,
        maxPerBotPerDay: Number(policyValue("maxPerBotPerDay")),
        maxPendingPerUser: Number(policyValue("maxPendingPerUser")),
        maxPerTask: Number(policyValue("maxPerTask")),
        minTaskSteps: Number(policyValue("minTaskSteps")),
        minContentChars: Number(policyValue("minContentChars")),
      }),
    }),
    onSuccess: async () => {
      setPolicyError("");
      setPolicySaved("技能提议策略已保存");
      setPolicyEnabled(null);
      setPolicyNumbers(null);
      await confineClient.invalidateQueries({ queryKey: ["admin-settings"] });
    },
    onError: (error: Error) => {
      setPolicySaved("");
      setPolicyError(error.message);
    },
  });
  const [feedDraft, setFeedDraft] = useState<boolean | null>(null);
  const feedOn = feedDraft ?? settings.data?.feedEnabled ?? true;
  const [allowText, setAllowText] = useState<string | null>(null);
  const [denyText, setDenyText] = useState<string | null>(null);
  const [listError, setListError] = useState("");
  const [listSaved, setListSaved] = useState("");
  const allowValue = allowText ?? (settings.data?.fsConfineConfig?.allow ?? []).join("\n");
  const denyValue = denyText ?? (settings.data?.fsConfineConfig?.deny ?? []).join("\n");
  const saveConfine = useMutation({
    mutationFn: (enabled: boolean) => api("/api/admin/fs-confine", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: async () => {
      setConfineDraft(null);
      setSaved("");
      await confineClient.invalidateQueries({ queryKey: ["admin-settings"] });
    },
  });
  const saveLists = useMutation({
    mutationFn: () => api("/api/admin/fs-confine", {
      method: "PUT",
      body: JSON.stringify({
        enabled: confineOn,
        allow: splitConfinePaths(allowValue),
        deny: splitConfinePaths(denyValue),
      }),
    }),
    onSuccess: async () => {
      setAllowText(null);
      setDenyText(null);
      setListError("");
      setListSaved("目录名单已保存");
      await confineClient.invalidateQueries({ queryKey: ["admin-settings"] });
    },
    onError: (error: Error) => {
      setListSaved("");
      setListError(error.message);
    },
  });
  const saveCross = useMutation({
    mutationFn: (enabled: boolean) => api("/api/admin/bot-cross-user", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: async () => {
      setCrossDraft(null);
      await confineClient.invalidateQueries({ queryKey: ["admin-settings"] });
    },
  });
  const saveTaskGrants = useMutation({
    mutationFn: (enabled: boolean) => api("/api/admin/task-approval-grants", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: async () => {
      setTaskGrantDraft(null);
      await confineClient.invalidateQueries({ queryKey: ["admin-settings"] });
    },
  });
  const saveFeed = useMutation({
    mutationFn: (enabled: boolean) => api("/api/admin/feed-enabled", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: async () => {
      setFeedDraft(null);
      await confineClient.invalidateQueries({ queryKey: ["admin-settings"] });
      await confineClient.invalidateQueries({ queryKey: ["me"] });
    },
  });
  const update = useMutation({
    mutationFn: () =>
      api("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({
          platformPrompt: prompt || settings.data?.platformPrompt.text,
          ...(settings.data?.integration === "viate" ? { defaultChannel: channel } : {}),
        }),
      }),
    onSuccess: () => setSaved("已保存"),
  });

  return (
    <div className="work-page grid min-w-0 gap-4">
    <div className="work-head">
    <h1 className="text-2xl font-semibold">设置</h1>
    </div>
    <div className="grid max-w-4xl gap-4">
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        update.mutate();
      }}
    >
      <section className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">基础与目录限制</h2>
      {settings.data?.integration === "viate" ? (
        <label className="grid gap-1 text-sm">
          默认渠道
          <input data-testid="default-channel" className={field} value={channel} placeholder={settings.data.defaultChannel ?? ""} onChange={(event) => setChannel(event.target.value)} />
        </label>
      ) : (
        <p className="text-sm text-muted">模型渠道在 <a href="/admin/channels" className="underline">渠道</a> 页管理；未配置本地渠道时沿用启动环境变量。</p>
      )}
      <label className="flex items-start gap-2 text-sm">
        <input
          data-testid="fs-confine"
          className="mt-1"
          type="checkbox"
          checked={confineOn}
          onChange={(event) => {
            const enabled = event.target.checked;
            setConfineDraft(enabled);
            saveConfine.mutate(enabled);
          }}
        />
        <span>目录限制默认开启，约束文件工具和 shell 工作目录。白名单留空时仅允许 /home/bot 和 /tmp；黑名单优先。关闭后仅受容器内 bot 用户的权限限制。shell 正文不按目录拦截。</span>
      </label>
      {confineOn ? (
        <div className="grid gap-3">
          <label className="grid gap-1 text-sm">
            允许目录白名单
            <textarea
              data-testid="fs-confine-allow"
              className={`${field} min-h-24`}
              value={allowValue}
              placeholder={"每行一个绝对路径。留空表示使用默认 /home/bot 和 /tmp"}
              onChange={(event) => {
                setAllowText(event.target.value);
                setListSaved("");
              }}
            />
          </label>
          <label className="grid gap-1 text-sm">
            拒绝目录黑名单
            <textarea
              data-testid="fs-confine-deny"
              className={`${field} min-h-24`}
              value={denyValue}
              placeholder="每行一个绝对路径，优先级高于白名单"
              onChange={(event) => {
                setDenyText(event.target.value);
                setListSaved("");
              }}
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button
              data-testid="fs-confine-save"
              className={button}
              type="button"
              disabled={saveLists.isPending}
              onClick={() => saveLists.mutate()}
            >
              保存目录名单
            </button>
            {listSaved ? <p className="text-sm text-ok">{listSaved}</p> : null}
            {listError ? <p className="text-sm text-danger">{listError}</p> : null}
          </div>
        </div>
      ) : null}
      </section>
      <section className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">Bot 通信</h2>
        <label className="flex items-start gap-2 text-sm">
          <input
            data-testid="cross-user-bot-messaging"
            className="mt-1"
            type="checkbox"
            checked={crossOn}
            onChange={(event) => {
              const enabled = event.target.checked;
              setCrossDraft(enabled);
              saveCross.mutate(enabled);
            }}
          />
          <span className="min-w-0">允许同部署跨用户 bot 通信。默认关闭。关闭时 bot 只能给同一用户的其他 bot 发消息，也不会暴露其他同事的 bot。开启后，同一部署内活跃用户的 bot 可以互相发消息。</span>
        </label>
      </section>
      <section className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">任务级审批</h2>
        <label className="flex items-start gap-2 text-sm">
          <input
            data-testid="task-approval-grants"
            className="mt-1"
            type="checkbox"
            checked={taskGrantsOn}
            onChange={(event) => {
              const enabled = event.target.checked;
              setTaskGrantDraft(enabled);
              saveTaskGrants.mutate(enabled);
            }}
          />
          <span className="min-w-0">允许任务级临时授权和批量放行。默认开启。关闭后审批退回逐次确认，已有的本任务授权不再匹配。</span>
        </label>
      </section>
      <section className="grid gap-3 rounded-xl border border-line bg-surface p-4" data-testid="skill-proposal-policy">
        <h2 className="text-sm font-medium">技能提议</h2>
        <label className="flex items-start gap-2 text-sm">
          <input data-testid="skill-proposal-enabled" className="mt-1" type="checkbox" checked={policyOn} onChange={(event) => setPolicyEnabled(event.target.checked)} />
          <span className="min-w-0">允许 bot 提议技能草稿。关闭后不能再提议，已有草稿仍可审阅。</span>
        </label>
        {([
          ["maxPerBotPerDay", "每个 bot 每天最多"],
          ["maxPendingPerUser", "每个用户待审上限"],
          ["maxPerTask", "每个任务最多"],
          ["minTaskSteps", "最少任务步骤"],
          ["minContentChars", "正文最少字符"],
        ] as const).map(([key, label]) => (
          <label key={key} className="grid gap-1 text-sm">
            {label}
            <input data-testid={`skill-proposal-${key}`} className={field} inputMode="numeric" value={policyValue(key)} onChange={(event) => setPolicyNumbers({ ...(policyNumbers ?? {}), [key]: event.target.value })} />
          </label>
        ))}
        <button className={button} type="button" disabled={savePolicy.isPending} onClick={() => savePolicy.mutate()}>保存技能提议策略</button>
        {policySaved ? <p className="text-sm text-ok">{policySaved}</p> : null}
        {policyError ? <p className="text-sm text-danger">{policyError}</p> : null}
      </section>
      <section className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">动态流</h2>
        <label className="flex items-start gap-2 text-sm">
          <input
            data-testid="feed-enabled"
            className="mt-1"
            type="checkbox"
            checked={feedOn}
            onChange={(event) => {
              const enabled = event.target.checked;
              setFeedDraft(enabled);
              saveFeed.mutate(enabled);
            }}
          />
          <span className="min-w-0">显示动态页。默认开启。关闭后主导航和管理后台都不再出现「动态」，对话、伙伴、例行任务和审批队列保持原样。</span>
        </label>
      </section>
      <section className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">平台提示词</h2>
      <label className="grid gap-1 text-sm">
        平台提示词（版本 {settings.data?.platformPrompt.version ?? ""}）
        <textarea data-testid="platform-prompt" className={`${field} min-h-40`} value={prompt} placeholder={settings.data?.platformPrompt.text ?? ""} onChange={(event) => setPrompt(event.target.value)} />
      </label>
      <button className={button} type="submit">保存</button>
      {saved ? <p className="text-sm text-ok">{saved}</p> : null}
      </section>
    </form>
    <ModelLimits settings={settings.data} />
    </div>
    </div>
  );
}

function ModelLimits({ settings }: { settings: { modelLimits: Record<string, { contextTokens: number; maxTokens: number }>; modelDefaults: { contextTokens: number; maxTokens: number }; taskTokenBudget?: number; taskMaxSteps?: number; taskMaxDurationSec?: number; models: string[]; modelRate?: { userPerMin: number; botPerMin: number } } | undefined }) {
  const client = useQueryClient();
  const [model, setModel] = useState("");
  const [contextTokens, setContextTokens] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [budget, setBudget] = useState<string | null>(null);
  const [steps, setSteps] = useState<string | null>(null);
  const [duration, setDuration] = useState<string | null>(null);
  const [userRate, setUserRate] = useState<string | null>(null);
  const [botRate, setBotRate] = useState<string | null>(null);
  const [error, setError] = useState("");
  const loadedBudget = settings?.taskTokenBudget;
  const loadedSteps = settings?.taskMaxSteps;
  const loadedDuration = settings?.taskMaxDurationSec;
  const draft = budget !== null ? budget : loadedBudget === undefined ? "" : String(loadedBudget);
  const stepsDraft = steps !== null ? steps : loadedSteps === undefined ? "" : String(loadedSteps);
  const durationDraft = duration !== null ? duration : loadedDuration === undefined ? "" : String(loadedDuration);
  const budgetReady = loadedBudget !== undefined && /^\d+$/.test(draft);
  const stepsReady = loadedSteps !== undefined && /^\d+$/.test(stepsDraft);
  const durationReady = loadedDuration !== undefined && /^\d+$/.test(durationDraft);
  const save = useMutation({
    mutationFn: (clear: boolean) => api("/api/admin/model-limits", {
      method: "PUT",
      body: JSON.stringify(clear ? { model, clear: true } : { model, contextTokens: Number(contextTokens), maxTokens: Number(maxTokens) }),
    }),
    onSuccess: async () => {
      setError("");
      await client.invalidateQueries({ queryKey: ["admin-settings"] });
    },
    onError: (caught: Error) => setError(caught.message),
  });
  const defaults = settings?.modelDefaults;
  return (
    <section data-testid="model-settings" className="grid gap-4">
      <div className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">单任务上限与限流</h2>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (!budgetReady) {
          setError("token 预算必须是非负整数");
          return;
        }
        void api("/api/admin/task-token-budget", { method: "PUT", body: JSON.stringify({ value: Number(draft) }) }).then(async () => {
          setError("");
          await client.invalidateQueries({ queryKey: ["admin-settings"] });
        }).catch((caught: Error) => setError(caught.message));
      }}>
        <label className="grid gap-1 text-sm">单任务 token 预算（0 表示不限制，计入输入和输出，不计缓存）
          <input data-testid="task-token-budget" className={field} value={draft} onChange={(event) => setBudget(event.target.value)} />
        </label>
        <button className={button} type="submit" disabled={!budgetReady}>保存预算</button>
      </form>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (!stepsReady) {
          setError("步数上限必须是非负整数");
          return;
        }
        void api("/api/admin/task-max-steps", { method: "PUT", body: JSON.stringify({ value: Number(stepsDraft) }) }).then(async () => {
          setError("");
          await client.invalidateQueries({ queryKey: ["admin-settings"] });
        }).catch((caught: Error) => setError(caught.message));
      }}>
        <label className="grid gap-1 text-sm">单任务步数上限（0 表示不限制）
          <input data-testid="task-max-steps" className={field} value={stepsDraft} onChange={(event) => setSteps(event.target.value)} />
        </label>
        <button className={button} type="submit" disabled={!stepsReady}>保存步数</button>
      </form>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (!durationReady) {
          setError("时长上限必须是非负整数");
          return;
        }
        void api("/api/admin/task-max-duration-sec", { method: "PUT", body: JSON.stringify({ value: Number(durationDraft) }) }).then(async () => {
          setError("");
          await client.invalidateQueries({ queryKey: ["admin-settings"] });
        }).catch((caught: Error) => setError(caught.message));
      }}>
        <label className="grid gap-1 text-sm">单任务时长上限秒（0 表示不限制，只计实际运行）
          <input data-testid="task-max-duration" className={field} value={durationDraft} onChange={(event) => setDuration(event.target.value)} />
        </label>
        <button className={button} type="submit" disabled={!durationReady}>保存时长</button>
      </form>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        const userText = userRate ?? (settings?.modelRate ? String(settings.modelRate.userPerMin) : "");
        const botText = botRate ?? (settings?.modelRate ? String(settings.modelRate.botPerMin) : "");
        const userPerMin = Number(userText);
        const botPerMin = Number(botText);
        if (!userText.trim() || !botText.trim() || !Number.isInteger(userPerMin) || userPerMin < 0 || !Number.isInteger(botPerMin) || botPerMin < 0) {
          setError("限流必须是非负整数，0 表示不限制");
          return;
        }
        void api("/api/admin/model-rate", { method: "PUT", body: JSON.stringify({ userPerMin, botPerMin }) }).then(async () => {
          setError("");
          await client.invalidateQueries({ queryKey: ["admin-settings"] });
        }).catch((caught: Error) => setError(caught.message));
      }}>
        <label className="grid gap-1 text-sm">每用户每分钟（0 表示不限制）
          <input data-testid="model-rate-user" className={field} value={userRate ?? (settings?.modelRate ? String(settings.modelRate.userPerMin) : "")} onChange={(event) => setUserRate(event.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">每 bot 每分钟（0 表示不限制）
          <input data-testid="model-rate-bot" className={field} value={botRate ?? (settings?.modelRate ? String(settings.modelRate.botPerMin) : "")} onChange={(event) => setBotRate(event.target.value)} />
        </label>
        <button className={button} type="submit" disabled={!settings?.modelRate}>保存限流</button>
      </form>
      </div>
      <div className="grid gap-3 rounded-xl border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">模型上下文覆盖</h2>
        <p className="text-sm text-muted">未单独设置时沿用环境默认值：上下文 {defaults?.contextTokens ?? ""}，单次输出 {defaults?.maxTokens ?? ""}。只影响之后开始的任务，且输出不能超过上下文。</p>
      <ul className="grid gap-1 text-sm">
        {Object.entries(settings?.modelLimits ?? {}).map(([name, limit]) => (
          <li key={name}>{name}：上下文 {limit.contextTokens}，输出 {limit.maxTokens}</li>
        ))}
        {Object.keys(settings?.modelLimits ?? {}).length === 0 ? <li className="text-muted">还没有单独设置</li> : null}
      </ul>
      <form className="grid gap-2 md:grid-cols-4" onSubmit={(event) => { event.preventDefault(); save.mutate(false); }}>
        <label className="grid gap-1 text-sm">模型 ID <input data-testid="model-limit-name" list="known-models" className={field} value={model} onChange={(event) => setModel(event.target.value)} required /></label>
        <datalist id="known-models">{(settings?.models ?? []).map((name) => <option key={name} value={name} />)}</datalist>
        <label className="grid gap-1 text-sm">上下文窗口 <input data-testid="model-context" className={field} value={contextTokens} onChange={(event) => setContextTokens(event.target.value)} required /></label>
        <label className="grid gap-1 text-sm">单次输出上限 <input data-testid="model-output" className={field} value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)} required /></label>
        <button className={button} type="submit">保存</button>
      </form>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      </div>
    </section>
  );
}
