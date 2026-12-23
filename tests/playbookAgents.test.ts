import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { readAgentSource } from '../server/adapters/claude/agentWrite';
import { SUBAGENT_BASE_RULES } from '../server/deliveryRules';
import { buildClaudeArgs } from '../server/staff/ficha';
import { staffSettings } from '../server/staff/launch';
import { ensurePlaybookAgents } from '../server/staff/playbookAgents';
import { removeTemp } from './support/tmp';

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-pb-'));
});
afterAll(() => removeTemp(root));

async function dirs(name: string) {
  const projectPath = path.join(root, name);
  const userAgentsDir = path.join(root, `${name}-user`);
  await fs.mkdir(projectPath, { recursive: true });
  return { projectPath, cwd: projectPath, userAgentsDir, backupDir: path.join(root, `${name}-bak`) };
}

describe('agents do roteiro', () => {
  it('cria no projeto os que faltam, com o modelo do pronto', async () => {
    const d = await dirs('a');
    const r = await ensurePlaybookAgents({ playbook: 'review-gate' }, d);
    expect(r.created).toEqual(['executor', 'executor-rapido', 'revisor']);
    expect(Object.keys(r.inline).sort()).toEqual(['executor', 'executor-rapido', 'revisor']); // os criados também vão por --agents, com as regras-base
    const executor = await readAgentSource(path.join(d.projectPath, '.claude', 'agents'), 'executor');
    expect(executor).toMatchObject({ model: 'sonnet', effort: 'medium', tools: expect.arrayContaining(['Edit', 'Bash']) });
    expect((await readAgentSource(path.join(d.projectPath, '.claude', 'agents'), 'executor-rapido'))?.model).toBe('haiku');
    expect((await readAgentSource(path.join(d.projectPath, '.claude', 'agents'), 'revisor'))?.model).toBe('sonnet');
    // Na segunda vez não cria nada.
    expect((await ensurePlaybookAgents({ playbook: 'review-gate' }, d)).created).toEqual([]);
  });

  it('não mexe no que já existe no projeto nem duplica o da conta', async () => {
    const d = await dirs('b');
    const own = path.join(d.projectPath, '.claude', 'agents', 'executor.md');
    await fs.mkdir(path.dirname(own), { recursive: true });
    await fs.writeFile(own, '---\nname: executor\ndescription: o meu executor, do jeito do projeto\nmodel: sonnet\n---\n\nmeu\n');
    await fs.mkdir(d.userAgentsDir, { recursive: true });
    await fs.writeFile(path.join(d.userAgentsDir, 'pesquisador.md'), '---\nname: pesquisador\ndescription: pesquisador da conta inteira\n---\n\nda conta\n');
    const r = await ensurePlaybookAgents({ playbook: 'scout-then-build' }, d);
    expect(r.created).toEqual(['executor-rapido']); // o executor é do projeto e o pesquisador é da conta: só falta o rápido
    expect(await fs.readFile(own, 'utf8')).toContain('model: sonnet');
    expect(await readAgentSource(path.join(d.projectPath, '.claude', 'agents'), 'pesquisador')).toBeNull();
  });

  it('sem roteiro, nada; numa worktree, os que faltam lá vão por --agents', async () => {
    const d = await dirs('c');
    expect(await ensurePlaybookAgents({ playbook: null }, d)).toEqual({ created: [], inline: {} });
    const wt = path.join(root, 'c-wt');
    await fs.mkdir(wt, { recursive: true });
    const r = await ensurePlaybookAgents({ playbook: 'plan-big-execute-small' }, { ...d, cwd: wt });
    expect(r.created).toEqual(['pesquisador', 'executor', 'executor-rapido', 'revisor']);
    expect(r.inline.executor).toMatchObject({ model: 'sonnet', effort: 'medium', prompt: expect.stringMatching(/^Você é um executor/), tools: expect.any(Array) });
    expect(r.inline['executor-rapido']).toMatchObject({ model: 'haiku', effort: 'low', prompt: expect.stringMatching(/^Você é um executor rápido/) });
  });

  it('as regras-base somam ao prompt de cada agent entregue, sem trocar o que o projeto escreveu', async () => {
    const d = await dirs('d');
    const own = path.join(d.projectPath, '.claude', 'agents', 'executor.md');
    await fs.mkdir(path.dirname(own), { recursive: true });
    await fs.writeFile(own, '---\nname: executor\ndescription: o executor do projeto\nmodel: opus\ntools: Read, Edit\n---\n\nFaça só o que o projeto pede.\n');
    const r = await ensurePlaybookAgents({ playbook: null, agents: ['executor'] }, d);
    expect(r.inline.executor).toEqual({
      description: 'o executor do projeto',
      prompt: `Faça só o que o projeto pede.\n\n${SUBAGENT_BASE_RULES}`,
      tools: ['Read', 'Edit'],
      model: 'opus',
    });
    expect(r.inline.executor!.prompt.startsWith('Faça só o que o projeto pede.')).toBe(true);
    expect(await fs.readFile(own, 'utf8')).toContain('Faça só o que o projeto pede.\n'); // o arquivo não foi tocado
    expect(await fs.readFile(own, 'utf8')).not.toContain('Regras-base');
  });

  it('o agent que só existe na conta também vai por --agents (com as regras-base), como no Codex', async () => {
    const d = await dirs('e');
    await fs.mkdir(d.userAgentsDir, { recursive: true });
    await fs.writeFile(path.join(d.userAgentsDir, 'pesquisador.md'), '---\nname: pesquisador\ndescription: pesquisador da conta\n---\n\nda conta\n');
    const r = await ensurePlaybookAgents({ playbook: null, agents: ['pesquisador'] }, d);
    expect(r.created).toEqual([]);
    expect(r.inline.pesquisador?.prompt).toBe(`da conta\n\n${SUBAGENT_BASE_RULES}`);
  });
});

