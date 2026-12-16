import type { ChatService } from "../agent/service.js";
import type { AppDatabase } from "../db/index.js";
import { buildInspectionPrompt } from "./prompt.js";
import { GoalError, goalService, type GoalRecord, type InspectionSource, type ProposalTrigger } from "./service.js";

export function inspectionPromptFor(
  db: AppDatabase,
  input: {
    userId: string;
    botId: string;
    triggerSource: InspectionSource;
    triggerKind: ProposalTrigger;
    goals: GoalRecord[];
    reasons: Record<string, ProposalTrigger[]>;
    now: Date;
  },
): string {
  const svc = goalService(db);
  const bot = db.$client.prepare("select name from bots where id=? and user_id=?").get(input.botId, input.userId) as { name: string } | undefined;
  const rejectedByGoal: Record<string, string[]> = {};
  const policiesByGoal: Record<string, Array<{ mode: "auto" | "ask" | "never"; label: string; topics: string[] }>> = {};
  for (const goal of input.goals) {
    rejectedByGoal[goal.id] = svc.rejectedTopics(goal.id);
    policiesByGoal[goal.id] = svc.policySummaryForPrompt(input.userId, input.botId, goal.id);
  }
  return buildInspectionPrompt({
    botName: bot?.name ?? "伙伴",
    work: {
      userId: input.userId,
      botId: input.botId,
      triggerSource: input.triggerSource,
      triggerKind: input.triggerKind,
      goals: input.goals,
      reasons: input.reasons,
    },
    now: input.now,
    rejectedByGoal,
    policiesByGoal,
  });
}

export function enqueueGoalInspection(
  deps: { db: AppDatabase; chat: Pick<ChatService, "enqueueGoalInspect"> },
  input: {
    userId: string;
    botId: string;
    triggerSource: InspectionSource;
    triggerKind: ProposalTrigger;
    goals: GoalRecord[];
    reasons: Record<string, ProposalTrigger[]>;
    now?: Date;
  },
): { inspectionId: string; taskId: string } {
  const now = input.now ?? new Date();
  const svc = goalService(deps.db);
  const inspection = svc.createInspection(input.userId, input.botId, input.triggerSource, now);
  const prompt = inspectionPromptFor(deps.db, { ...input, triggerSource: input.triggerSource, now });
  try {
    const taskId = deps.chat.enqueueGoalInspect({
      userId: input.userId,
      botId: input.botId,
      inspectionId: inspection.id,
      prompt,
    });
    svc.touchGoalsInspected(input.userId, input.goals.map((goal) => goal.id), now);
    return { inspectionId: inspection.id, taskId };
  } catch (error) {
    svc.updateInspection(inspection.id, { state: "failed", skipReason: "enqueue_failed", endedAt: now.toISOString() });
    if (error instanceof GoalError) throw error;
    throw error;
  }
}