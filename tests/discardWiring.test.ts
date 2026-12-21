import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Autonomy, Engine, StaffProfile } from '../shared/model';
import { resolveCaller, SessionTokens, type TokenOwner } from '../server/callers';
import { codexDenyPaths } from '../server/chat/codexArgs';
import { launchAutonomy } from '../server/chat/manager';
import { renderFicha, secretDenyRules, type FichaContext } from '../server/staff/ficha';
import { discardUrlOf, staffSettings } from '../server/staff/launch';
import { tempDirs } from './support/tmp';

// As ligações do descarte de funcionário com o resto do Club: a autonomia que o servidor guarda no token, o que a ficha ensina, o que a ficha e o Codex não alcançam e o hook do git.

const tmp = tempDirs();
const owner = (over: Partial<TokenOwner> = {}): TokenOwner => ({ staffId: 'ana', projectId: 'p1', sessionId: 's1', engine: 'claude', ...over });

describe('a autonomia no token (o servidor a registra; o pedido nunca a escolhe)', () => {
  it('issue guarda a autonomia; lookup e resolveCaller a devolvem; setAutonomy a troca e só vale para quem tem token', () => {
    const t = new SessionTokens();
    const tok = t.issue(owner({ autonomy: 'acceptEdits' }));
    expect(t.lookup(tok)).toMatchObject({ autonomy: 'acceptEdits' });
    const res = resolveCaller(false, tok, t);
    expect(res.ok && res.caller).toMatchObject({ staffId: 'ana', sessionId: 's1', autonomy: 'acceptEdits', sandbox: false });

    t.setAutonomy('s1', 'bypassPermissions');
    expect(t.lookup(tok)).toMatchObject({ autonomy: 'bypassPermissions' });
    t.setAutonomy('s-que-nao-existe', 'bypassPermissions'); // sem token: nada acontece
    expect(t.lookup(tok)).toMatchObject({ sessionId: 's1' });

    t.revoke('s1');
    expect(t.lookup(tok)).toBeNull();
  });

  it('o token que o servidor abriu sem autonomia (modo que não reconhece) segue sem autonomia: a mais restrita', () => {
    const t = new SessionTokens();
    const tok = t.issue(owner());
    expect(t.lookup(tok)!.autonomy).toBeUndefined();
  });

  it('launchAutonomy: o modo do processo (default = manual); modo desconhecido ou sem argumento = desconhecida; o Codex traz a dele', () => {
    const modes: Array<[string, Autonomy]> = [['plan', 'plan'], ['default', 'manual'], ['acceptEdits', 'acceptEdits'], ['auto', 'auto'], ['bypassPermissions', 'bypassPermissions']];
    for (const [mode, want] of modes) expect(launchAutonomy(['--permission-mode', mode]), mode).toBe(want);
    expect(launchAutonomy(['--permission-mode', 'dontAsk'])).toBeUndefined();
    expect(launchAutonomy(['--resume', 'x'])).toBeUndefined();
    expect(launchAutonomy(undefined)).toBeUndefined();
    expect(launchAutonomy(['--permission-mode', 'bypassPermissions'], 'manual')).toBe('manual'); // o Codex manda o modo dele
    expect(launchAutonomy(undefined, 'acceptEdits')).toBe('acceptEdits');
  });
});

const person = (engine: Engine, autonomy: Autonomy): StaffProfile =>
  ({
    id: 'gil-1',
    projectId: 'p',
    name: 'Gil',
    role: 'Dev back-end',
    portrait: null,
    reportsTo: [],
    mission: 'Servidor',
    autonomy,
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
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
  }) as unknown as StaffProfile;

const ctx = (over: Partial<FichaContext> = {}): FichaContext => ({
  company: 'Acme',
  projectName: 'painel',
  projectPath: '/www/painel',
  managerNames: ['Denzel'],
  fichaPath: '.myco/staff/gil-1.md',
  memoryPath: '.myco/staff/gil-1.memory.md',
  mycoUrl: 'http://127.0.0.1:4848',
  ...over,
});

