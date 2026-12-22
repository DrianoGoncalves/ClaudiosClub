import { describe, expect, it } from 'vitest';
import { PLAYBOOK_AGENTS } from '../shared/agentPresets';
import { renderFicha, PLAYBOOK_STEPS, type FichaContext } from '../server/staff/ficha';
import { PLAYBOOK_OPTIONS } from '../client/src/staff/templates';
import type { Playbook, StaffProfile } from '../shared/model';

// Roteiro Ponytail: sem agents, os passos valem igual no Claude e no Codex (com ou sem agents disponíveis).

const ctx: FichaContext = {
  company: 'Acme',
  projectName: 'site',
  projectPath: '/proj',
  managerNames: [],
  fichaPath: '.myco/staff/ana.md',
  memoryPath: '.myco/staff/ana.memory.md',
  mycoUrl: 'http://localhost:3777',
};

const person = (playbook: Playbook, engine: 'claude' | 'codex' = 'claude'): StaffProfile => ({
  id: 'ana',
  projectId: 'p',
  name: 'Ana',
  role: 'Dev',
  portrait: null,
  reportsTo: [],
  mission: 'Cuidar do site.',
  firstTask: '',
  autonomy: 'manual',
  agents: [],
  skills: [],
  mcps: null,
  knowledge: [],
  rules: [],
  doneWhen: 'Testes passando.',
  model: '',
  effort: null,
  canHire: false,
  playbook,
  worktree: false,
  servers: [],
  browser: false,
  engine,
  sessions: [],
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
});

/** O trecho do roteiro: do título até o próximo título de seção (##). */
const roteiro = (text: string) => text.slice(text.indexOf('## Roteiro:')).split(/\n## /)[0]!;

describe('roteiro Ponytail', () => {
  it('não exige agents: a lista do roteiro é vazia e a escolha aparece na ficha com nome e explicação', () => {
    expect(PLAYBOOK_AGENTS.ponytail).toEqual([]);
    expect(PLAYBOOK_STEPS.ponytail.title).toBe('Ponytail');
    const option = PLAYBOOK_OPTIONS.find((o) => o.value === 'ponytail');
    expect(option).toMatchObject({ label: 'Ponytail', agents: [] });
    expect(option?.help.length).toBeGreaterThan(20);
  });

  it('Claude: a seção traz os nove passos, o aviso de limite do ponytail: e nenhuma instrução de delegar', () => {
    const text = renderFicha(person('ponytail'), ctx);
    const s = roteiro(text);
    PLAYBOOK_STEPS.ponytail.steps.forEach((st, i) => expect(s).toContain(`${i + 1}. ${st}`));
    expect(s).toContain('`ponytail: <o limite>, <quando melhorar>`');
    expect(s).not.toMatch(/Ao delegar|subagent_type|run_in_background|trabalha sozinho|trabalhe sozinho|delegar|agents?\b/i);
  });

  it('Codex com agents disponíveis: mesmos passos, sem spawn_agent nem o texto de delegação', () => {
    const text = renderFicha({ ...person('ponytail', 'codex') }, { ...ctx, codexAgents: { available: ['executor', 'revisor'], missing: [] } });
    const s = roteiro(text);
    PLAYBOOK_STEPS.ponytail.steps.forEach((st, i) => expect(s).toContain(`${i + 1}. ${st}`));
    expect(s).not.toMatch(/spawn_agent|wait_agent|fork_turns|sem ajudantes|trabalha sozinho|trabalhe sozinho|delegar|agents?\b/i);
  });

  it('Codex sem agents: mesmos passos, sem o texto genérico de "trabalhe sozinho"', () => {
    const text = renderFicha(person('ponytail', 'codex'), { ...ctx, codexAgents: { available: [], missing: [] } });
    const s = roteiro(text);
    PLAYBOOK_STEPS.ponytail.steps.forEach((st, i) => expect(s).toContain(`${i + 1}. ${st}`));
    expect(s).not.toMatch(/sem ajudantes|faça você mesmo|releia o diff|spawn_agent|trabalha sozinho|trabalhe sozinho/);
  });

  it('a equipe entra na seção, e o Claude com um roteiro que tem agents continua com a delegação', () => {
    const withTeam = roteiro(renderFicha(person('ponytail'), { ...ctx, team: [{ id: 'bia', name: 'Bia', role: 'DBA', mission: 'Banco' }] }));
    expect(withTeam).toContain('Antes de começar: se a tarefa é da área de alguém da sua equipe');
    const reviewGate = roteiro(renderFicha({ ...person('review-gate') }, ctx));
    expect(reviewGate).toContain('Ao delegar: chame os agents do roteiro sempre com subagent_type');
  });
});
