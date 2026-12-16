import { classifyTool, READ_ONLY_TOOLS, CONTROL_PLANE_TOOLS } from "../m2/risk.js";
import { browserTarget, normalizeBotPath, shellPrefixMatches, shellTokens } from "./rules.js";

export const CONSEQUENCES = ["read_only", "reversible_write", "external_send", "destructive", "financial_or_privileged"] as const;
export type Consequence = (typeof CONSEQUENCES)[number];

export const CONSEQUENCE_LABEL: Record<Consequence, string> = {
  read_only: "只读",
  reversible_write: "可逆写",
  external_send: "对外发送",
  destructive: "删除/破坏",
  financial_or_privileged: "资金/特权",
};

export const CONSEQUENCE_NOTE: Record<Consequence, string> = {
  read_only: "只读操作，不需要审批。",
  reversible_write: "可逆写操作。可以只放行这一次，或在本任务内放行同一范围。",
  external_send: "可能向外部发送或提交。必须逐次确认，不能本任务内放行，也不能批量允许。",
  destructive: "可能删除、破坏或提权。必须逐次确认，不能本任务内放行，也不能批量允许。",
  financial_or_privileged: "涉及资金、特权，或无法确认可逆。必须逐次确认，不能本任务内放行，也不能批量允许。",
};

export const DEFAULT_GRANT_TTL_SEC = 1800;
export const MAX_GRANT_TTL_SEC = 7200;

const DELETE_BINS: Record<string, true> = { rm: true, rmdir: true, unlink: true, shred: true, dd: true, mkfs: true, truncate: true, chmod: true, chown: true, kill: true, pkill: true, reboot: true, shutdown: true, sudo: true, su: true };
const SEND_BINS: Record<string, true> = { curl: true, wget: true, ssh: true, scp: true, rsync: true, nc: true, ncat: true, telnet: true, ftp: true, sftp: true, sendmail: true, mail: true };
const SEND_PAIRS: Record<string, true> = { "git push": true, "npm publish": true, "pnpm publish": true, "yarn publish": true, "docker push": true };
const PACKAGE_RUNNERS: Record<string, true> = { npm: true, pnpm: true, yarn: true, bun: true };
const INTERPRETERS: Record<string, true> = { node: true, nodejs: true, python: true, python2: true, python3: true, ruby: true, perl: true, php: true, deno: true, bun: true, bash: true, sh: true, zsh: true, dash: true };
const SUBCOMMANDS: Record<string, true> = { git: true, npm: true, pnpm: true, yarn: true, bun: true, cargo: true, go: true, docker: true, podman: true, kubectl: true, helm: true, make: true };
const INLINE_FLAGS: Record<string, true> = { "-e": true, "-c": true, "-r": true, "--eval": true, "--command": true };
const DELETE_WORDS: Record<string, true> = { delete: true, remove: true, destroy: true, drop: true, purge: true, truncate: true, wipe: true, revoke: true, uninstall: true, reset: true };
const SEND_WORDS: Record<string, true> = { send: true, post: true, publish: true, email: true, mail: true, message: true, notify: true, webhook: true, upload: true, share: true, broadcast: true, tweet: true, comment: true, reply: true, invite: true };
const MONEY_WORDS: Record<string, true> = { pay: true, payment: true, charge: true, transfer: true, purchase: true, buy: true, order: true, refund: true, withdraw: true, billing: true, invoice: true, checkout: true, subscribe: true };
const LOCK_KEYS = ["workspace", "project", "repo", "path", "dir", "directory", "cwd", "database", "table", "bucket", "index", "owner"] as const;
const REVERSIBLE_BROWSER: Record<string, true> = { browser_open: true, browser_scroll: true, browser_wait: true, browser_tabs: true };
const SUBMIT_BROWSER: Record<string, true> = { browser_click: true, browser_type: true, browser_select: true };

export interface ApprovalMeta {
  source: "manual" | "task_grant" | "auto_rule" | "skip_all";
  grantId?: string;
  ruleId?: string;
  scopeSummary?: string;
  consequence?: Consequence;
  label: string;
}

