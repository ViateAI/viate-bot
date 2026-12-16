import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiError } from "./api.js";
import { ProposalCardView, type ProposalView } from "./proposal-card.js";

interface GoalSettings {
  botId: string;
  userId: string;
  proactiveGoalsEnabled: boolean;
  dailyInspectionLimit: number;
  minIntervalMinutes: number;
  quietMinutes: number;
  inspectTokenBudget: number;
  dailyProposalLimit: number;
  dndStart: string;
  dndEnd: string;
  timezone: string;
  stallHours: number;
  dueSoonHours: number;
  updatedAt: string;
}

interface GoalItem {
  id: string;
  botId: string;
  title: string;
  description: string;
  status: string;
  proactiveEnabled: boolean;
  dueAt: string | null;
  lastProgressSummary: string;
  lastProgressAt: string | null;
  sourceTaskId: string | null;
  lastInspectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PolicyItem {
  id: string;
  goalId: string | null;
  mode: string;
  scopeLabel: string;
  matchJson: string;
  revokedAt: string | null;
  createdAt: string;
}

interface InspectionItem {
  id: string;
  triggerSource: string;
  taskId: string | null;
  state: string;
  skipReason: string | null;
  proposalId: string | null;
  startedAt: string;
  endedAt: string | null;
  tokensUsed?: number;
  taskState?: string | null;
}

interface GoalsData {
  goals: GoalItem[];
  proposals: ProposalView[];
  policies: PolicyItem[];
  inspections: InspectionItem[];
  settings?: GoalSettings;
}

const fieldClass = "ui-field min-h-11 text-sm";
const buttonClass = "ui-btn min-h-11";
const ghostClass = "ui-btn-ghost min-h-11";
const dangerClass = "ui-btn-danger min-h-11";

const STATUS_LABEL: Record<string, string> = {
  draft: "待确认",
  active: "进行中",
  paused: "已暂停",
  completed: "已完成",
  archived: "已归档",
};

const POLICY_MODE_LABEL: Record<string, string> = {
  auto: "可不问就做",
  ask: "必须先问",
  never: "永不主动提",
};

const INSPECTION_STATE_LABEL: Record<string, string> = {
  running: "巡检中",
  proposed: "已产出提案",
  noop: "无需提案",
  skipped: "已跳过",
  failed: "失败",
  budget_stopped: "预算停止",
};

const INSPECTION_SOURCE_LABEL: Record<string, string> = {
  manual: "手动",
  schedule: "自动",
  idle: "安静回看",
};

const SKIP_REASON_LABEL: Record<string, string> = {
  no_proposal: "没有值得推进的内容",
  budget_exhausted: "巡检预算用尽",
  task_failed: "巡检任务失败",
  enqueue_failed: "入队失败",
  policy_never: "命中永不主动提",
  duplicate_rejected: "同类提案已拒绝",
};

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : fallback;
}