describe('a ficha ensina a rota de descarte', () => {
  it('quem age (todas as autonomias, menos "só planeja") e tem o endereço do Club recebe a seção, com a rota, as quatro saídas e o aviso do consentimento escrito', () => {
    for (const engine of ['claude', 'codex'] as const) {
      for (const autonomy of ['manual', 'acceptEdits', 'auto', 'bypassPermissions'] as const) {
        const md = renderFicha(person(engine, autonomy), ctx(engine === 'codex' ? { mycoUrl: 'http://127.0.0.2:4848' } : {}));
        const key = `${engine}/${autonomy}`;
        expect(md, key).toContain('## Descartar mudança não commitada');
        expect(md, key).toMatch(/POST http:\/\/127\.0\.0\.[12]:4848\/api\/projects\/p\/discard /);
        for (const saida of ['`discarded`', '`approval`', '`wait`', '`blocked`']) expect(md, key).toContain(saida);
        expect(md, key).toContain('Autorização escrita no chat');
        expect(md, key).toContain('x-myco-token: $MYCO_TOKEN');
      }
    }
  });

  it('"só planeja" e sem endereço do Club: sem a seção (a ficha não ensina uma rota que ele não alcança nem pode usar)', () => {
    expect(renderFicha(person('claude', 'plan'), ctx())).not.toContain('Descartar mudança não commitada');
    expect(renderFicha(person('claude', 'acceptEdits'), ctx({ mycoUrl: undefined }))).not.toContain('Descartar mudança não commitada');
  });

  it('a seção não diz que a automação total vem da ficha nem dá a chave para ligá-la', () => {
    const md = renderFicha(person('claude', 'bypassPermissions'), ctx());
    const section = md.slice(md.indexOf('## Descartar mudança não commitada'));
    const body = section.slice(0, section.indexOf('\n## ', 4) === -1 ? undefined : section.indexOf('\n## ', 4));
    expect(body).not.toMatch(/discard-policy|fullAuto|policy\.json/);
  });
});

describe('o que a ficha e o Codex não alcançam: ~/.myco/discard', () => {
  it('as regras do Claude negam ler, editar e gravar a pasta do registro e da configuração', () => {
    const rules = secretDenyRules(person('claude', 'bypassPermissions'));
    for (const tool of ['Read', 'Edit', 'Write']) expect(rules.some((r) => r.startsWith(`${tool}(`) && r.endsWith('/discard/**)') && r.includes('myco')), tool).toBe(true);
  });

  it('o Codex nega a pasta quando ela existe (o servidor a cria no boot); sem ela, fica de fora', async () => {
    const dir = await tmp('myco-discard-deny-');
    const home = path.join(dir, 'home');
    const mycoHome = path.join(dir, 'myco');
    const proj = path.join(dir, 'proj');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(proj, { recursive: true });
    const c = { cwd: proj, projectPath: proj, home, mycoHome };
    expect(codexDenyPaths(c)).not.toContain(path.join(mycoHome, 'discard'));
    await fs.mkdir(path.join(mycoHome, 'discard'), { recursive: true });
    expect(codexDenyPaths(c)).toContain(path.join(mycoHome, 'discard'));
  });
});

describe('o hook do git aponta para a rota do descarte', () => {
  it('discardUrlOf: o POST do projeto; sem endereço do Club, nada', () => {
    expect(discardUrlOf('http://127.0.0.1:4848', 'p1')).toBe('http://127.0.0.1:4848/api/projects/p1/discard');
    expect(discardUrlOf('http://127.0.0.2:4848', 'p1')).toBe('http://127.0.0.2:4848/api/projects/p1/discard');
    expect(discardUrlOf(undefined, 'p1')).toBeUndefined();
  });

  it('staffSettings passa a URL como 3º argumento do git-guard (e só quando há URL)', () => {
    const guard = (o: Parameters<typeof staffSettings>[2]) => {
      const pre = staffSettings(undefined, undefined, o).hooks.PreToolUse as Array<{ hooks: Array<{ args: string[] }> }>;
      return pre.flatMap((h) => h.hooks).find((h) => h.args[0]?.endsWith('git-guard.mjs'));
    };
    expect(guard({ projectPath: '/www/p', discardUrl: 'http://127.0.0.1:4848/api/projects/p1/discard' })!.args.slice(1)).toEqual(['/www/p', 'http://127.0.0.1:4848/api/projects/p1/discard']);
    expect(guard({ projectPath: '/www/p' })!.args.slice(1)).toEqual(['/www/p']);
  });
});