export type GrantScope =
  | { kind: "shell"; cwd: string; prefix: string[]; mode: "prefix" | "exact" }
  | { kind: "fs_write"; path: string }
  | { kind: "fs_write"; pathPrefix: string }
  | { kind: "mcp"; app: string; tool: string; locks: Record<string, string> }
  | { kind: "browser"; origin: string; pathPrefix: string };

export function approvalMetaLabel(source: ApprovalMeta["source"]): string {
  switch (source) {
    case "task_grant":
      return "自动放行 · 本任务授权";
    case "auto_rule":
      return "自动放行 · 自动规则";
    case "skip_all":
      return "自动放行 · 全部免审批";
    case "manual":
      return "已批准";
  }
}

export interface ClassifiedConsequence {
  consequence: Consequence;
  label: string;
  note: string;
  allowTaskGrant: boolean;
  allowBatch: boolean;
}

export function classifyConsequence(input: {
  tool: string;
  args: unknown;
  risky?: ReadonlySet<string>;
  fromBot?: boolean;
  browserUrl?: string;
}): ClassifiedConsequence {
  const consequence = rawConsequence(input);
  const open = consequence === "reversible_write" && input.fromBot !== true;
  return {
    consequence,
    label: CONSEQUENCE_LABEL[consequence],
    note: CONSEQUENCE_NOTE[consequence],
    allowTaskGrant: open && deriveGrantScope(input) !== undefined,
    allowBatch: open,
  };
}

/** 高后果或不可逆的操作永远需要用户本人逐次审批，任何自动授权都不能跳过。 */
export function needsManualApproval(consequence: Consequence): boolean {
  return consequence === "external_send" || consequence === "destructive" || consequence === "financial_or_privileged";
}

export function deriveGrantScope(input: {
  tool: string;
  args: unknown;
  risky?: ReadonlySet<string>;
  browserUrl?: string;
}): { scope: GrantScope; summary: string } | undefined {
  if (rawConsequence(input) !== "reversible_write") return undefined;
  if (input.tool === "shell_exec") return shellScope(input.args);
  if (input.tool === "fs_write") return fsScope(input.args);
  if (input.tool === "mcp_call") return mcpScope(input.args, input.risky);
  if (listed(REVERSIBLE_BROWSER, input.tool)) return browserScope(input.tool, input.args, input.browserUrl);
  return undefined;
}

export function grantScopeMatches(
  scope: GrantScope,
  input: { tool: string; args: unknown; risky?: ReadonlySet<string>; browserUrl?: string },
): boolean {
  const derived = deriveGrantScope(input);
  if (!derived || derived.scope.kind !== scope.kind) return false;
  if (scope.kind === "shell" && derived.scope.kind === "shell") {
    const cwd = shellCwd(record(input.args)?.cwd);
    const cmd = stringField(input.args, "cmd");
    if (!cwd || cwd !== scope.cwd || !cmd || !emptyEnv(record(input.args)?.env)) return false;
    return scope.mode === "exact" ? tokensEqual(cmd, scope.prefix) : shellPrefixMatches(cmd, scope.prefix);
  }
  if (scope.kind === "fs_write" && derived.scope.kind === "fs_write") {
    const path = stringField(input.args, "path");
    if (!path) return false;
    const file = normalizeBotPath(path);
    if (!file) return false;
    if ("path" in scope) return file === scope.path;
    const parent = file.slice(0, file.lastIndexOf("/"));
    return parent === scope.pathPrefix;
  }
  if (scope.kind === "mcp" && derived.scope.kind === "mcp") {
    return derived.scope.app === scope.app && derived.scope.tool === scope.tool && sameLocks(derived.scope.locks, scope.locks);
  }
  if (scope.kind === "browser" && derived.scope.kind === "browser") {
    return derived.scope.origin === scope.origin && derived.scope.pathPrefix === scope.pathPrefix;
  }
  return false;
}