describe('hooks do Claudio’s Club', () => {
  const hook = fileURLToPath(new URL('../scripts/hooks/delivery-check.mjs', import.meta.url));
  const run = (stage: string, input: unknown) => execFileSync(process.execPath, [hook, stage], { input: JSON.stringify(input) }).toString();

  it('o roteiro roda em primeiro plano, sempre com o agent pelo nome; a entrega do executor pede conferência', () => {
    const deny = (reason: RegExp) => ({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(reason) },
    });
    expect(JSON.parse(run('pre', { tool_input: { subagent_type: 'executor', run_in_background: true } }))).toEqual(deny(/run_in_background: false/));
    // Sem o parâmetro, o Claude Code põe em segundo plano: também volta.
    expect(JSON.parse(run('pre', { tool_input: { subagent_type: 'pesquisador' } }))).toEqual(deny(/run_in_background: false/));
    expect(run('pre', { tool_input: { subagent_type: 'executor', run_in_background: false } })).toBe('');
    expect(run('pre', { tool_input: { subagent_type: 'Explore', run_in_background: true } })).toBe('');
    // Sem subagent_type vira fork ou general-purpose, no modelo de quem chama.
    expect(JSON.parse(run('pre', { tool_input: { prompt: 'faça' } }))).toEqual(deny(/subagent_type/));
    expect(JSON.parse(run('post', { tool_input: { subagent_type: 'executor' } })).hookSpecificOutput.additionalContext).toMatch(/diff vazio = não foi feito/);
    // Ainda rodando em segundo plano: nada a conferir agora.
    expect(run('post', { tool_input: { subagent_type: 'executor' }, tool_response: { status: 'async_launched' } })).toBe('');
    expect(run('post', { tool_input: { subagent_type: 'revisor' } })).toBe('');
    expect(run('post', 'lixo')).toBe('');
    expect(run('pre', 'lixo')).toBe('');
  });

  it('vão para o claude por --settings, com o node chamado direto', () => {
    const s = staffSettings();
    expect(s.hooks.PreToolUse[0]).toMatchObject({ matcher: 'Agent|Task', hooks: [{ type: 'command', command: process.execPath, args: [hook, 'pre'] }] });
    const p = { name: 'Ana', role: 'Dev', autonomy: 'acceptEdits', model: null, effort: null, browser: false, mcps: null, servers: [] } as unknown as StaffProfile;
    const args = buildClaudeArgs(p, {
      sessionId: 's',
      resume: false,
      systemPromptFile: 'sys.md',
      mcpConfigPath: null,
      settingsFile: 'settings.json',
      agentsFile: 'agents.json',
      firstPrompt: null,
    });
    expect(args.join(' ')).toContain('--settings settings.json --agents agents.json');
  });
});
