import { describe, expect, it } from 'vitest';
import type { Engine, StaffProfile } from '../shared/model';
import { BUILTIN_ROLES } from '../shared/roles';
import { renderFicha, type FichaContext } from '../server/staff/ficha';

// Hábitos na ficha padrão (t-744158): plano com alternativas, bug reproduzido antes do fix, relato com medido/inferido/chute,
// e o card escrito com critério checável (na ficha do orquestrador, quem cria card). Texto só: estes testes guardam as palavras.

const ENGINES: Engine[] = ['claude', 'codex'];

const person = (engine: Engine, over: Partial<StaffProfile> = {}): StaffProfile =>
  ({
    id: 'gil-1',
    projectId: 'p',
    name: 'Gil',
    role: 'Back-end',
    portrait: null,
    reportsTo: [],
    mission: 'Servidor',
    autonomy: 'acceptEdits',
    agents: [],
    skills: [],
    mcps: null,
    knowledge: [],
    rules: [],
    canHire: false,
    playbook: null,
    worktree: false,
    servers: [],
    browser: false,
    sessions: [],
    engine,
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
    ...over,
  }) as StaffProfile;

const ctx = (over: Partial<FichaContext> = {}): FichaContext => ({
  company: 'Acme',
  projectName: 'painel',
  projectPath: 'C:\\www\\painel',
  managerNames: ['Denzel'],
  fichaPath: '.myco\\staff\\gil-1.md',
  memoryPath: '.myco\\staff\\gil-1.memory.md',
  mycoUrl: 'http://127.0.0.1:4848',
  ...over,
});

const count = (text: string, part: string) => text.split(part).length - 1;
/** A seção Como trabalhar, do título até a próxima seção. */
const section = (md: string) => /^## Como trabalhar\n[\s\S]*?(?=\n\n## |\n$)/m.exec(md)?.[0] ?? '';

const PLANO = 'Plano de tarefa que pede plano primeiro e é de complexidade alta';
const ALTERNATIVAS = 'compare 2 a 3 alternativas com custo e risco, escolha uma e diga o motivo; as descartadas ficam numa linha';
const SEM_AGENTS = 'Faça essa comparação você mesmo, sem dividi-la em partes paralelas.';
const BUG = 'Correção de bug: reproduza a falha antes de mexer';
const COMMIT_TESTE = 'faça um commit com o teste que falha antes do commit do fix';
const SAIDAS = 'na entrega, mostre a saída falhando e depois a passando';
const SEM_COMMIT = 'Sem commit liberado, mostre as duas saídas na entrega.';
const RELATO = 'No relato, marque o que você afirma: "medido" (rodou e viu a saída), "inferido" (deduzido do código ou de uma saída parcial) ou "chute" (palpite, sem prova). Não apresente chute como medido.';
const CONFERE = 'Critério de pronto que se confere: cada item escreva como algo que se verifica (um comando com a saída esperada, o que se vê na tela ou um print), não como intenção ("funcionar bem", "ficar claro"). Quem recebe a tarefa confere pelo que o critério diz.';
const EQUIPE = [{ id: 'ana-1', name: 'Ana', role: 'Back-end', mission: 'Servidor. Faz a API.', temporary: false }];

describe('1. plano, bug e relato: na ficha de qualquer cargo, nos dois motores', () => {
  it.each(ENGINES)('%s: cada frase entra uma vez, a seção vem depois de Definição de pronto e antes da Entrega', (engine) => {
    const md = renderFicha(person(engine), ctx());
    expect(count(md, '## Como trabalhar')).toBe(1);
    for (const frase of [PLANO, ALTERNATIVAS, SEM_AGENTS, BUG, COMMIT_TESTE, SAIDAS, SEM_COMMIT]) expect(count(md, frase), frase).toBe(1);
    expect(count(md, RELATO)).toBe(1);
    expect(md.indexOf('## Postura')).toBeLessThan(md.indexOf('No relato, marque o que você afirma'));
    expect(md.indexOf('## Definição de pronto')).toBeLessThan(md.indexOf('## Como trabalhar'));
    expect(md.indexOf('## Como trabalhar')).toBeLessThan(md.indexOf('## Entrega'));
  });

  it.each(ENGINES)('%s: a seção cabe em poucas linhas (a ficha é relida a cada turno)', (engine) => {
    const s = section(renderFicha(person(engine), ctx()));
    expect(s.split('\n').length).toBeLessThanOrEqual(4);
    expect(s.length).toBeLessThan(1200);
  });

  it.each(ENGINES)('%s: sem gestor a seção continua (quem fala direto com o usuário também trabalha assim)', (engine) => {
    const md = renderFicha(person(engine), ctx({ managerNames: [] }));
    expect(count(md, '## Como trabalhar')).toBe(1);
    expect(count(md, BUG)).toBe(1);
  });

  it('a variante do Codex não cita ferramenta do Claude nem a palavra "revisor"', () => {
    const md = renderFicha(person('codex'), ctx());
    expect(md).not.toContain('AskUserQuestion');
    expect(section(md).toLowerCase()).not.toContain('revisor');
  });

  it.each(BUILTIN_ROLES.map((r) => [r.id, r] as const))('cargo %s: a seção entra uma vez nos dois motores', (_id, r) => {
    for (const engine of ENGINES) {
      const p = person(engine, { role: r.role, autonomy: r.autonomy, canHire: r.canHire ?? false, playbook: r.playbook ?? null, worktree: r.worktree ?? false, servers: [] });
      const md = renderFicha(p, ctx());
      expect(count(md, '## Como trabalhar'), `${r.id} ${engine}`).toBe(1);
      expect(count(md, BUG), `${r.id} ${engine}`).toBe(1);
    }
  });
});

describe('2. quem cria card: critério checável na seção Sua equipe (ficha de todo gestor), nos dois motores', () => {
  it.each(ENGINES)('%s: um gestor com equipe recebe a frase uma vez, dentro de Sua equipe', (engine) => {
    const md = renderFicha(person(engine), ctx({ team: EQUIPE }));
    expect(count(md, CONFERE)).toBe(1);
    expect(md.indexOf('## Sua equipe')).toBeLessThan(md.indexOf(CONFERE));
    expect(md.indexOf(CONFERE)).toBeLessThan(md.indexOf('Para passar uma tarefa'));
  });

  it.each(ENGINES)('%s: sem equipe a seção não aparece, e a frase também não', (engine) => {
    const md = renderFicha(person(engine), ctx({ team: [] }));
    expect(md).not.toContain('## Sua equipe');
    expect(md).not.toContain(CONFERE);
  });

  it('o cargo orquestrador não repete a frase: ela sai uma vez, da seção da equipe', () => {
    const orquestrador = BUILTIN_ROLES.find((r) => r.id === 'orquestrador')!;
    expect(count(orquestrador.rules.join('\n'), 'Critério de pronto que se confere')).toBe(0);
    const md = renderFicha(person('claude', { rules: orquestrador.rules }), ctx({ team: EQUIPE }));
    expect(count(md, CONFERE)).toBe(1);
  });
});
