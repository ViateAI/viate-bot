import type { AppDatabase } from "../db/index.js";
import { settingsRepository } from "../db/settings.js";

export const SKILL_PROPOSAL_POLICY_KEY = "skill.proposal_policy";

export interface SkillProposalPolicy {
  enabled: boolean;
  maxPerBotPerDay: number;
  maxPendingPerUser: number;
  maxPerTask: number;
  minTaskSteps: number;
  minContentChars: number;
}

export const DEFAULT_SKILL_PROPOSAL_POLICY: SkillProposalPolicy = {
  enabled: true,
  maxPerBotPerDay: 3,
  maxPendingPerUser: 10,
  maxPerTask: 1,
  minTaskSteps: 2,
  minContentChars: 80,
};

const LIMIT = 100_000;

export class SkillProposalPolicyRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillProposalPolicyRejected";
  }
}

/** 缺省或损坏时回到安全默认。不会把坏配置读成「无限提议」。 */
export function parseSkillProposalPolicy(value: unknown): SkillProposalPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_SKILL_PROPOSAL_POLICY };
  const record = value as Record<string, unknown>;
  const enabled = record.enabled;
  if (typeof enabled !== "boolean") return { ...DEFAULT_SKILL_PROPOSAL_POLICY };
  const numbers = [
    record.maxPerBotPerDay,
    record.maxPendingPerUser,
    record.maxPerTask,
    record.minTaskSteps,
    record.minContentChars,
  ];
  if (numbers.some((item) => !validLimit(item))) return { ...DEFAULT_SKILL_PROPOSAL_POLICY };
  return {
    enabled,
    maxPerBotPerDay: record.maxPerBotPerDay as number,
    maxPendingPerUser: record.maxPendingPerUser as number,
    maxPerTask: record.maxPerTask as number,
    minTaskSteps: record.minTaskSteps as number,
    minContentChars: record.minContentChars as number,
  };
}

export function readSkillProposalPolicy(db: AppDatabase): SkillProposalPolicy {
  return parseSkillProposalPolicy(settingsRepository(db).getJson(SKILL_PROPOSAL_POLICY_KEY));
}

export function saveSkillProposalPolicy(db: AppDatabase, input: unknown): SkillProposalPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new SkillProposalPolicyRejected("策略不合法");
  const record = input as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") throw new SkillProposalPolicyRejected("enabled 必须是布尔值");
  const policy: SkillProposalPolicy = {
    enabled: record.enabled,
    maxPerBotPerDay: requireLimit(record.maxPerBotPerDay, "maxPerBotPerDay"),
    maxPendingPerUser: requireLimit(record.maxPendingPerUser, "maxPendingPerUser"),
    maxPerTask: requireLimit(record.maxPerTask, "maxPerTask"),
    minTaskSteps: requireLimit(record.minTaskSteps, "minTaskSteps"),
    minContentChars: requireLimit(record.minContentChars, "minContentChars"),
  };
  settingsRepository(db).setJson(SKILL_PROPOSAL_POLICY_KEY, policy);
  return policy;
}

function validLimit(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= LIMIT;
}

function requireLimit(value: unknown, name: string): number {
  if (!validLimit(value)) throw new SkillProposalPolicyRejected(`${name} 必须是 0 到 ${LIMIT} 的整数`);
  return value as number;
}
