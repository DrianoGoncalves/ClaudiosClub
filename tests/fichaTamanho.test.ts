import { describe, expect, it } from 'vitest';
import type { Engine, StaffProfile } from '../shared/model';
import { renderFicha, systemPrompt, type FichaContext } from '../server/staff/ficha';

// Ficha enxuta (t-b14ff1): o prompt do funcionário leva só o essencial; o detalhe de cada procedimento fica no manual (docs/uso).
// A tabela sai do próprio código que monta o prompt (systemPrompt sobre renderFicha), em bytes UTF-8, com um contexto representativo por papel.

const ENGINES: Engine[] = ['claude', 'codex'];
const AGENTS = ['executor', 'executor-rapido', 'pesquisador', 'revisor'];
const IMPLEMENTER_PLAYBOOK = 'plan-big-execute-small' as const;

const person = (engine: Engine, over: Partial<StaffProfile> = {}): StaffProfile =>
  ({
    id: 'ada-1',
    projectId: 'p',
    name: 'Ada',
    role: 'Desenvolvedor(a) back-end',
    portrait: null,
    reportsTo: ['denzel-1'],
    mission: 'Implementar o lado do servidor: APIs, regras de negócio e integrações.',
    autonomy: 'acceptEdits',
    agents: AGENTS,
    skills: [],
    mcps: null,
    knowledge: [],
    rules: ['Leia o código ao redor antes de mudar e siga o estilo dele'],
    doneWhen: 'A mudança funciona, os testes passam e você explicou o que mudou.',
    canHire: false,
    playbook: IMPLEMENTER_PLAYBOOK,
    worktree: false,
    servers: [],
    browser: false,
    sessions: [],
    engine,
    createdAt: '2026-10-26T00:00:00.000Z',
    updatedAt: '2026-10-26T00:00:00.000Z',
    ...over,
  }) as StaffProfile;

const ctx = (over: Partial<FichaContext> = {}): FichaContext => ({
  company: 'Claudio’s Club',
  projectName: 'MyCo',
  projectPath: 'C:\\www\\MyCo',
  managerNames: ['Denzel'],
  fichaPath: '.myco\\staff\\ada-1.md',
  memoryPath: '.myco\\staff\\ada-1.memory.md',
  mycoUrl: 'http://127.0.0.1:4848',
  tarefa: { mcp: true },
  git: { mcp: true, motivos: [], level: 'commit' },
  ...over,
});

const ROLES: Array<{ papel: string; p: (e: Engine) => StaffProfile; c: () => FichaContext }> = [
  {
    papel: 'orquestrador',
    p: (e) =>
      person(e, {
        id: 'denzel-1',
        name: 'Denzel',
        role: 'Orquestrador(a)',
        mission: 'Ser quem o usuário procura para qualquer pedido: entender o que ele quer, dividir o trabalho e entregar conferido.',
        canHire: true,
        reportsTo: [],
      }),
    c: () => ctx({ managerNames: [], team: [{ id: 'ada-1', name: 'Ada', role: 'Desenvolvedor(a) back-end', mission: 'Implementar o lado do servidor.' }] }),
  },
  { papel: 'back-end', p: (e) => person(e), c: () => ctx() },
  {
    papel: 'front-end',
    p: (e) => person(e, { id: 'bia-1', name: 'Bia', role: 'Desenvolvedor(a) front-end', browser: e === 'claude', mission: 'Implementar as telas do produto.' }),
    c: () => ctx({ cleanBrowser: { mcp: true, motivos: [] } }),
  },
  {
    papel: 'revisor',
    p: (e) => person(e, { id: 'rev-1', name: 'Rafa', role: 'Revisor(a)', autonomy: 'manual', agents: [], playbook: null, reportsTo: [] }),
    c: () => ctx({ tarefa: undefined, memoria: { mcp: true, review: true } }),
  },
];

const tamanho = (p: StaffProfile, c: FichaContext) => Buffer.byteLength(systemPrompt(p, c, renderFicha(p, c)), 'utf8');

describe('tamanho do prompt por papel (medido pelo código que o monta)', () => {
  it('imprime a tabela: bytes do prompt de sistema por papel e motor', () => {
    const linhas = ROLES.flatMap(({ papel, p, c }) => ENGINES.map((e) => `${papel} ${e}: ${tamanho(p(e), c())} bytes`));
    console.log(['[tamanho do prompt]', ...linhas].join('\n'));
    expect(linhas.length).toBe(ROLES.length * ENGINES.length);
  });
});

describe('seções condicionais: o que o papel não usa não entra no prompt', () => {
  it('papel sem equipe não recebe "Sua equipe" nem o repasse (nos dois motores)', () => {
    for (const e of ENGINES) {
      const md = renderFicha(person(e), ctx());
      expect(md).not.toContain('## Sua equipe');
      expect(md).not.toContain('Para passar uma tarefa:');
    }
  });

  it('orquestrador com equipe recebe "Sua equipe" (nos dois motores)', () => {
    for (const e of ENGINES) {
      const md = renderFicha(person(e, { canHire: true }), ctx({ team: [{ id: 'ana-1', name: 'Ana', role: 'Back-end', mission: 'Servidor.' }] }));
      expect(md).toContain('## Sua equipe');
    }
  });

  it('papel sem servidor não recebe "## Servidores" (nos dois motores)', () => {
    for (const e of ENGINES) {
      expect(renderFicha(person(e), ctx())).not.toContain('## Servidores');
    }
  });

  it('papel sem servidor ganha uma frase condicional em Autonomia: não tente ssh, peça a conexão', () => {
    for (const e of ENGINES) {
      const md = renderFicha(person(e), ctx());
      expect(md).toContain('ssh, scp, sftp e rsync');
      expect(md.indexOf('## Autonomia')).toBeLessThan(md.indexOf('ssh, scp, sftp e rsync'));
    }
  });

  it('papel com servidor recebe "## Servidores" (nos dois motores)', () => {
    for (const e of ENGINES) {
      const md = renderFicha(person(e, { servers: ['vps-1'] }), ctx({ servers: [{ name: 'vps-1', host: 'h', protocol: 'sftp', remoteRoot: '/srv/app', source: 'ssh' } as never], ssh: { mcp: true, names: ['vps-1'], writable: [], root: false } }));
      expect(md).toContain('## Servidores');
    }
  });
});
