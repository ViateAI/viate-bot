import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { api } from "./api.js";
import { ScanRow } from "./scan-row.js";

interface Overview {
  provisionedUsers: number;
  activeUsers1d: number;
  machinesRunning: number;
  tasksToday: number;
  tasksSucceededToday: number;
  costUsdToday: number;
  anomalies: Array<{ machineId: string; kind: "heartbeat" | "disk" | "error" }>;
  failureClasses: Array<{ errorClass: string; count: number }>;
  activeTrend: Array<{ day: string; count: number }>;
  alerts: Array<{ kind: "machine" | "routine"; target: string }>;
  routinePunctuality7d: {
    planned: number;
    onTime: number;
    late: number;
    missed: number;
    skipped: number;
    onTimeRate: number | null;
  };
  goalsGovernance?: {
    today: GoalGovernanceAggregate;
    last7d: GoalGovernanceAggregate;
  };
}

interface GoalGovernanceAggregate {
  inspections: number;
  proposals: number;
  adopted: number;
  rejected: number;
  adoptionRate: number | null;
  inspectionTokens: number;
  executionTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

interface AuditRow {
  id: string;
  ts: string;
  actorUserId: string | null;
  action: string;
  target: string;
}

interface ClusterMember {
  userId: string;
  email: string;
  name: string;
  machineId: string | null;
  machineState: string | null;
  machineAnomalies: Array<"heartbeat" | "disk" | "error">;
  lastHeartbeatAt: string | null;
  botCount: number;
  activity: "waiting_approval" | "waiting_input" | "waiting_takeover" | "running" | "queued" | "idle";
  waitingApprovalCount: number;
  waitingInputCount: number;
  waitingTakeoverCount: number;
  runningCount: number;
  queuedCount: number;
  failedTasks: number;
  budgetExceededCount: number;
  stuck: boolean;
  stuckReasons: string[];
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
  taskTokenBudget: number | null;
}

type ClusterWindow = "24h" | "7d";
type ClusterFilter = "all" | "stuck" | "running" | "budget";
type ClusterSort = "cost" | "tokens" | "requests" | "failed";

const activityLabel: Record<ClusterMember["activity"], string> = {
  waiting_approval: "等待批准",
  waiting_input: "等待输入",
  waiting_takeover: "等待接管",
  running: "工作中",
  queued: "排队中",
  idle: "空闲",
};

const machineAnomalyLabel: Record<ClusterMember["machineAnomalies"][number], string> = {
  heartbeat: "心跳中断",
  disk: "磁盘",
  error: "机器异常",
};

const stuckReasonLabel: Record<string, string> = {
  heartbeat: "心跳中断",
  disk: "磁盘",
  error: "机器异常",
  waiting_approval: "等待批准",
  waiting_input: "等待输入",
  waiting_takeover: "等待接管",
  failed: "近期失败",
  budget: "预算触顶",
};

const clusterSortField: Record<ClusterSort, (member: ClusterMember) => number | null> = {
  cost: (member) => member.costUsd,
  tokens: (member) => member.totalTokens,
  requests: (member) => member.requests,
  failed: (member) => member.failedTasks,
};

const clusterFilterLabel: Record<ClusterFilter, string> = {
  all: "全部",
  stuck: "仅看卡住与异常",
  running: "运行中",
  budget: "预算触顶",
};

const clusterSortLabel: Record<ClusterSort, string> = {
  cost: "费用",
  tokens: "token",
  requests: "请求数",
  failed: "失败数",
};

function clusterMatches(member: ClusterMember, filter: ClusterFilter): boolean {
  if (filter === "stuck") return member.stuck;
  if (filter === "running") return member.activity === "running" || member.runningCount > 0;
  if (filter === "budget") return member.budgetExceededCount > 0;
  return true;
}

function stuckText(member: ClusterMember): string {
  if (!member.stuck && member.stuckReasons.length === 0) return "—";
  if (member.stuckReasons.length === 0) return "卡住";
  return member.stuckReasons.map((reason) => stuckReasonLabel[reason] ?? reason).join("、");
}

function activityText(member: ClusterMember): string {
  const label = activityLabel[member.activity] ?? member.activity;
  const counts = [
    member.runningCount > 0 ? `运行 ${member.runningCount}` : "",
    member.queuedCount > 0 ? `排队 ${member.queuedCount}` : "",
  ].filter((part) => part !== "");
  return counts.length > 0 ? `${label}（${counts.join("，")}）` : label;
}

function costText(costUsd: number | null | undefined): string {
  if (costUsd === null || costUsd === undefined) return "—";
  return costUsd.toFixed(4).replace(/\.?0+$/, "");
}

function governanceRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function ClusterCell({ id, label, className, children }: { id: string; label: string; className?: string; children: ReactNode }) {
  return (
    <td headers={id} className={className}>
      <span className="vb-user-label text-muted">{label}</span>
      {children}
    </td>
  );
}

function ClusterBoard() {
  const [windowKey, setWindowKey] = useState<ClusterWindow>("24h");
  const [filter, setFilter] = useState<ClusterFilter>("all");
  const [sort, setSort] = useState<ClusterSort>("cost");
  const [query, setQuery] = useState("");
  const cluster = useQuery({
    queryKey: ["admin-cluster", windowKey],
    queryFn: () => api<{ window: string; members: ClusterMember[] }>(`/api/admin/cluster/members?window=${windowKey}`),
  });
  const members = cluster.data?.members ?? [];
  const needle = query.trim().toLowerCase();
  const rows = members
    .filter((member) => clusterMatches(member, filter))
    .filter((member) => needle === "" || member.email.toLowerCase().includes(needle) || member.name.toLowerCase().includes(needle))
    .sort((left, right) => {
      const a = clusterSortField[sort](left);
      const b = clusterSortField[sort](right);
      if (a === null && b === null) return left.email.localeCompare(right.email);
      if (a === null) return 1;
      if (b === null) return -1;
      return b - a || left.email.localeCompare(right.email);
    });
  return (
    <section className="grid min-w-0 gap-3">
      <h2 className="text-sm font-medium text-secondary">集群成员运行态与成本</h2>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          时间范围
          <select data-testid="cluster-window" className="ui-field" value={windowKey} onChange={(event) => setWindowKey(event.target.value === "7d" ? "7d" : "24h")}>
            <option value="24h">近 24 小时</option>
            <option value="7d">近 7 天</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          过滤
          <select
            data-testid="cluster-filter"
            className="ui-field"
            value={filter}
            onChange={(event) => setFilter(event.target.value as ClusterFilter)}
          >
            {(Object.keys(clusterFilterLabel) as ClusterFilter[]).map((key) => (
              <option key={key} value={key}>{clusterFilterLabel[key]}</option>
            ))}
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-sm">
          搜索邮箱或名字
          <input data-testid="cluster-search" className="ui-field" type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          排序（降序）
          <select data-testid="cluster-sort" className="ui-field" value={sort} onChange={(event) => setSort(event.target.value as ClusterSort)}>
            {(Object.keys(clusterSortLabel) as ClusterSort[]).map((key) => (
              <option key={key} value={key}>{clusterSortLabel[key]}</option>
            ))}
          </select>
        </label>
      </div>
      {cluster.isPending ? <p className="text-sm text-muted">正在加载集群成员…</p> : null}
      {cluster.isError ? <p role="alert" className="ui-alert">集群成员加载失败</p> : null}
      {cluster.data && members.length === 0 ? <p className="text-sm text-muted">没有集群成员</p> : null}
      {cluster.data && members.length > 0 && rows.length === 0 ? <p className="text-sm text-muted">没有匹配的成员</p> : null}
      {rows.length > 0 ? (
        <div className="@container relative min-w-0 overflow-x-auto rounded-xl border border-line bg-canvas p-3">
          <table data-testid="cluster-table" className="vb-cluster-table text-left text-sm">
            <thead className="bg-surface text-muted">
              <tr>
                <th id="vb-cluster-member" scope="col" className="py-2">成员</th>
                <th id="vb-cluster-machine" scope="col">机器</th>
                <th id="vb-cluster-activity" scope="col">伙伴状态</th>
                <th id="vb-cluster-stuck" scope="col">卡住原因</th>
                <th id="vb-cluster-requests" scope="col">请求</th>
                <th id="vb-cluster-tokens" scope="col">token</th>
                <th id="vb-cluster-cost" scope="col">费用</th>
                <th id="vb-cluster-failed" scope="col">失败</th>
                <th id="vb-cluster-budget" scope="col">预算触顶</th>
                <th id="vb-cluster-task-budget" scope="col">单任务预算</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((member) => (
                <tr key={member.userId} data-testid="cluster-row" className="border-t border-line">
                  <ClusterCell id="vb-cluster-member" label="成员">
                    <span className="block min-w-0 [overflow-wrap:anywhere]">{member.email}</span>
                    <span className="block text-muted">{member.name} · {member.botCount} 伙伴</span>
                  </ClusterCell>
                  <ClusterCell id="vb-cluster-machine" label="机器" className="text-muted">
                    <span className="block min-w-0 [overflow-wrap:anywhere]">{member.machineId ? <IdText value={member.machineId} /> : "无"}</span>
                    <span className="block">{member.machineState ?? "无机器"}{member.machineAnomalies.length > 0 ? ` · ${member.machineAnomalies.map((kind) => machineAnomalyLabel[kind] ?? kind).join("、")}` : ""}</span>
                  </ClusterCell>
                  <ClusterCell id="vb-cluster-activity" label="伙伴状态">{activityText(member)}</ClusterCell>
                  <ClusterCell id="vb-cluster-stuck" label="卡住原因" className={member.stuck ? "text-danger" : "text-muted"}>{stuckText(member)}</ClusterCell>
                  <ClusterCell id="vb-cluster-requests" label="请求" className="tabular-nums">{member.requests}</ClusterCell>
                  <ClusterCell id="vb-cluster-tokens" label="token" className="tabular-nums">{member.totalTokens}</ClusterCell>
                  <ClusterCell id="vb-cluster-cost" label="费用" className="tabular-nums">{costText(member.costUsd)}</ClusterCell>
                  <ClusterCell id="vb-cluster-failed" label="失败" className="tabular-nums">{member.failedTasks}</ClusterCell>
                  <ClusterCell id="vb-cluster-budget" label="预算触顶" className="tabular-nums">{member.budgetExceededCount}</ClusterCell>
                  <ClusterCell id="vb-cluster-task-budget" label="单任务预算" className="tabular-nums">{member.taskTokenBudget === null || member.taskTokenBudget === undefined ? "—" : String(member.taskTokenBudget)}</ClusterCell>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

export function AdminMetrics() {
  const overview = useQuery({
    queryKey: ["admin-overview"],
    queryFn: () => api<Overview>("/api/admin/overview"),
  });
  const data = overview.data;
  const rate = data && data.tasksToday > 0 ? Math.round((data.tasksSucceededToday / data.tasksToday) * 100) : 0;
  const punctual = data?.routinePunctuality7d;
  const punctualRate = punctual?.onTimeRate == null ? "—" : `${(punctual.onTimeRate * 100).toFixed(1)}%`;
  const governance = data?.goalsGovernance;
  return (
    <section className="work-page grid min-w-0 gap-6">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">运维总览</h1>
      </div>
      {overview.isPending ? <p className="text-muted">正在加载…</p> : null}
      {overview.isError ? <p role="alert" className="ui-alert">看板加载失败</p> : null}
      {data ? (
        <>
          <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
            <Stat label="已开通" value={String(data.provisionedUsers)} />
            <Stat label="近 24 小时活跃" value={String(data.activeUsers1d)} />
            <Stat label="运行中的机器" value={String(data.machinesRunning)} />
            <Stat label="今日任务" value={String(data.tasksToday)} />
            <Stat label="今日成功率" value={`${rate}%`} />
            <Stat label="今日费用" value={data.costUsdToday.toFixed(4)} />
          </dl>
          {punctual ? (
            <div data-testid="routine-punctuality">
              <h2 className="mb-2 text-sm text-muted">定时任务按时率（近 7 天）</h2>
              <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
                <Stat label="按时率" value={punctualRate} />
                <Stat label="计划次数" value={String(punctual.planned)} />
                <Stat label="按时" value={String(punctual.onTime)} />
                <Stat label="迟到" value={String(punctual.late)} />
                <Stat label="错过" value={String(punctual.missed)} />
                <Stat label="跳过" value={String(punctual.skipped)} />
              </dl>
              <p className="mt-2 text-xs text-muted">计划时刻后 2 分钟内开始算按时。跳过不计入按时率。控制面停机错过的次数记在「错过」。</p>
            </div>
          ) : null}
          {governance ? (
            <div data-testid="goals-governance">
              <h2 className="mb-2 text-sm text-muted">主动推动目标治理（近 7 天 / 今日）</h2>
              <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                <Stat label="巡检次数" value={`${governance.last7d.inspections} / ${governance.today.inspections}`} />
                <Stat label="提案数" value={`${governance.last7d.proposals} / ${governance.today.proposals}`} />
                <Stat label="采纳率" value={governanceRate(governance.last7d.adoptionRate)} />
                <Stat label="拒绝数" value={`${governance.last7d.rejected} / ${governance.today.rejected}`} />
                <Stat label="巡检 token" value={`${governance.last7d.inspectionTokens} / ${governance.today.inspectionTokens}`} />
                <Stat label="执行 token" value={`${governance.last7d.executionTokens} / ${governance.today.executionTokens}`} />
                <Stat label="总 token" value={`${governance.last7d.totalTokens} / ${governance.today.totalTokens}`} />
                <Stat label="外源费用" value={costText(governance.last7d.costUsd)} />
              </dl>
              <p className="mt-2 text-xs text-muted">只展示聚合计数、token 预算口径用量与可用外源费用，不包含任何目标正文、提案内容或禁提话题。</p>
            </div>
          ) : null}
          <div className="grid gap-4 md:grid-cols-2">
            <section className={`rounded-xl border p-4 ${data.anomalies.length > 0 ? "border-danger-border bg-danger-bg" : "border-line bg-surface"}`}>
              <h2 className={`mb-2 text-sm ${data.anomalies.length > 0 ? "text-danger" : "text-muted"}`}>资源异常</h2>
              <ul className="grid gap-1 text-sm">
                {data.anomalies.length === 0 ? <li className="text-muted">没有</li> : null}
                {data.anomalies.map((item) => (
                  <li key={`${item.machineId}-${item.kind}`}>
                    <ScanRow tone="dark" subject={<IdText value={item.machineId} />} status={anomalyLabel[item.kind]} />
                  </li>
                ))}
              </ul>
            </section>
            <section className={`rounded-xl border p-4 ${data.alerts.length > 0 ? "border-danger-border bg-danger-bg" : "border-line bg-surface"}`}>
              <h2 className={`mb-2 text-sm ${data.alerts.length > 0 ? "text-danger" : "text-muted"}`}>站内告警</h2>
              <ul className="grid gap-1 text-sm">
                {data.alerts.length === 0 ? <li className="text-muted">没有</li> : null}
                {data.alerts.map((item) => (
                  <li key={`${item.kind}-${item.target}`}>
                    <ScanRow tone="dark" subject={<IdText value={item.target} />} status={alertLabel[item.kind]} />
                  </li>
                ))}
              </ul>
            </section>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <section className="rounded-xl border border-line bg-surface p-4">
              <h2 className="mb-2 text-sm text-muted">失败类别</h2>
              <ul className="grid gap-1 text-sm">
                {data.failureClasses.length === 0 ? <li className="text-muted">没有</li> : null}
                {data.failureClasses.map((item) => (
                  <li key={item.errorClass}>
                    <ScanRow tone="dark" subject={item.errorClass} status={String(item.count)} />
                  </li>
                ))}
              </ul>
            </section>
            <section className="rounded-xl border border-line bg-surface p-4">
              <h2 className="mb-2 text-sm text-muted">活跃趋势</h2>
              <ul className="grid gap-1 text-sm">
                {data.activeTrend.map((item) => (
                  <li key={item.day}>
                    <ScanRow tone="dark" subject={item.day} status={String(item.count)} />
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </>
      ) : null}
      <ClusterBoard />
    </section>
  );
}

export function AdminAudit() {
  const audit = useQuery({
    queryKey: ["admin-audit"],
    queryFn: () => api<{ audit: AuditRow[] }>("/api/admin/audit"),
  });
  return (
    <section className="work-page grid min-w-0 gap-3">
      <div className="work-head">
        <h1 className="text-2xl font-semibold">审计</h1>
      </div>
      {audit.isPending ? <p className="text-sm text-muted">正在加载…</p> : null}
      {audit.isError ? <p role="alert" className="ui-alert">{audit.error.message}</p> : null}
      {audit.data && audit.data.audit.length === 0 ? <p className="text-sm text-muted">没有审计记录</p> : null}
      <ul className="text-sm">
        {(audit.data?.audit ?? []).map((row) => (
          <li key={row.id}>
            <ScanRow tone="dark" subject={row.action} meta={`${row.ts} · ${row.target}`} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Stat(props: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-3 py-2">
      <dt className="text-muted">{props.label}</dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums">{props.value}</dd>
    </div>
  );
}

const anomalyLabel = { heartbeat: "心跳", disk: "磁盘", error: "异常" } as const;
const alertLabel = { machine: "机器", routine: "定时任务" } as const;

function IdText({ value }: { value: string }) {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(value)) return value;
  return <span title={value}>{`${value.slice(0, 6)}…${value.slice(-4)}`}</span>;
}