function rawConsequence(input: { tool: string; args: unknown; risky?: ReadonlySet<string>; browserUrl?: string }): Consequence {
  const name = input.tool;
  if (READ_ONLY_TOOLS[name] || CONTROL_PLANE_TOOLS[name] || name === "package_app") return "read_only";
  if (name === "bulk_delete_action") return "destructive";
  if (name === "request_app_publish") return "external_send";
  if (name === "install_mcp" || name === "update_bot_profile" || name === "propose_approval_rule" || name.startsWith("desktop_")) {
    return "financial_or_privileged";
  }
  if (listed(SUBMIT_BROWSER, name)) return "external_send";
  if (listed(REVERSIBLE_BROWSER, name)) return "reversible_write";
  if (name === "shell_exec") return shellConsequence(input.args);
  if (name === "fs_write") return fsConsequence(input.args);
  if (name === "mcp_call") return mcpConsequence(input.args, input.risky);
  if (!classifyTool(name, input.args, input.risky)) return "read_only";
  return "financial_or_privileged";
}

function shellConsequence(args: unknown): Consequence {
  const body = record(args);
  const cmd = typeof body?.cmd === "string" ? body.cmd : "";
  const tokens = shellTokens(cmd);
  if (!tokens || !emptyEnv(body?.env)) return "destructive";
  if (isDestructiveShell(tokens)) return "destructive";
  if (isExternalShell(tokens)) return "external_send";
  if (!shellCwd(body?.cwd) || !shellGrant(tokens)) return "financial_or_privileged";
  return "reversible_write";
}

function fsConsequence(args: unknown): Consequence {
  const path = stringField(args, "path");
  if (!path || !fsScope(args)) return "financial_or_privileged";
  return "reversible_write";
}

function mcpConsequence(args: unknown, risky: ReadonlySet<string> | undefined): Consequence {
  const app = stringField(args, "app");
  const tool = stringField(args, "tool");
  if (!app || !tool) return "financial_or_privileged";
  if (risky?.has(`${app}:${tool}`)) return "financial_or_privileged";
  const words = toolWords(tool);
  if (words.some((word) => listed(DELETE_WORDS, word))) return "destructive";
  if (words.some((word) => listed(SEND_WORDS, word))) return "external_send";
  if (words.some((word) => listed(MONEY_WORDS, word))) return "financial_or_privileged";
  if (mcpLocks(args) === undefined) return "financial_or_privileged";
  return "reversible_write";
}

function isDestructiveShell(tokens: string[]): boolean {
  const [bin, sub] = tokens;
  if (!bin) return true;
  if (listed(DELETE_BINS, bin)) return true;
  if (isInline(tokens)) return true;
  if (bin === "find" && tokens.includes("-delete")) return true;
  if (bin === "git" && sub === "clean") return true;
  if (bin === "git" && sub === "reset" && tokens.includes("--hard")) return true;
  if (bin === "git" && sub === "checkout" && tokens.includes("--")) return true;
  return tokens.some((token) => token === "-f" || token === "--force" || token.startsWith("--force="));
}

function isExternalShell(tokens: string[]): boolean {
  const bin = tokens[0];
  if (!bin) return false;
  if (listed(SEND_BINS, bin)) return true;
  return listed(SEND_PAIRS, `${bin} ${tokens[1] ?? ""}`);
}

function isInline(tokens: string[]): boolean {
  const bin = tokens[0];
  if (!bin || !listed(INTERPRETERS, bin)) return false;
  return tokens.slice(1).some((token) => listed(INLINE_FLAGS, token) || token.startsWith("--eval=") || token.startsWith("--command="));
}

function shellGrant(tokens: string[]): { prefix: string[]; mode: "prefix" | "exact" } | undefined {
  const bin = tokens[0];
  if (!bin) return undefined;
  if (listed(PACKAGE_RUNNERS, bin) && tokens[1] === "run") {
    const script = tokens[2];
    if (!script || script.startsWith("-")) return undefined;
    return { prefix: tokens.slice(0, 3), mode: "prefix" };
  }
  if (listed(INTERPRETERS, bin)) {
    const script = tokens[1];
    if (!script || script.startsWith("-")) return undefined;
    return { prefix: tokens.slice(0, 2), mode: "prefix" };
  }
  if (listed(SUBCOMMANDS, bin)) {
    const sub = tokens[1];
    if (!sub || sub.startsWith("-")) return undefined;
    return { prefix: tokens.slice(0, 2), mode: "prefix" };
  }
  if (tokens.length === 1) return { prefix: [bin], mode: "exact" };
  return { prefix: tokens.slice(), mode: "exact" };
}

