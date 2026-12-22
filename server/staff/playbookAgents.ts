import path from 'node:path';
import { AGENT_PRESETS, PLAYBOOK_AGENTS } from '../../shared/agentPresets';
import type { StaffProfile } from '../../shared/model';
import { AgentInput, readAgentSource, saveAgent, type AgentSource } from '../adapters/claude/agentWrite';
import { SUBAGENT_BASE_RULES } from '../deliveryRules';

// O roteiro da ficha chama agents pelo nome (executor, pesquisador, revisor). Sem eles no projeto,
// o funcionário não tem para quem delegar. Faltando no projeto e na conta, o Claudio’s Club cria o pronto em
// `<projeto>/.claude/agents`: aparece no quadro e dá para editar. O que já existe não é tocado.
// Todo agent da ficha (roteiro e `profile.agents`) vai por `--agents` em toda abertura, com as regras-base do Club somadas ao prompt (ver
// `SUBAGENT_BASE_RULES`). A fonte é a mesma do Codex (`findCodexAgents`): a pasta da worktree, a do projeto e a da conta. O arquivo não muda.

/** Formato de cada agent em `--agents` (o arquivo JSON que o claude aceita). */
export interface InlineAgent {
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
  effort?: string;
}

export interface PlaybookAgentsResult {
  /** Agents criados agora no projeto. */
  created: string[];
  /** Os agents que esta abertura entrega por `--agents`: a definição da fonte, com as regras-base somadas ao prompt. */
  inline: Record<string, InlineAgent>;
}

export async function ensurePlaybookAgents(
  profile: Pick<StaffProfile, 'playbook'> & { agents?: string[] },
  dirs: { projectPath: string; cwd: string; userAgentsDir: string; backupDir: string },
): Promise<PlaybookAgentsResult> {
  const out: PlaybookAgentsResult = { created: [], inline: {} };
  const playbook = profile.playbook ? PLAYBOOK_AGENTS[profile.playbook] : [];
  const projectAgents = path.join(dirs.projectPath, '.claude', 'agents');
  const cwdAgents = path.join(dirs.cwd, '.claude', 'agents');
  // Os agents da ficha (`agents`) somam-se aos do roteiro: só o roteiro cria preset; o da ficha que não existe em lugar nenhum é ignorado.
  for (const name of new Set([...playbook, ...(profile.agents ?? [])])) {
    let source =
      (await readAgentSource(cwdAgents, name)) ?? (await readAgentSource(projectAgents, name)) ?? (await readAgentSource(dirs.userAgentsDir, name));
    if (!source) {
      if (!playbook.includes(name)) continue;
      source = await createPreset(projectAgents, name, dirs.backupDir);
      if (!source) continue;
      out.created.push(name);
    }
    out.inline[name] = inline(source);
  }
  return out;
}

async function createPreset(dir: string, name: string, backupDir: string): Promise<AgentSource | null> {
  const preset = AGENT_PRESETS.find((p) => p.name === name);
  if (!preset) return null;
  const input = AgentInput.parse({
    name,
    description: preset.description,
    model: preset.model,
    effort: preset.effort,
    tools: preset.tools.split(',').map((t) => t.trim()).filter(Boolean),
    prompt: preset.prompt,
  });
  // Dois funcionários abrindo juntos: o segundo encontra o arquivo que o primeiro acabou de criar.
  return saveAgent(dir, input, backupDir).catch(() => readAgentSource(dir, name));
}

function inline(a: AgentSource): InlineAgent {
  return {
    description: a.description ?? a.name,
    // As regras-base somam ao prompt do agent (o que o projeto escreveu fica): o mesmo texto que vai no TOML do Codex.
    prompt: `${a.prompt}\n\n${SUBAGENT_BASE_RULES}`,
    ...(a.tools?.length && { tools: a.tools }),
    ...(a.model && a.model !== 'inherit' && { model: a.model }),
    ...(a.effort && { effort: a.effort }),
  };
}