function toIso(value: string): string | undefined {
  if (!value.trim()) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseTopics(matchJson: string): string {
  try {
    const parsed = JSON.parse(matchJson) as { topics?: unknown };
    if (!Array.isArray(parsed.topics)) return "";
    return parsed.topics.filter((item): item is string => typeof item === "string").join("、");
  } catch {
    return "";
  }
}

export function GoalsPage() {
  const client = useQueryClient();
  const bots = useQuery({ queryKey: ["bots"], queryFn: () => api<{ bots: Array<{ id: string; name: string }> }>("/api/bots") });
  const [botId, setBotId] = useState("");
  const selectedBotId = botId || bots.data?.bots[0]?.id || "";
  const data = useQuery({
    queryKey: ["goals", selectedBotId],
    enabled: selectedBotId.length > 0,
    queryFn: () => api<GoalsData>(`/api/goals?botId=${encodeURIComponent(selectedBotId)}`),
  });
  const [settingsDraft, setSettingsDraft] = useState<GoalSettings | null>(null);
  const [settingsMessage, setSettingsMessage] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const settings = settingsDraft ?? data.data?.settings;
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newDueAt, setNewDueAt] = useState("");
  const [newProactive, setNewProactive] = useState(true);
  const [goalError, setGoalError] = useState("");
  const [editing, setEditing] = useState<{ id: string; title: string; description: string; dueAt: string } | null>(null);
  const [inspectMessage, setInspectMessage] = useState("");
  const [inspectError, setInspectError] = useState("");
  const [policyMode, setPolicyMode] = useState("ask");
  const [policyGoalId, setPolicyGoalId] = useState("");
  const [policyTopics, setPolicyTopics] = useState("");
  const [policyLabel, setPolicyLabel] = useState("");
  const [policyError, setPolicyError] = useState("");

  async function refresh() {
    await client.invalidateQueries({ queryKey: ["goals"] });
    await client.invalidateQueries({ queryKey: ["feed"] });
    await client.invalidateQueries({ queryKey: ["approvals"] });
  }

  const saveSettings = useMutation({
    mutationFn: (next: GoalSettings) =>
      api(`/api/bots/${selectedBotId}/goal-settings`, {
        method: "PUT",
        body: JSON.stringify({
          proactiveGoalsEnabled: next.proactiveGoalsEnabled,
          dailyInspectionLimit: next.dailyInspectionLimit,
          minIntervalMinutes: next.minIntervalMinutes,
          quietMinutes: next.quietMinutes,
          inspectTokenBudget: next.inspectTokenBudget,
          dailyProposalLimit: next.dailyProposalLimit,
          dndStart: next.dndStart,
          dndEnd: next.dndEnd,
          timezone: next.timezone,
          stallHours: next.stallHours,
          dueSoonHours: next.dueSoonHours,
        }),
      }),
    onSuccess: async () => {
      setSettingsError("");
      setSettingsMessage("已保存主动推动设置");
      setSettingsDraft(null);
      await refresh();
    },
    onError: (caught) => {
      setSettingsMessage("");
      setSettingsError(errorText(caught, "保存设置失败"));
    },
  });

  const createGoal = useMutation({
    mutationFn: () =>
      api("/api/goals", {
        method: "POST",
        body: JSON.stringify({
          botId: selectedBotId,
          title: newTitle,
          description: newDescription,
          ...(toIso(newDueAt) ? { dueAt: toIso(newDueAt) } : {}),
          proactiveEnabled: newProactive,
        }),
      }),
    onSuccess: async () => {
      setGoalError("");
      setNewTitle("");
      setNewDescription("");
      setNewDueAt("");
      setNewProactive(true);
      await refresh();
    },
    onError: (caught) => setGoalError(errorText(caught, "创建目标失败")),
  });

  const updateGoal = useMutation({
    mutationFn: (input: { id: string; patch: Record<string, unknown> }) =>
      api(`/api/goals/${input.id}`, { method: "PATCH", body: JSON.stringify(input.patch) }),
    onSuccess: async () => {
      setGoalError("");
      setEditing(null);
      await refresh();
    },
    onError: (caught) => setGoalError(errorText(caught, "更新目标失败")),
  });

  const confirmGoal = useMutation({
    mutationFn: (id: string) => api(`/api/goals/${id}/confirm`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: async () => {
      setGoalError("");
      await refresh();
    },
    onError: (caught) => setGoalError(errorText(caught, "确认目标失败")),
  });

  const deleteGoal = useMutation({
    mutationFn: (id: string) => api(`/api/goals/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setGoalError("");
      await refresh();
    },
    onError: (caught) => setGoalError(errorText(caught, "删除目标失败")),
  });

  const inspectNow = useMutation({
    mutationFn: () => api<{ inspectionId: string; taskId: string }>(`/api/bots/${selectedBotId}/goals/inspect`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: async (result) => {
      setInspectError("");
      setInspectMessage(`已触发回看（任务 ${result.taskId}），结果会出现在动态流和目标提案里。`);
      await refresh();
    },
    onError: (caught) => {
      setInspectMessage("");
      setInspectError(errorText(caught, "触发回看失败"));
    },
  });

  const createPolicy = useMutation({
    mutationFn: () => {
      const topics = policyTopics.split(/[,，、\n]/).map((item) => item.trim()).filter((item) => item.length > 0);
      return api(`/api/bots/${selectedBotId}/goal-policies`, {
        method: "POST",
        body: JSON.stringify({
          mode: policyMode,
          ...(policyGoalId ? { goalId: policyGoalId } : {}),
          ...(policyLabel.trim() ? { scopeLabel: policyLabel.trim() } : {}),
          topics,
        }),
      });
    },
    onSuccess: async () => {
      setPolicyError("");
      setPolicyTopics("");
      setPolicyLabel("");
      await refresh();
    },
    onError: (caught) => setPolicyError(errorText(caught, "添加规则失败")),
  });

  const revokePolicy = useMutation({
    mutationFn: (id: string) => api(`/api/goal-policies/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setPolicyError("");
      await refresh();
    },
    onError: (caught) => setPolicyError(errorText(caught, "撤销规则失败")),
  });

  function patchSettings(patch: Partial<GoalSettings>) {
    if (!settings) return;
    setSettingsDraft({ ...settings, ...patch });
    setSettingsMessage("");
  }

  const enabled = settings?.proactiveGoalsEnabled === true;
  return (
    <section className="work-page grid min-w-0 gap-4" data-testid="goals-page">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">目标</h1>
        <p className="text-sm text-muted">长期目标、主动回看节奏、授权边界与下一步提案。默认全部先问你。</p>
      </div>
      {bots.isPending ? <p className="text-sm text-muted">正在加载伙伴…</p> : null}
      {bots.isError ? <p role="alert" className="text-sm text-danger">伙伴加载失败</p> : null}
      {bots.data && bots.data.bots.length === 0 ? <p className="text-sm text-muted">还没有伙伴。</p> : null}
      {bots.data && bots.data.bots.length > 0 ? (
        <label className="grid gap-1 text-sm sm:max-w-sm">
          伙伴
          <select className={fieldClass} data-testid="goals-bot" value={selectedBotId} onChange={(event) => { setBotId(event.target.value); setSettingsDraft(null); setEditing(null); }}>
            {bots.data.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
        </label>
      ) : null}
      {data.isPending && selectedBotId ? <p className="text-sm text-muted">正在加载目标…</p> : null}
      {data.isError ? <p role="alert" className="text-sm text-danger">目标加载失败</p> : null}
      {data.data && settings && selectedBotId ? (
        <>
          <section className="grid min-w-0 gap-3 rounded-xl border border-line bg-surface p-3" data-testid="goal-settings">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-medium">主动推动</h2>
              <label className="flex min-w-0 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  data-testid="goal-feature-toggle"
                  checked={settings.proactiveGoalsEnabled}
                  onChange={(event) => patchSettings({ proactiveGoalsEnabled: event.target.checked })}
                />
                开启主动推动
              </label>
            </div>
            <p className="text-sm text-muted">
              {enabled
                ? "伙伴会在后台按节奏回看目标，先做只读准备，再把下一步提案送到动态流。"
                : "主动推动已关闭：不会后台巡检、不会产提案；现有对话、定时任务、审批和动态流保持不变。"}
            </p>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <label className="grid min-w-0 gap-1 text-sm">
                巡检间隔（分钟）
                <input className={fieldClass} type="number" min={0} value={settings.minIntervalMinutes} onChange={(event) => patchSettings({ minIntervalMinutes: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                对话安静阈值（分钟）
                <input className={fieldClass} type="number" min={0} value={settings.quietMinutes} onChange={(event) => patchSettings({ quietMinutes: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                每日巡检上限
                <input className={fieldClass} type="number" min={1} value={settings.dailyInspectionLimit} onChange={(event) => patchSettings({ dailyInspectionLimit: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                每日主动提案上限
                <input className={fieldClass} type="number" min={0} value={settings.dailyProposalLimit} onChange={(event) => patchSettings({ dailyProposalLimit: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                单次巡检 token 预算（0 不限）
                <input className={fieldClass} type="number" min={0} value={settings.inspectTokenBudget} onChange={(event) => patchSettings({ inspectTokenBudget: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                停滞阈值（小时）
                <input className={fieldClass} type="number" min={1} value={settings.stallHours} onChange={(event) => patchSettings({ stallHours: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                临近节点窗口（小时）
                <input className={fieldClass} type="number" min={1} value={settings.dueSoonHours} onChange={(event) => patchSettings({ dueSoonHours: Number(event.target.value) })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                免打扰开始（HH:mm）
                <input className={fieldClass} type="time" value={settings.dndStart} onChange={(event) => patchSettings({ dndStart: event.target.value })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                免打扰结束（HH:mm）
                <input className={fieldClass} type="time" value={settings.dndEnd} onChange={(event) => patchSettings({ dndEnd: event.target.value })} />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                时区（IANA）
                <input className={fieldClass} value={settings.timezone} onChange={(event) => patchSettings({ timezone: event.target.value })} />
              </label>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button type="button" className={buttonClass} data-testid="goal-settings-save" disabled={saveSettings.isPending} onClick={() => saveSettings.mutate(settings)}>保存设置</button>
              {settingsMessage ? <p role="status" className="text-sm text-ok">{settingsMessage}</p> : null}
              {settingsError ? <p role="alert" className="text-sm text-danger">{settingsError}</p> : null}
            </div>
          </section>

          <section className="grid min-w-0 gap-3" data-testid="goal-list">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-medium">长期目标</h2>
              <button type="button" className={buttonClass} data-testid="goal-inspect" disabled={inspectNow.isPending} onClick={() => inspectNow.mutate()}>立即回看</button>
            </div>
            {inspectMessage ? <p role="status" className="text-sm text-ok [overflow-wrap:anywhere]">{inspectMessage}</p> : null}
            {inspectError ? <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">{inspectError}</p> : null}
            <form
              className="grid min-w-0 gap-3 rounded-xl border border-line bg-surface p-3"
              data-testid="goal-create"
              onSubmit={(event) => {
                event.preventDefault();
                createGoal.mutate();
              }}
            >
              <h3 className="text-sm font-medium">新建目标</h3>
              <label className="grid min-w-0 gap-1 text-sm">
                标题
                <input className={fieldClass} value={newTitle} onChange={(event) => setNewTitle(event.target.value)} placeholder="例如：三个月内上线独立博客" />
              </label>
              <label className="grid min-w-0 gap-1 text-sm">
                说明
                <textarea className={fieldClass} value={newDescription} onChange={(event) => setNewDescription(event.target.value)} />
              </label>
              <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="grid min-w-0 gap-1 text-sm">
                  关键节点（可选）
                  <input className={fieldClass} type="datetime-local" value={newDueAt} onChange={(event) => setNewDueAt(event.target.value)} />
                </label>
                <label className="flex items-center gap-2 self-end text-sm">
                  <input type="checkbox" checked={newProactive} onChange={(event) => setNewProactive(event.target.checked)} />
                  开启主动推动
                </label>
              </div>
              <button type="submit" className={`${buttonClass} justify-self-start`} disabled={createGoal.isPending || newTitle.trim().length === 0 || !selectedBotId}>创建目标</button>
              {goalError ? <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">{goalError}</p> : null}
            </form>
            {data.data.goals.length === 0 ? <p className="text-sm text-muted">还没有长期目标。新建一个，或让伙伴在对话里提议。</p> : null}
            <div className="grid min-w-0 gap-3">
              {data.data.goals.map((goal) => (
                <article key={goal.id} className="grid min-w-0 gap-2 rounded-xl border border-line bg-surface p-3 text-sm" data-testid="goal-card" data-status={goal.status}>
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                    <div className="grid min-w-0 gap-1">
                      <h3 className="min-w-0 font-medium [overflow-wrap:anywhere]">{goal.title}</h3>
                      <p className="text-muted">{STATUS_LABEL[goal.status] ?? goal.status} · 主动推动{goal.proactiveEnabled ? "已开" : "已关"}{goal.dueAt ? ` · 关键节点 ${goal.dueAt}` : ""}</p>
                    </div>
                    {goal.status === "draft" ? <p className="font-medium text-amber-fg">待你确认后才参与巡检</p> : null}
                  </div>
                  {goal.description ? <p className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{goal.description}</p> : null}
                  {goal.lastProgressSummary ? <p className="min-w-0 text-secondary [overflow-wrap:anywhere]">最近进展：{goal.lastProgressSummary}</p> : null}
                  {goal.lastProgressAt ? <p className="text-xs text-muted">进展更新于 {goal.lastProgressAt}</p> : null}
                  {goal.sourceTaskId ? <p className="text-xs text-muted">由伙伴在任务 {goal.sourceTaskId} 中提议</p> : null}
                  <div className="flex min-w-0 flex-wrap gap-2">
                    {goal.status === "draft" ? (
                      <button type="button" className={buttonClass} disabled={confirmGoal.isPending} onClick={() => confirmGoal.mutate(goal.id)}>确认并开启</button>
                    ) : null}
                    {goal.status === "active" ? (
                      <>
                        <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => updateGoal.mutate({ id: goal.id, patch: { proactiveEnabled: !goal.proactiveEnabled } })}>{goal.proactiveEnabled ? "关闭主动推动" : "开启主动推动"}</button>
                        <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => updateGoal.mutate({ id: goal.id, patch: { status: "paused" } })}>暂停</button>
                        <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => updateGoal.mutate({ id: goal.id, patch: { status: "completed" } })}>标记完成</button>
                      </>
                    ) : null}
                    {goal.status === "paused" ? (
                      <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => updateGoal.mutate({ id: goal.id, patch: { status: "active" } })}>恢复</button>
                    ) : null}
                    {goal.status === "completed" ? (
                      <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => updateGoal.mutate({ id: goal.id, patch: { status: "active" } })}>重新进行</button>
                    ) : null}
                    {goal.status !== "archived" ? (
                      <>
                        <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => setEditing({ id: goal.id, title: goal.title, description: goal.description, dueAt: toLocalInput(goal.dueAt) })}>编辑</button>
                        <button type="button" className={ghostClass} disabled={updateGoal.isPending} onClick={() => updateGoal.mutate({ id: goal.id, patch: { status: "archived", proactiveEnabled: false } })}>归档</button>
                      </>
                    ) : null}
                    <button type="button" className={dangerClass} disabled={deleteGoal.isPending} onClick={() => deleteGoal.mutate(goal.id)}>删除</button>
                  </div>
                  {editing?.id === goal.id ? (
                    <form
                      className="grid min-w-0 gap-2 rounded-lg border border-line bg-canvas p-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const dueIso = toIso(editing.dueAt);
                        updateGoal.mutate({ id: goal.id, patch: { title: editing.title, description: editing.description, ...(dueIso ? { dueAt: dueIso } : {}) } });
                      }}
                    >
                      <label className="grid min-w-0 gap-1">
                        标题
                        <input className={fieldClass} value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} />
                      </label>
                      <label className="grid min-w-0 gap-1">
                        说明
                        <textarea className={fieldClass} value={editing.description} onChange={(event) => setEditing({ ...editing, description: event.target.value })} />
                      </label>
                      <label className="grid min-w-0 gap-1">
                        关键节点
                        <input className={fieldClass} type="datetime-local" value={editing.dueAt} onChange={(event) => setEditing({ ...editing, dueAt: event.target.value })} />
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <button type="submit" className={buttonClass} disabled={updateGoal.isPending}>保存修改</button>
                        <button type="button" className={ghostClass} onClick={() => setEditing(null)}>取消</button>
                      </div>
                    </form>
                  ) : null}
                </article>
              ))}
            </div>
          </section>

          <section className="grid min-w-0 gap-3" data-testid="goal-proposals">
            <h2 className="text-base font-medium">下一步提案</h2>
            {data.data.proposals.length === 0 ? <p className="text-sm text-muted">还没有提案。开启主动推动后，巡检发现时机就会送提案过来。</p> : null}
            <div className="grid min-w-0 gap-3">
              {data.data.proposals.map((proposal) => (
                <ProposalCardView key={proposal.id} proposal={proposal} />
              ))}
            </div>
          </section>

          <section className="grid min-w-0 gap-3" data-testid="goal-policies">
            <h2 className="text-base font-medium">授权边界</h2>
            <p className="text-sm text-muted">优先级：永不主动提 &gt; 必须先问 &gt; 可不问就做 &gt; 默认必须先问。撤销立即生效。</p>
            {data.data.policies.length === 0 ? <p className="text-sm text-muted">还没有规则，默认全部必须先问。</p> : null}
            <ul className="grid min-w-0 gap-2">
              {data.data.policies.map((policy) => (
                <li key={policy.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface p-3 text-sm" data-testid="policy-row">
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    <strong>{POLICY_MODE_LABEL[policy.mode] ?? policy.mode}</strong> · {policy.scopeLabel}
                    {policy.goalId ? ` · 目标 ${policy.goalId}` : " · 全部目标"}
                    {parseTopics(policy.matchJson) ? ` · 话题：${parseTopics(policy.matchJson)}` : " · 全部话题"}
                    {policy.revokedAt ? ` · 已于 ${policy.revokedAt} 撤销` : ""}
                  </span>
                  {policy.revokedAt ? null : (
                    <button type="button" className={ghostClass} disabled={revokePolicy.isPending} onClick={() => revokePolicy.mutate(policy.id)}>撤销</button>
                  )}
                </li>
              ))}
            </ul>
            <form
              className="grid min-w-0 gap-3 rounded-xl border border-line bg-surface p-3"
              data-testid="policy-create"
              onSubmit={(event) => {
                event.preventDefault();
                createPolicy.mutate();
              }}
            >
              <h3 className="text-sm font-medium">新增规则</h3>
              <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="grid min-w-0 gap-1 text-sm">
                  类型
                  <select className={fieldClass} value={policyMode} onChange={(event) => setPolicyMode(event.target.value)}>
                    <option value="auto">可不问就做</option>
                    <option value="ask">必须先问</option>
                    <option value="never">永不主动提</option>
                  </select>
                </label>
                <label className="grid min-w-0 gap-1 text-sm">
                  适用目标
                  <select className={fieldClass} value={policyGoalId} onChange={(event) => setPolicyGoalId(event.target.value)}>
                    <option value="">全部目标</option>
                    {data.data.goals.map((goal) => <option key={goal.id} value={goal.id}>{goal.title}</option>)}
                  </select>
                </label>
                <label className="grid min-w-0 gap-1 text-sm">
                  话题关键词（逗号分隔，留空表示全部）
                  <input className={fieldClass} value={policyTopics} onChange={(event) => setPolicyTopics(event.target.value)} />
                </label>
                <label className="grid min-w-0 gap-1 text-sm">
                  规则说明（可选）
                  <input className={fieldClass} value={policyLabel} onChange={(event) => setPolicyLabel(event.target.value)} />
                </label>
              </div>
              <button type="submit" className={`${buttonClass} justify-self-start`} disabled={createPolicy.isPending}>添加规则</button>
              {policyError ? <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">{policyError}</p> : null}
            </form>
          </section>

          <section className="grid min-w-0 gap-3" data-testid="goal-inspections">
            <h2 className="text-base font-medium">巡检记录</h2>
            {data.data.inspections.length === 0 ? <p className="text-sm text-muted">还没有巡检记录。</p> : null}
            <ul className="grid min-w-0 gap-2">
              {data.data.inspections.map((item) => (
                <li key={item.id} className="grid min-w-0 gap-1 rounded-xl border border-line bg-surface p-3 text-sm" data-testid="inspection-row">
                  <span className="font-medium">{INSPECTION_STATE_LABEL[item.state] ?? item.state} · {INSPECTION_SOURCE_LABEL[item.triggerSource] ?? item.triggerSource}</span>
                  <span className="text-muted [overflow-wrap:anywhere]">
                    {item.startedAt}
                    {item.skipReason ? ` · ${SKIP_REASON_LABEL[item.skipReason] ?? item.skipReason}` : ""}
                    {` · ${item.tokensUsed ?? 0} token`}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </section>
  );
}