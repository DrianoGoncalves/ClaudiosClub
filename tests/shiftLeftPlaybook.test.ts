import { describe, expect, it } from 'vitest';
import { PLAYBOOK_AGENTS } from '../shared/agentPresets';
import { renderFicha, PLAYBOOK_STEPS, type FichaContext } from '../server/staff/ficha';
import { PLAYBOOK_OPTIONS } from '../client/src/staff/templates';
import type { StaffProfile } from '../shared/model';

// Roteiro Shift-Left Testing: o teste que diz "pronto" vem antes do código; quem implementa é o executor (ou o rápido).

const ctx: FichaContext = {
  company: 'Acme',
  projectName: 'site',
  projectPath: '/proj',
  managerNames: [],
  fichaPath: '.myco/staff/ana.md',
  memoryPath: '.myco/staff/ana.memory.md',
  mycoUrl: 'http://localhost:3777',
};

const person = (engine: 'claude' | 'codex' = 'claude'): StaffProfile => ({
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
  playbook: 'shift-left-testing',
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

describe('roteiro Shift-Left Testing', () => {
  it('escolhível na ficha com nome em inglês e ajuda, com executor e executor-rapido; não é padrão de cargo', () => {
    const option = PLAYBOOK_OPTIONS.find((o) => o.value === 'shift-left-testing');
    expect(option).toMatchObject({ label: 'Shift-Left Testing', agents: ['executor', 'executor-rapido'] });
    expect(option?.help.length).toBeGreaterThan(20);
    expect(PLAYBOOK_AGENTS['shift-left-testing']).toEqual(['executor', 'executor-rapido']);
    expect(PLAYBOOK_STEPS['shift-left-testing'].title).toBe('Shift-Left Testing');
  });

  it('Claude: os passos de teste antes, bug com teste que falha, vitest só do assunto e dispensa em trivial; delega ao executor-rapido e ao executor', () => {
    const s = roteiro(renderFicha(person('claude'), ctx));
    PLAYBOOK_STEPS['shift-left-testing'].steps.forEach((st, i) => {
      const text = typeof st === 'string' ? st : st.claude;
      expect(s).toContain(`${i + 1}. ${text}`);
    });
    expect(s).toMatch(/Antes de implementar, transforme o critério de pronto em teste/);
    expect(s).toMatch(/reproduz o erro e falha/);
    expect(s).toContain('npx vitest run <arquivos> --maxWorkers=2');
    expect(s).toMatch(/Não rode a suíte inteira/);
    expect(s).toMatch(/Mudança trivial ou só de texto ou tela, sem lógica, dispensa o teste prévio/);
    expect(s).toContain('`executor-rapido` (Haiku)');
    expect(s).toContain('`executor` (Sonnet)');
    expect(s).toContain('subagent_type');
  });

  it('Codex com agents: mesmos passos na versão do Codex, delegação por spawn_agent e sem nomes de modelo', () => {
    const s = roteiro(renderFicha(person('codex'), { ...ctx, codexAgents: { available: ['executor', 'executor-rapido'], missing: [] } }));
    PLAYBOOK_STEPS['shift-left-testing'].steps.forEach((st, i) => {
      const text = typeof st === 'string' ? st : st.codex;
      expect(s).toContain(`${i + 1}. ${text}`);
    });
    expect(s).toContain('spawn_agent');
    expect(s).toContain('`executor-rapido` (esforço baixo)');
    expect(s).toContain('`executor` (esforço médio)');
    expect(s).not.toMatch(/Haiku|Sonnet|subagent_type|model:/);
  });
});