function shellScope(args: unknown): { scope: GrantScope; summary: string } | undefined {
  const body = record(args);
  const cmd = typeof body?.cmd === "string" ? body.cmd : "";
  const tokens = shellTokens(cmd);
  const cwd = shellCwd(body?.cwd);
  if (!tokens || !cwd || !emptyEnv(body?.env)) return undefined;
  const grant = shellGrant(tokens);
  if (!grant) return undefined;
  const summary = `命令 ${grant.prefix.join(" ")} · 目录 ${cwd}`;
  return { scope: { kind: "shell", cwd, prefix: grant.prefix, mode: grant.mode }, summary };
}

function fsScope(args: unknown): { scope: GrantScope; summary: string } | undefined {
  const path = stringField(args, "path");
  if (!path) return undefined;
  const file = normalizeBotPath(path);
  if (!file || file === "/home/bot") return undefined;
  const parent = file.slice(0, file.lastIndexOf("/"));
  if (parent === "/home/bot") return { scope: { kind: "fs_write", path: file }, summary: `文件 ${file}` };
  return { scope: { kind: "fs_write", pathPrefix: parent }, summary: `目录 ${parent} 中的文件` };
}

function mcpScope(args: unknown, risky: ReadonlySet<string> | undefined): { scope: GrantScope; summary: string } | undefined {
  if (mcpConsequence(args, risky) !== "reversible_write") return undefined;
  const app = stringField(args, "app");
  const tool = stringField(args, "tool");
  const locks = mcpLocks(args);
  if (!app || !tool || !locks) return undefined;
  const extra = Object.entries(locks).map(([key, value]) => `${key}=${value}`).join(" · ");
  const summary = extra ? `应用 ${app} · ${tool} · ${extra}` : `应用 ${app} · ${tool}`;
  return { scope: { kind: "mcp", app, tool, locks }, summary };
}

function browserScope(tool: string, args: unknown, browserUrl: string | undefined): { scope: GrantScope; summary: string } | undefined {
  const raw = tool === "browser_open" ? stringField(args, "url") : browserUrl;
  if (!raw) return undefined;
  const target = browserTarget(raw);
  if (!target) return undefined;
  const summary = `${target.origin}${target.pathname}`;
  return { scope: { kind: "browser", origin: target.origin, pathPrefix: target.pathname }, summary };
}

function mcpLocks(args: unknown): Record<string, string> | undefined {
  const body = record(args);
  const inner = body && "arguments" in body ? record(body.arguments) : undefined;
  const source = inner ?? {};
  const locks: Record<string, string> = {};
  for (const key of LOCK_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (typeof value !== "string" || value.length === 0) return undefined;
    locks[key] = value;
  }
  return locks;
}

function toolWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length > 0);
}

function shellCwd(cwd: unknown): string | undefined {
  if (cwd === undefined || cwd === null || cwd === "") return "/home/bot";
  if (typeof cwd !== "string") return undefined;
  return normalizeBotPath(cwd);
}

function emptyEnv(env: unknown): boolean {
  if (env === undefined || env === null) return true;
  if (typeof env !== "object" || Array.isArray(env)) return false;
  return Object.keys(env).length === 0;
}

function tokensEqual(command: string, prefix: string[]): boolean {
  const tokens = shellTokens(command);
  if (!tokens || tokens.length !== prefix.length) return false;
  return prefix.every((token, index) => token === tokens[index]);
}

function sameLocks(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function listed(table: Record<string, true>, key: string): boolean {
  return table[key] === true;
}

function stringField(args: unknown, key: string): string | undefined {
  const value = record(args)?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
