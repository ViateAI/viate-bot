import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import { CatalogRejected, type CatalogDeps } from "../apps/catalog.js";
import { proposeSkill } from "../apps/skill-proposals.js";

const schema = obj({
  name: str({ description: "技能名字。小写字母、数字和连字符，1 到 64 个字符。" }),
  description: str({ description: "一句话说明，最多 1024 个字符，不能包含引号或换行。" }),
  content: str({ description: "SKILL.md 正文，包含指令、工具用法和示例。不要写入密钥或配置原文。" }),
  note: str({ description: "提议理由，必填，最多 1000 字。用户批准前技能不会生效。" }),
});

export function proposeSkillTool(binding: {
  catalog: CatalogDeps;
  userId: string;
  botId: string;
  taskId: string;
  conversationId: string;
  trigger: () => string;
  stepCount: () => number;
  knownSecrets: () => readonly string[];
  configValues?: () => readonly string[];
}): AgentTool<typeof schema> {
  const tool: AgentTool<typeof schema> = {
    name: "propose_skill",
    label: "提议技能",
    description: "把可复用经验提议成技能草稿。只写入待审队列，批准前不会保存到机器，也不会被任何 bot 加载。",
    parameters: schema,
    execute: async (_toolCallId, params, signal) => {
      signal?.throwIfAborted();
      try {
        const saved = proposeSkill(binding.catalog, {
          userId: binding.userId,
          botId: binding.botId,
          taskId: binding.taskId,
          conversationId: binding.conversationId,
          trigger: binding.trigger(),
          stepCount: binding.stepCount(),
          name: params.name,
          description: params.description,
          content: params.content,
          note: params.note,
          knownSecrets: binding.knownSecrets(),
          ...(binding.configValues ? { configValues: binding.configValues() } : {}),
        });
        return {
          content: [{ type: "text" as const, text: `已提交技能草稿 ${saved.skillName}，等待你审阅。批准前不会生效。` }],
          details: { id: saved.id, name: saved.skillName },
        };
      } catch (error) {
        if (error instanceof CatalogRejected) throw new Error(error.message);
        throw error;
      }
    },
  };
  return tool;
}
