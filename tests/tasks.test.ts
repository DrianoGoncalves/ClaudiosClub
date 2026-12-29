import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AUTO_REVIEW_ROUNDS, type StaffProfile, type TurnCapHit } from '../shared/model';
import { ChatClosingError, ChatManager, PLAN_REJECTED_MESSAGE } from '../server/chat/manager';
import { parseVerdict, readTasks, stuckDependencies, TaskConflictError, TaskForbiddenError, TaskService } from '../server/tasks';
import { blockedInboxItem } from '../server/inboxItems';
import type { Reservation } from '../server/resourceGate';
import { cleanRunDir } from '../server/runCleanup';
import { UsageStopError } from '../server/usageStop';
import { readRuns } from '../server/taskRuns';
import { REQUESTER_ASK_INTERVAL_MS, REQUESTER_ASK_MAX_BYTES, RequesterAskLimiter } from '../server/chat/requesterAsk';
import { isUnverifiedOrigin, staffOrigin } from '../server/chat/origin';
import { removeTemp } from './support/tmp';
import { BLOCK } from './support/reviewText';

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-tasks-'));
});
afterAll(() => removeTemp(root));

function service(dirName: string, autonomy: StaffProfile['autonomy'] = 'acceptEdits') {
  const dir = path.join(root, dirName);
  const sent: Array<{ staffId: string; text: string }> = [];
  const ana = { id: 'ana-1', name: 'Ana', autonomy, worktree: true } as StaffProfile;
  const svc = new TaskService({
    projectPath: async (id) => (id === 'p' ? dir : null),
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
    send: async (_p, staffId, text) => {
      sent.push({ staffId, text });
      return 'sess-1';
    },
    branchFor: async (_d, p) => (p.worktree ? `myco/${p.id}` : 'main'),
  });
  return { svc, sent, dir };
}

/** A ficha não tem mais "só planeja": o card chega a "planejando" por um plano recusado (ou card antigo), simulado pelo estado gravado. */
async function putInPlanning(dir: string, id: string) {
  const file = path.join(dir, '.myco', 'tasks.json');
  const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
  const t = all.find((x) => x.id === id)!;
  t.status = 'planning';
  t.history.at(-1).status = 'planning';
  await fs.writeFile(file, JSON.stringify(all, null, 2));
}

describe('limpeza de ~/.myco/run', () => {
  it('apaga só pastas de sessão antigas; arquivos e pastas com outro nome ficam', async () => {
    const run = path.join(root, 'run');
    const oldId = '11111111-2222-3333-4444-555555555555';
    const newId = '66666666-7777-8888-9999-000000000000';
    for (const d of [oldId, newId, 'outra-coisa']) {
      await fs.mkdir(path.join(run, d), { recursive: true });
      await fs.writeFile(path.join(run, d, 'mcp.json'), '{}');
    }
    await fs.writeFile(path.join(run, 'chats.json'), '{}');
    const old = new Date(Date.now() - 5 * 24 * 60 * 60_000);
    await fs.utimes(path.join(run, oldId), old, old);
    await fs.utimes(path.join(run, 'outra-coisa'), old, old);
    expect(await cleanRunDir(run)).toBe(1);
    expect((await fs.readdir(run)).sort()).toEqual([newId, 'chats.json', 'outra-coisa'].sort());
  });
});

describe('limites da dúvida ao gestor', () => {
  it('conta bytes UTF-8, rejeita anexos, e limita por conversa a uma pergunta por minuto', () => {
    const limiter = new RequesterAskLimiter();
    expect(limiter.check('p:s1', 'pergunta', false, 1_000)).toBeNull();
    expect(limiter.reserve('p:s1', 1_000)).not.toBeNull();
    expect(limiter.check('p:s1', 'outra', false, 1_001)).toBe('rate-limited');
    expect(limiter.reserve('p:s1', 1_001)).toBeNull();
    expect(limiter.reserve('p:s2', 1_001)).not.toBeNull();
    expect(limiter.check('p:s3', 'é'.repeat(2_048), false, 2_000)).toBeNull();
    expect(limiter.check('p:s4', 'é'.repeat(2_049), false, 2_000)).toBe('too-large');
    expect(limiter.check('p:s5', 'pergunta', true, 2_000)).toBe('attachments');
    expect(limiter.check('p:s1', 'liberada após um minuto', false, 61_000)).toBeNull();
  });
});

describe('tarefas por projeto', () => {
  it('cria, começa numa conversa nova e anda sozinha: fazendo → revisão → fazendo', async () => {
    const { svc, sent, dir } = service('a');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Botão de exportar', description: 'CSV na tela de relatórios', staffId: 'ana-1' }))!;
    expect(t).toMatchObject({ status: 'todo', staffId: 'ana-1', sessionId: null });

    const started = (await svc.start('p', t.id))!;
    expect(started).toMatchObject({ status: 'doing', sessionId: 'sess-1', branch: 'myco/ana-1' });
    expect(sent[0]!.text).toContain('[Tarefa "Botão de exportar"]');
    expect(sent[0]!.text).toContain('CSV na tela de relatórios');
    await expect(svc.start('p', t.id)).rejects.toThrow(/já começou/);

    await svc.onTurnDone('sess-1');
    expect((await svc.list('p'))![0]!.status).toBe('review');
    await svc.onSent('sess-1');
    expect((await svc.list('p'))![0]!.status).toBe('doing');
    await svc.onTurnDone('outra-sessao'); // de outra conversa: nada muda
    expect((await svc.list('p'))![0]!.status).toBe('doing');

    // Fica no disco do projeto, com o histórico das colunas.
    const saved = JSON.parse(await fs.readFile(path.join(dir, '.myco', 'tasks.json'), 'utf8'));
    expect(saved[0].history.map((h: { status: string }) => h.status)).toEqual(['todo', 'doing', 'review', 'doing']);
  });

  it('arquiva do quadro só o Pronto parado há mais de 7 dias; mexer na tarefa tira do arquivo', async () => {
    const { svc, dir } = service('arq');
    const ids: string[] = [];
    for (const title of ['d-velha', 'l-velha', 'd-nova', 'rev-velha', 'doing-velha']) ids.push((await svc.create('p', { acceptance: '1. ok', title }))!.id);
    const day = 86_400_000;
    const ago = (d: number) => new Date(Date.now() - d * day).toISOString();
    const spec: Array<[string, number]> = [['done', 8], ['live', 8], ['done', 6.9], ['review', 30], ['doing', 30]];
    const file = path.join(dir, '.myco', 'tasks.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    raw.forEach((t, i) => Object.assign(t, { status: spec[i]![0], updatedAt: ago(spec[i]![1]) }));
    await fs.writeFile(file, JSON.stringify(raw));

    const by = async () => Object.fromEntries(((await svc.list('p'))!).map((t) => [t.title, t]));
    let l = await by();
    expect(l['d-velha']).toMatchObject({ archived: true });
    expect(l['d-velha']!.archivedAt).toBeTruthy();
    expect(l['l-velha']!.archived).toBe(true);
    expect(l['d-nova']!.archived).toBeUndefined();
    expect(l['rev-velha']!.archived).toBeUndefined();
    expect(l['doing-velha']!.archived).toBeUndefined();

    // Reabrir (voltar para outra coluna) atualiza updatedAt e tira do arquivo; nada foi gravado como arquivado.
    await svc.update('p', ids[0]!, { status: 'doing' });
    l = await by();
    expect(l['d-velha']).toMatchObject({ status: 'doing' });
    expect(l['d-velha']!.archived).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).not.toContain('archived');
  });

  it('card em "planejando": o plano aprovado leva para fazendo; a ficha comum começa em fazendo', async () => {
    const { svc, dir } = service('b');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Refatorar o login', staffId: 'ana-1' }))!;
    expect((await svc.start('p', t.id))!.status).toBe('doing');
    await putInPlanning(dir, t.id);
    await svc.onTurnDone('sess-1'); // terminou o turno com o plano pendente: continua planejando
    expect((await svc.list('p'))![0]!.status).toBe('planning');
    await svc.onPlanApproved('sess-1', '1. Extrair o serviço\n2. Testes');
    expect((await svc.list('p'))![0]).toMatchObject({ status: 'doing', plan: '1. Extrair o serviço\n2. Testes' });
  });

  it('pede revisão a outro funcionário e deploy ao de infra; a resposta de cada um fica no histórico', async () => {
    const dir = path.join(root, 'd');
    const sent: Array<{ staffId: string; text: string }> = [];
    const people: Record<string, StaffProfile> = {
      'ana-1': { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false, servers: [] } as unknown as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', autonomy: 'manual', worktree: false, servers: [] } as unknown as StaffProfile,
      'ops-1': { id: 'ops-1', name: 'Ícaro', autonomy: 'manual', worktree: false, servers: ['VPS'] } as unknown as StaffProfile,
    };
    let n = 0;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => {
        sent.push({ staffId, text });
        return `s-${++n}`;
      },
      branchFor: async () => null,
    });
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Exportar CSV', description: 'Na tela de relatórios', staffId: 'ana-1' }))!;
    await svc.start('p', t.id); // s-1
    await expect(svc.requestReview('p', t.id, 'ana-1')).rejects.toThrow(/outro funcionário/);
    const reviewed = (await svc.requestReview('p', t.id, 'rev-1'))!; // s-2
    expect(reviewed).toMatchObject({ status: 'review', review: { staffId: 'rev-1', sessionId: 's-2' } });
    expect(sent[1]!.text).toMatch(/\[Revisão da tarefa "Exportar CSV"\][\s\S]*APROVADO/);
    await svc.onTurnDone('s-2'); // o revisor respondeu: não muda de coluna, anota
    const afterReview = (await svc.list('p'))![0]!;
    expect(afterReview.status).toBe('review');
    expect(afterReview.review?.doneAt).toBeTruthy();
    expect(afterReview.history.at(-1)?.note).toBe('revisão respondida');

    await expect(svc.requestDeploy('p', t.id, 'rev-1')).rejects.toThrow(/não tem acesso a servidores/);
    await svc.update('p', t.id, { status: 'done' });
    const deploying = (await svc.requestDeploy('p', t.id, 'ops-1'))!; // s-3
    expect(deploying).toMatchObject({ status: 'done', deploy: { staffId: 'ops-1', sessionId: 's-3' } });
    expect(sent[2]!.text).toMatch(/\[Deploy da tarefa "Exportar CSV"\][\s\S]*backup[\s\S]*runbook/);
    await svc.onTurnDone('s-3');
    expect((await svc.list('p'))![0]).toMatchObject({ status: 'done', deploy: { staffId: 'ops-1' } });
    expect(await svc.summary()).toEqual({}); // pronto não conta como aberto
  });

  it('valida, edita, move à mão e apaga; o índice sessão → tarefa sobrevive a um reinício', async () => {
    const { svc } = service('c');
    await expect(svc.create('p', { acceptance: '1. ok', title: ' ' })).rejects.toThrow(/título/);
    await expect(svc.create('p', { acceptance: '1. ok', title: 'x', staffId: 'ninguem' })).rejects.toThrow(/não encontrado/);
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Sem dono' }))!;
    await expect(svc.start('p', t.id)).rejects.toThrow(/escolha quem/);
    await expect(svc.update('p', t.id, { pr: 'nao-e-link' })).rejects.toThrow(/link/);
    expect(await svc.update('p', t.id, { status: 'done', pr: 'https://github.com/x/y/pull/1' })).toMatchObject({ status: 'done', pr: 'https://github.com/x/y/pull/1' });
    expect(await svc.summary()).toEqual({});

    const u = (await svc.create('p', { acceptance: '1. ok', title: 'Outra', staffId: 'ana-1' }))!;
    await svc.start('p', u.id);
    const { svc: fresh } = service('c'); // "reiniciou": índice vazio, achado pelo disco
    await fresh.onTurnDone('sess-1');
    expect((await fresh.list('p'))!.find((x) => x.id === u.id)!.status).toBe('review');
    expect(await fresh.summary()).toMatchObject({ p: { open: 1, review: 1 } });

    expect(await svc.remove('p', t.id)).toBe(true);
    expect(await svc.remove('p', t.id)).toBe(false);
    expect(await svc.list('outro')).toBeNull();
  });
});

describe('tarefa pedida por um gestor', () => {
  it('a regra da dúvida vai para quem pediu, em qualquer motor', async () => {
    const dir = path.join(root, 'gestor-duvida');
    const sent: Array<{ staffId: string; text: string }> = [];
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'lu-1': { id: 'lu-1', name: 'Luana', role: 'Design system', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'cx-1': { id: 'cx-1', name: 'Mick', role: 'Back-end', autonomy: 'acceptEdits', worktree: false, engine: 'codex' } as StaffProfile,
      'ou-1': { id: 'ou-1', name: 'Outra gestora', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'worker-2': { id: 'worker-2', name: 'Outra pessoa', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => (sent.push({ staffId, text }), `s-${staffId}`),
      branchFor: async () => null,
      requesterSession: () => 's-gio',
      apiUrl: 'http://127.0.0.1:4848',
    });
    const a = (await svc.create('p', { acceptance: '1. ok', title: 'A', description: 'x', staffId: 'lu-1' }, 'gio-1'))!;
    const b = (await svc.create('p', { acceptance: '1. ok', title: 'B', description: 'x', staffId: 'cx-1' }, 'gio-1'))!;
    const c = (await svc.create('p', { acceptance: '1. ok', title: 'C', description: 'x', staffId: 'worker-2' }, 'ou-1', 's-ou'))!;
    await svc.start('p', a.id);
    await svc.start('p', b.id);
    await svc.start('p', c.id);
    expect(sent[0]!.text).toContain('Dúvida ou decisão desta tarefa vai para Giovana, não para o usuário');
    expect(sent[0]!.text).toContain('`DÚVIDA:`');
    expect(sent[0]!.text).not.toContain('chat/send');
    expect(sent[1]!.text).toContain('Dúvida ou decisão desta tarefa vai para Giovana, não para o usuário');
    expect(sent[1]!.text).not.toContain('chat/send');

    const caller = { staffId: 'cx-1', projectId: 'p', sessionId: 's-cx-1', engine: 'codex' as const, sandbox: true };
    const target = { sessionId: 's-gio', staffId: 'gio-1' };
    expect(await svc.mayAskRequester('p', caller, target)).toBe(true);
    expect(await svc.mayAskRequester('p', caller, { ...target, sessionId: 's-gio-outra' })).toBe(false);
    expect(await svc.mayAskRequester('p', caller, { sessionId: 's-ou', staffId: 'ou-1' })).toBe(false);
    expect(await svc.mayAskRequester('p', { ...caller, engine: 'claude', sandbox: false }, target)).toBe(false);

    await svc.update('p', b.id, { status: 'done' });
    expect(await svc.mayAskRequester('p', caller, target)).toBe(false);
  });

  it('a dúvida ao gestor só passa com a tarefa em planejamento ou execução, da mesma sessão e do mesmo funcionário, no mesmo projeto', async () => {
    const dir = path.join(root, 'duvida-status');
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'cx-1': { id: 'cx-1', name: 'Cássio', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'worker-2': { id: 'worker-2', name: 'Outra pessoa', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId) => `s-${staffId}`,
      branchFor: async () => null,
      requesterSession: () => 's-gio',
      apiUrl: 'http://127.0.0.1:4848',
    });
    const b = (await svc.create('p', { acceptance: '1. ok', title: 'B', description: 'x', staffId: 'cx-1' }, 'gio-1'))!;
    await svc.start('p', b.id);

    const caller = { staffId: 'cx-1', projectId: 'p', sessionId: 's-cx-1', engine: 'codex' as const, sandbox: true };
    const target = { sessionId: 's-gio', staffId: 'gio-1' };
    await svc.update('p', b.id, { status: 'planning' });
    expect(await svc.mayAskRequester('p', caller, target)).toBe(true);

    // Fora de planejamento e execução (a sessão da tarefa não muda), a dúvida não passa.
    for (const status of ['review', 'waiting', 'todo'] as const) {
      await svc.update('p', b.id, { status });
      expect(await svc.mayAskRequester('p', caller, target)).toBe(false);
    }
    await svc.update('p', b.id, { status: 'doing' });
    expect(await svc.mayAskRequester('p', caller, target)).toBe(true);

    // Mesma sessão, mas outro funcionário que chama: não passa.
    expect(await svc.mayAskRequester('p', { ...caller, staffId: 'worker-2' }, target)).toBe(false);
    // Chamada com outro projeto: não passa.
    expect(await svc.mayAskRequester('outro', caller, target)).toBe(false);
    expect(await svc.mayAskRequester('p', { ...caller, projectId: 'outro' }, target)).toBe(false);
  });

  it('dúvida ao gestor: um slot por minuto para cada par de conversas; o slot volta se o envio falha', () => {
    const limiter = new RequesterAskLimiter();
    const key = 'p:s-cx-1:s-gio';
    const t0 = 1_000_000;
    expect(limiter.check(key, 'oi', false, t0)).toBeNull();
    expect(limiter.check(key, 'oi', false, t0)).toBeNull(); // check não grava o slot
    expect(limiter.check(key, 'x'.repeat(REQUESTER_ASK_MAX_BYTES + 1), false, t0)).toBe('too-large');
    expect(limiter.check(key, 'oi', true, t0)).toBe('attachments');

    const undo = limiter.reserve(key, t0);
    expect(undo).not.toBeNull();
    expect(limiter.check(key, 'oi', false, t0 + 1)).toBe('rate-limited');
    expect(limiter.reserve(key, t0 + 1)).toBeNull();
    // Outro funcionário, com a sua sessão, tem o seu slot.
    expect(limiter.reserve('p:s-lu-1:s-gio', t0 + 1)).not.toBeNull();

    // Envio falhou: o slot volta e a próxima tentativa passa.
    undo!();
    expect(limiter.reserve(key, t0 + 2)).not.toBeNull();
    expect(limiter.check(key, 'oi', false, t0 + 2 + REQUESTER_ASK_INTERVAL_MS)).toBeNull();
  });

  it('sem a ficha de quem pergunta, o carimbo sai como não verificado; o título da tarefa não quebra a marca', async () => {
    const people: Record<string, StaffProfile> = {
      'cx-1': { id: 'cx-1', name: 'Cássio', role: 'Back-end' } as StaffProfile,
    };
    const deps = {
      projectPath: async () => root,
      readProfile: async (_p: string, id: string) => people[id] ?? null,
      taskOfWork: async () => ({ id: 't-1', title: 'Abre\n"x" “y”' }),
      mycoUrl: 'http://127.0.0.1:4848',
      codexUrl: 'http://127.0.0.2:4848',
    };
    const caller = { staffId: 'cx-1', projectId: 'p', sessionId: 's-cx-1', engine: 'codex' as const, sandbox: true };
    const ok = await staffOrigin(deps, 'p', caller, 'gio-1');
    expect(isUnverifiedOrigin(ok)).toBe(false);
    expect(ok).toContain('da tarefa t-1 “Abre x y”, na conversa s-cx-1');

    const semFicha = await staffOrigin({ ...deps, readProfile: async () => null }, 'p', caller, 'gio-1');
    expect(isUnverifiedOrigin(semFicha)).toBe(true);
  });

  it('a pessoa sabe quem pediu; na entrega, o gestor recebe o resumo para conferir', async () => {
    const dir = path.join(root, 'gestor');
    const sent: Array<{ staffId: string; text: string }> = [];
    const notified: Array<{ staffId: string; text: string }> = [];
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'lu-1': { id: 'lu-1', name: 'Luana', role: 'Design system', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => (sent.push({ staffId, text }), 's-lu'),
      branchFor: async () => null,
      notify: async (_p, staffId, text) => void notified.push({ staffId, text }),
      lastText: () => 'Troquei os tokens de cor do botão.',
    });
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Botão no DS', description: 'Usar os tokens novos', staffId: 'lu-1', reviewerId: null }, 'gio-1'))!;
    expect(t).toMatchObject({ requestedBy: 'gio-1', history: [{ by: 'auto', note: 'pedida por Giovana' }] });
    await svc.start('p', t.id);
    expect(sent[0]).toMatchObject({ staffId: 'lu-1', text: expect.stringContaining('Pedida por Giovana (Orquestradora)') });

    await svc.onTurnDone('s-lu'); // Luana entregou
    expect(notified).toEqual([{ staffId: 'gio-1', text: expect.stringMatching(/Luana entregou a tarefa “Botão no DS”[\s\S]*Troquei os tokens de cor do botão/) }]);
    await svc.onIdle('s-lu', 'p', 'lu-1'); // o segundo aviso do mesmo fim não repete
    expect(notified).toHaveLength(1);
  });

  it('a entrega volta para a conversa em que o gestor pediu, já com os testes rodados pelo Claudio’s Club', async () => {
    const dir = path.join(root, 'gestor-testes');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' } }));
    const notified: Array<{ text: string; sessionId: string | null | undefined }> = [];
    const ran: string[] = [];
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'lu-1': { id: 'lu-1', name: 'Luana', role: 'Front-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => 's-lu2',
      branchFor: async () => null,
      notify: async (_p, _s, text, sessionId) => void notified.push({ text, sessionId }),
      lastText: () => 'Pronto.',
      // Giovana está no turno em que chamou a API: é para essa conversa que a entrega volta.
      requesterSession: (_p, staffId) => (staffId === 'gio-1' ? 's-gio-pediu' : null),
      runTests: async (cwd, command) => (ran.push(`${cwd}|${command}`), { command, ok: true, output: '', exitCode: 0, ms: 4200, at: '2026-10-28T12:00:00Z' }),
    });
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Botão', description: '', staffId: 'lu-1', reviewerId: null }, 'gio-1'))!;
    expect(t.requestedSession).toBe('s-gio-pediu');
    await svc.start('p', t.id);
    // O arquivo que ela alterou: as provas da entrega rodam os testes relacionados a ele (não a suíte inteira).
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'botao.ts'), 'export {};\n');
    const file = path.join(dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    all.find((x) => x.id === t.id)!.changedFiles = ['src/botao.ts'];
    await fs.writeFile(file, JSON.stringify(all));
    await svc.onTurnDone('s-lu2');
    const related = 'npx vitest related src/botao.ts --run --passWithNoTests --maxWorkers=2';
    expect(ran).toEqual([`${dir}|${related}`]);
    expect(notified).toEqual([{ sessionId: 's-gio-pediu', text: expect.stringContaining(`Testes relacionados aos arquivos alterados (\`${related}\`, código de saída 0`) }]);
    expect((await svc.list('p'))![0]!.tests).toMatchObject({ ok: true, command: related });
  });

  it('pedida pela API com o token do gestor: a entrega volta para a conversa do token, não para a do turno', async () => {
    const dir = path.join(root, 'pedido-token');
    await fs.mkdir(dir, { recursive: true });
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'lu-1': { id: 'lu-1', name: 'Luana', role: 'Front-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => 's-lu',
      branchFor: async () => null,
      requesterSession: () => 's-turno-outro',
    });
    const body = { title: 'Botão', description: '', acceptance: '1. ok', staffId: 'lu-1', reviewerId: null };
    expect((await svc.create('p', body, 'gio-1', 's-do-token'))!.requestedSession).toBe('s-do-token');
    expect((await svc.create('p', body, 'gio-1'))!.requestedSession).toBe('s-turno-outro');
  });

  it('taskOfWork: só a conversa de trabalho de uma tarefa, e só neste projeto', async () => {
    const { svc } = service('tow');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!;
    await svc.start('p', t.id); // sess-1
    expect((await svc.taskOfWork('p', 'sess-1'))?.id).toBe(t.id);
    expect(await svc.taskOfWork('p', 'outra-conversa')).toBeNull();
    expect(await svc.taskOfWork('outro', 'sess-1')).toBeNull();
  });
});

describe('meta e critério de aceite', () => {
  it('vão ao funcionário depois da descrição; sem eles, o texto segue como antes', async () => {
    const { svc, sent } = service('meta-texto');
    const t = (await svc.create('p', { title: 'Login', description: 'Trocar a senha.', goal: 'Menos chamados de senha', acceptance: 'O teste de troca passa.', staffId: 'ana-1' }))!;
    expect(t).toMatchObject({ goal: 'Menos chamados de senha', acceptance: 'O teste de troca passa.' });
    await svc.start('p', t.id);
    const text = sent[0]!.text;
    expect(text.indexOf('Meta: Menos chamados de senha')).toBeGreaterThan(text.indexOf('Trocar a senha.'));
    expect(text.indexOf('Critério de aceite: O teste de troca passa.')).toBeGreaterThan(text.indexOf('Meta: Menos'));
    const outro = service('meta-nada');
    await outro.svc.start('p', (await outro.svc.create('p', { title: 'Sem nada', staffId: 'ana-1' }))!.id);
    expect(outro.sent[0]!.text).not.toMatch(/Meta:|Critério de aceite:/);
  });

  it('limites: meta até 300 e aceite até 2000; em branco vira vazio', async () => {
    const { svc } = service('meta-limite');
    await expect(svc.create('p', { acceptance: '1. ok', title: 'A', goal: 'x'.repeat(301), staffId: 'ana-1' })).rejects.toThrow('meta longa demais');
    await expect(svc.create('p', { title: 'A', acceptance: 'x'.repeat(2001), staffId: 'ana-1' })).rejects.toThrow('critério de aceite longo demais');
    expect(await svc.create('p', { acceptance: '1. ok', title: 'A', goal: '   ', staffId: 'ana-1' })).toMatchObject({ goal: null });
  });
});

describe('registro de execuções (task-runs.jsonl)', () => {
  /** Ana, uma conversa por vez. `working`: o que o ChatManager sabe; tirar dali sem onIdle = o processo morreu. */
  function runsService(dirName: string) {
    const dir = path.join(root, dirName);
    const working = new Set<string>();
    let n = 0;
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => {
        const session = `s-${++n}`;
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => [...working].some((s) => s !== except),
      sendTo: async (_p, sessionId) => {
        working.add(sessionId);
        return sessionId;
      },
    });
    // O turno acabou: o processo avisa (onIdle) e o vigia também (onTurnDone), como no bloco da fila.
    const finish = async (session: string) => {
      working.delete(session);
      await svc.onIdle(session, 'p', 'ana-1');
      await svc.onTurnDone(session);
    };
    const make = async (title: string) => (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1' }))!;
    const task = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
    return { dir, svc, working, finish, make, task };
  }

  it('começo e fim com o mesmo runId; a tarefa guarda o runId só enquanto a tentativa está aberta', async () => {
    const { dir, svc, finish, make, task } = runsService('runs-1');
    const a = await make('A');
    const started = (await svc.start('p', a.id))!;
    const runId = (await task(a.id)).runId;
    expect(runId).toEqual(expect.any(String));
    await finish(started.sessionId!);
    expect(await task(a.id)).toMatchObject({ status: 'review', runId: null });
    expect((await readRuns(dir, a.id)).map((e) => [e.ev, e.trigger ?? e.outcome, e.runId])).toEqual([
      ['start', 'manual', runId],
      ['end', 'delivered', runId],
    ]);
  });

  it('a tarefa que espera na fila abre a tentativa com trigger queue', async () => {
    const { dir, svc, finish, make } = runsService('runs-2');
    const [a, b] = [await make('A'), await make('B')];
    const sa = (await svc.start('p', a.id))!.sessionId!;
    await svc.start('p', b.id); // na fila: ainda sem tentativa
    await finish(sa); // A vai para revisão e a fila anda
    expect((await readRuns(dir, b.id)).map((e) => [e.ev, e.trigger])).toEqual([['start', 'queue']]);
  });

  it('retomada de órfã: start resume na mesma tentativa, e o fim dela leva o mesmo runId', async () => {
    const { dir, svc, working, make, task, finish } = runsService('runs-3');
    const a = await make('A');
    const started = (await svc.start('p', a.id))!;
    const runId = (await task(a.id)).runId;
    working.delete(started.sessionId!); // o servidor caiu no meio do turno
    await svc.tick(new Date(Date.now() + 3 * 60_000));
    expect((await task(a.id)).resumedAt).toEqual(expect.any(String));
    await finish(started.sessionId!);
    expect((await readRuns(dir, a.id)).map((e) => [e.ev, e.trigger ?? e.outcome, e.runId === runId])).toEqual([
      ['start', 'manual', true],
      ['start', 'resume', true],
      ['end', 'delivered', true],
    ]);
  });

  it('linha quebrada ou incompleta é ignorada na leitura, e não atrapalha as gravações seguintes', async () => {
    const { dir, svc, finish, make } = runsService('runs-4');
    const file = path.join(dir, '.myco', 'task-runs.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"ev":"start","runId":"r-x"\nlixo\n{"ev":"start","runId":"r-y"'); // a última sem quebra de linha
    const a = await make('A');
    const started = (await svc.start('p', a.id))!;
    await finish(started.sessionId!);
    expect((await readRuns(dir, a.id)).map((e) => e.ev)).toEqual(['start', 'end']);
    expect(await readRuns(dir)).toHaveLength(2);
  });
});

describe('fila por funcionário', () => {
  function queued(dirName: string) {
    const dir = path.join(root, dirName);
    const sent: Array<{ text: string; session: string }> = [];
    const delivered: Array<{ sessionId: string; text: string; images: string[]; origin?: string }> = [];
    /** Conversas trabalhando agora (o que o ChatManager sabe). */
    const working = new Set<string>();
    let n = 0;
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async (_p, _staffId, text) => {
        const session = `s-${++n}`;
        sent.push({ text, session });
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _staffId, except) => [...working].some((s) => s !== except),
      sendTo: async (_p, sessionId, _staffId, text, images, origin) => {
        delivered.push({ sessionId, text, images, origin });
        working.add(sessionId);
        return sessionId;
      },
    });
    // O turno acabou: o processo da conversa avisa (onIdle) e o vigia de sessões também (onTurnDone);
    // turno curto o vigia perde, então o processo vem primeiro e o segundo aviso não muda nada.
    const finish = async (session: string) => {
      working.delete(session);
      await svc.onIdle(session, 'p', 'ana-1');
      await svc.onTurnDone(session);
    };
    const make = async (title: string) => (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1' }))!;
    return { svc, sent, delivered, working, finish, make };
  }

  it('uma por vez: as outras entram na fila e a próxima começa quando a atual vai para revisão', async () => {
    const { svc, sent, finish, make } = queued('q1');
    const [a, b, c] = [await make('A'), await make('B'), await make('C')];
    expect((await svc.start('p', a.id))!.status).toBe('doing');
    const qb = (await svc.start('p', b.id))!;
    expect(qb).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    expect(qb.history.at(-1)?.note).toBe('na fila de Ana, depois de “A”');
    await svc.start('p', c.id);
    expect(sent).toHaveLength(1);

    await finish('s-1');
    const list = (await svc.list('p'))!;
    expect(list.map((t) => [t.title, t.status])).toEqual([
      ['A', 'review'],
      ['B', 'doing'],
      ['C', 'todo'],
    ]);
    expect(sent[1]!.text).toContain('[Tarefa "B"]');
    expect(list[1]!.queuedAt).toBeNull();

    // Tirou da fila: quando B entregar, C não começa.
    await svc.update('p', c.id, { queued: false });
    await finish('s-2');
    expect(sent).toHaveLength(2);
  });

  it('turno curto que o vigia de sessões não viu: o aviso do processo basta', async () => {
    const { svc, sent, working, make } = queued('q3');
    const [a, b] = [await make('A'), await make('B')];
    await svc.start('p', a.id); // s-1
    await svc.start('p', b.id); // fila
    working.delete('s-1');
    await svc.onIdle('s-1', 'p', 'ana-1'); // só o processo avisou
    expect((await svc.list('p'))!.map((t) => t.status)).toEqual(['review', 'doing']);
    expect(sent.at(-1)!.text).toContain('[Tarefa "B"]');
  });

  it('ajuste numa tarefa anterior espera a vez e vai antes da próxima da fila', async () => {
    const { svc, sent, delivered, finish, make } = queued('q2');
    const [a, b, c] = [await make('A'), await make('B'), await make('C')];
    await svc.start('p', a.id); // s-1
    await finish('s-1'); // A em revisão
    await svc.start('p', b.id); // livre: começa já (s-2)
    await svc.start('p', c.id); // fila, depois de B

    expect(await svc.hold('s-1', { text: 'faltou o cabeçalho' })).toBe('espera Ana terminar “B”');
    expect(await svc.heldItems('s-1')).toEqual([expect.objectContaining({ kind: 'user', text: 'faltou o cabeçalho', held: 'espera Ana terminar “B”' })]);
    expect(await svc.hold('s-2', { text: 'na B mesmo' })).toBeNull(); // a conversa em que ela está: vai já

    await finish('s-2');
    expect(delivered).toEqual([{ sessionId: 's-1', text: 'faltou o cabeçalho', images: [] }]);
    expect(sent).toHaveLength(2); // C ainda espera: ela está no ajuste da A
    expect(await svc.heldItems('s-1')).toEqual([]);

    await svc.onSent('s-1'); // o que o ChatManager faz ao mandar: A volta para "fazendo"
    await finish('s-1');
    expect(sent.at(-1)!.text).toContain('[Tarefa "C"]');
    expect((await svc.list('p'))!.find((t) => t.id === a.id)!.history.map((h) => h.note)).toContain('ajuste guardado enviado');
  });

  it('o carimbo de outro funcionário fica com a mensagem guardada e vai junto quando ela sai', async () => {
    const { svc, delivered, finish, make } = queued('q4');
    const [a, b] = [await make('A'), await make('B')];
    await svc.start('p', a.id); // s-1
    await finish('s-1'); // A em revisão
    await svc.start('p', b.id); // s-2

    const origin = '[MyCo] Mensagem de outro funcionário. Quem mandou: Tupac (Analista de segurança, id tupac-91e7), na conversa s-x.';
    expect(await svc.hold('s-1', { text: 'faltou o cabeçalho', origin })).toBe('espera Ana terminar “B”');
    expect((await svc.list('p'))!.find((t) => t.id === a.id)!.held).toEqual([expect.objectContaining({ text: 'faltou o cabeçalho', origin })]);

    await finish('s-2');
    expect(delivered.at(-1)).toEqual({ sessionId: 's-1', text: 'faltou o cabeçalho', images: [], origin });
  });
});

describe('conversa da tarefa que morreu no meio do turno', () => {
  /** Ana com A fazendo (s-1) e B na fila. `working`: o que o ChatManager sabe; tirar dali sem onIdle = o processo morreu. */
  async function orphaned(
    dirName: string,
    awaitingLimit?: () => Promise<boolean>,
    closing?: { on: boolean },
    restartCut?: (projectId: string, sessionId: string) => Promise<TurnCapHit | null>,
  ) {
    const dir = path.join(root, dirName);
    const sent: string[] = [];
    const delivered: Array<{ sessionId: string; text: string }> = [];
    const working = new Set<string>();
    let n = 0;
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async (_p, _s, text) => {
        const session = `s-${++n}`;
        sent.push(text);
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => [...working].some((s) => s !== except),
      sendTo: async (_p, sessionId, _s, text) => {
        if (closing?.on) throw new ChatClosingError();
        delivered.push({ sessionId, text });
        working.add(sessionId);
        return sessionId;
      },
      ...(awaitingLimit && { awaitingLimit }),
      ...(restartCut && { restartCut }),
    });
    const a = (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!;
    const b = (await svc.create('p', { acceptance: '1. ok', title: 'B', staffId: 'ana-1' }))!;
    await svc.start('p', a.id); // s-1
    await svc.start('p', b.id); // fila
    const later = (min: number) => new Date(Date.now() + min * 60_000);
    const task = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
    return { svc, sent, delivered, working, a, b, later, task };
  }

  it('cortada numa ação com efeito fora do projeto: não retoma sozinha, vai para Aguardar com o motivo', async () => {
    const asked: string[] = [];
    const cut = async (_p: string, sid: string): Promise<TurnCapHit | null> => (asked.push(sid), { kind: 'restart', action: 'git push origin main' });
    const { svc, delivered, working, a, later, task } = await orphaned('orfa-corte', undefined, undefined, cut);
    working.delete('s-1');
    await svc.tick(later(3));
    expect(asked).toEqual(['s-1']);
    expect(delivered).toEqual([]);
    const t = await task(a.id);
    expect(t).toMatchObject({ status: 'waiting', waitReason: expect.stringContaining('git push origin main') });
    await svc.tick(later(6)); // já em Aguardar: nada de novo
    expect(delivered).toEqual([]);
  });

  it('conferir o corte falhou: retoma como sempre', async () => {
    const { svc, delivered, working, later } = await orphaned('orfa-corte-erro', undefined, undefined, async () => {
      throw new Error('sem transcript');
    });
    working.delete('s-1');
    await svc.tick(later(3));
    expect(delivered).toEqual([{ sessionId: 's-1', text: expect.stringContaining('confira se a última ação terminou') }]);
  });

  it('parada sem onIdle: retoma a conversa uma vez, e segue em fazendo', async () => {
    const { svc, delivered, working, a, later, task } = await orphaned('orfa-1');
    working.delete('s-1'); // o servidor caiu no meio do turno
    await svc.tick(later(3));
    expect(delivered).toEqual([{ sessionId: 's-1', text: expect.stringContaining('Continue de onde parou') }]);
    const t = await task(a.id);
    expect(t).toMatchObject({ status: 'doing', resumedAt: expect.any(String) });
    expect(t.history.at(-1)?.note).toBe('conversa parou sem terminar: retomada');
    await svc.tick(later(3)); // trabalhando de novo: nada
    expect(delivered).toHaveLength(1);
    // O turno retomado termina: entrega normal (a sessão é conhecida).
    working.delete('s-1');
    await svc.onIdle('s-1', 'p', 'ana-1');
    expect((await task(a.id)).status).toBe('review');
  });

  it('retomada de conversa que morreu com comando em segundo plano: o aviso do claude não entrega a tarefa', async () => {
    // ChatManager de verdade, com um claude falso que emite o que o 2.1.310 emite ao retomar (capturado sem
    // chamada à API): o aviso de que o comando parou vira um "turno" só de histórico (init e result com
    // num_turns 0) antes do turno da nossa mensagem.
    const dir = path.join(root, 'orfa-aviso');
    const stdout = new PassThrough();
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout, stderr: new PassThrough(), pid: 4242, kill: () => {} });
    const emit = (ev: object) => stdout.write(JSON.stringify(ev) + '\n');
    const idle: Array<Promise<void>> = [];
    const settle = async () => {
      await new Promise((r) => setTimeout(r, 20));
      await Promise.all(idle);
    };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    let svc: TaskService | null = null;
    const chats = new ChatManager({
      transcriptsDir: root,
      usageFile: path.join(root, 'usage-aviso.json'),
      listLive: async () => [],
      resolve: async (_p, sid) => ({ sessionId: sid!, cwd: '.', args: ['--resume', sid!] }),
      spawnImpl: () => proc as never,
      onIdle: (sid, pid, staffId) => void idle.push(svc!.onIdle(sid, pid, staffId)),
    });
    svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => 's-1', // a conversa da tarefa começou antes do reinício
      branchFor: async () => null,
      isWorking: (p, s, except) => chats.staffWorking(p, s, except),
      sendTo: (p, sid, s, text, images) => chats.send(p, sid, s, text, 'next', images),
    });
    const a = (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!;
    await svc.start('p', a.id);
    const status = async () => (await svc!.list('p'))!.find((t) => t.id === a.id)!.status;

    await svc.tick(new Date(Date.now() + 3 * 60_000)); // o servidor subiu e a conversa não está aberta: retoma
    emit({ type: 'system', subtype: 'task_notification', task_id: 'b1', tool_use_id: 'toolu_1', status: 'stopped', summary: "Background shell command didn't finish before the previous session ended" });
    emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
    emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '', origin: { kind: 'task-notification' } });
    emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
    emit({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Retomando: o Vite parou com o reinício.' }] } });
    await settle();
    expect(await status()).toBe('doing');
    expect(chats.isWorking('s-1')).toBe(true);
    expect(idle).toHaveLength(0);

    // O turno da retomada termina de verdade: aí sim é entrega.
    emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, result: 'Pronto.' });
    await settle();
    expect(await status()).toBe('review');
  });

  it('retomada e morreu de novo: vai para revisão e a próxima da fila começa', async () => {
    const { svc, sent, delivered, working, a, b, later, task } = await orphaned('orfa-2');
    working.delete('s-1');
    await svc.tick(later(3)); // retoma
    working.delete('s-1'); // morreu de novo
    await svc.tick(later(4)); // ainda dentro da janela desde a retomada
    expect((await task(a.id)).status).toBe('doing');
    await svc.tick(later(6));
    expect(delivered).toHaveLength(1); // não retoma de novo
    const t = await task(a.id);
    expect(t.status).toBe('review');
    expect(t.history.at(-1)?.note).toBe('conversa parou sem terminar');
    expect((await task(b.id)).status).toBe('doing');
    expect(sent.at(-1)).toContain('[Tarefa "B"]');
  });

  it('retomada de órfã com o servidor fechando: não conta como tentativa; o boot tenta de novo', async () => {
    const closing = { on: true };
    const { svc, delivered, working, a, later, task } = await orphaned('orfa-closing', undefined, closing);
    working.delete('s-1'); // o servidor caiu no meio do turno
    await svc.tick(later(3));
    expect(delivered).toEqual([]);
    expect((await task(a.id)).resumedAt ?? null).toBeNull();
    expect((await task(a.id)).status).toBe('doing');
    closing.on = false; // o boot
    await svc.tick(later(3));
    expect(delivered).toEqual([{ sessionId: 's-1', text: expect.stringContaining('Continue de onde parou') }]);
  });

  it('morreu de novo, pedida por um gestor: ele é avisado da interrupção e a revisão automática abre, sem testes (t-2a8ee8)', async () => {
    const dir = path.join(root, 'orfa-gestor');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' } }));
    const sent: Array<{ staffId: string; text: string }> = [];
    const notified: Array<{ staffId: string; text: string }> = [];
    const ran: string[] = [];
    const working = new Set<string>();
    let n = 0;
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'ana-1': { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', autonomy: 'manual', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => {
        const session = `s-${++n}`;
        sent.push({ staffId, text });
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => [...working].some((s) => s !== except),
      sendTo: async (_p, sessionId) => (working.add(sessionId), sessionId),
      notify: async (_p, staffId, text) => void notified.push({ staffId, text }),
      lastText: () => 'Fiz metade do formulário.',
      runTests: async (_cwd, command) => (ran.push(command), { command, ok: true, output: '', ms: 1, at: '2026-11-04T12:00:00Z' }),
    });
    const a = (await svc.create('p', { acceptance: '1. ok', title: 'Formulário', staffId: 'ana-1', reviewerId: 'rev-1' }, 'gio-1'))!;
    await svc.start('p', a.id); // s-1
    const later = (min: number) => new Date(Date.now() + min * 60_000);
    working.delete('s-1');
    await svc.tick(later(3)); // retoma
    working.delete('s-1'); // morreu de novo
    await svc.tick(later(6));

    expect((await svc.list('p'))![0]!.status).toBe('review');
    expect(notified).toEqual([{ staffId: 'gio-1', text: expect.stringContaining(`parou duas vezes sem terminar`) }]);
    expect(notified[0]!.text).toContain(`(id ${a.id})`);
    expect(notified[0]!.text).toContain('Fiz metade do formulário.');
    expect(ran).toEqual([]); // sem testes
    // Não dá para provar que nada mudou (a pasta não é um repositório): o conservador é revisar, e a revisão abre como numa entrega (antes ficava em revisão sem ninguém olhar).
    expect(sent.map((s) => s.staffId)).toEqual(['ana-1', 'rev-1']);
    expect((await svc.list('p'))![0]!.review).toMatchObject({ staffId: 'rev-1' });
  });

  it('conversa trabalhando não é tocada', async () => {
    const { svc, delivered, a, later, task } = await orphaned('orfa-3');
    await svc.tick(later(30));
    expect(delivered).toEqual([]);
    expect(await task(a.id)).toMatchObject({ status: 'doing' });
    expect((await task(a.id)).resumedAt).toBeUndefined();
  });

  it('parada no limite de uso (ou com despertador), ou erro ao perguntar: não é tocada', async () => {
    for (const [dirName, ask] of [
      ['orfa-4', async () => true],
      ['orfa-4b', async () => Promise.reject(new Error('sem resposta'))],
    ] as const) {
      const { svc, delivered, working, a, later, task } = await orphaned(dirName, ask);
      working.delete('s-1');
      await svc.tick(later(30));
      expect(delivered).toEqual([]);
      expect((await task(a.id)).status).toBe('doing');
    }
  });

  it('recém-começada (dentro da janela) não é tocada; depois dela, sim', async () => {
    const { svc, delivered, working, later } = await orphaned('orfa-5');
    working.delete('s-1');
    await svc.tick(); // agora
    await svc.tick(later(1));
    expect(delivered).toEqual([]);
    await svc.tick(later(3));
    expect(delivered).toHaveLength(1);
  });
});

describe('limite de uso no meio da tarefa', () => {
  /** Giovana pede, Luana faz. `limit.waiting` diz se a conversa da Luana parou no limite com o "continue" agendado. */
  function limited(dirName: string, opts: { awaitingLimit?: (sessionId: string) => Promise<boolean> } = {}) {
    const dir = path.join(root, dirName);
    const notified: string[] = [];
    const reviewed: string[] = [];
    const sent: string[] = [];
    const limit = { waiting: true, asked: [] as string[] };
    let n = 0;
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'lu-1': { id: 'lu-1', name: 'Luana', role: 'Front-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', autonomy: 'manual', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => {
        const session = `s-${++n}`;
        (staffId === 'rev-1' ? reviewed : sent).push(text);
        return session;
      },
      branchFor: async () => null,
      notify: async (_p, _s, text) => void notified.push(text),
      lastText: () => 'Fiz até aqui.',
      awaitingLimit:
        opts.awaitingLimit ??
        (async (sid) => {
          limit.asked.push(sid);
          return limit.waiting;
        }),
    });
    const make = async (title: string, reviewerId: string | null = null) => (await svc.create('p', { acceptance: '1. ok', title, staffId: 'lu-1', reviewerId }, 'gio-1'))!;
    const status = async () => (await svc.list('p'))!.map((t) => [t.title, t.status]);
    return { svc, notified, reviewed, sent, limit, make, status };
  }

  it('turno parado pelo limite com "continue" agendado: não entrega, não avisa o gestor e a fila não anda', async () => {
    const { svc, notified, sent, limit, make, status } = limited('limite-1');
    const [a, b] = [await make('A'), await make('B')];
    await svc.start('p', a.id); // s-1
    await svc.start('p', b.id); // fila da Luana
    expect(sent).toHaveLength(1);

    // As duas origens do fim de turno: o processo da conversa (onIdle) e o vigia de sessões (onTurnDone).
    await svc.onIdle('s-1', 'p', 'lu-1');
    await svc.onTurnDone('s-1');
    expect(limit.asked).toEqual(['s-1', 's-1']);
    expect(await status()).toEqual([['A', 'doing'], ['B', 'todo']]);
    expect(notified).toEqual([]);
    expect(sent).toHaveLength(1);
    const list = (await svc.list('p'))!;
    expect(list[0]!.history.map((h) => h.note)).not.toContain('turno terminou');
    expect(list[1]!.queuedAt).toEqual(expect.any(String)); // B segue na fila

    // O "continue" rodou e o turno terminou de verdade: a entrega segue normal.
    limit.waiting = false;
    await svc.onIdle('s-1', 'p', 'lu-1');
    expect(await status()).toEqual([['A', 'review'], ['B', 'doing']]);
    expect(notified).toEqual([expect.stringContaining('Luana entregou a tarefa “A”')]);
    expect(sent).toHaveLength(2);
  });

  it('só o vigia de sessões vendo o fim (com atraso): a pendência também segura a entrega', async () => {
    const { svc, notified, make, status } = limited('limite-2');
    const t = await make('A');
    await svc.start('p', t.id);
    await svc.onTurnDone('s-1');
    expect(await status()).toEqual([['A', 'doing']]);
    expect(notified).toEqual([]);
  });

  it('sem pendência (opção desligada ou cancelada): entrega como antes', async () => {
    const { svc, notified, limit, make, status } = limited('limite-3');
    limit.waiting = false;
    const t = await make('A');
    await svc.start('p', t.id);
    await svc.onIdle('s-1', 'p', 'lu-1');
    expect(await status()).toEqual([['A', 'review']]);
    expect(notified).toHaveLength(1);
  });

  it('sem a dependência, ou com erro ao perguntar: entrega como antes', async () => {
    const plain = service('limite-4');
    const t = (await plain.svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!;
    await plain.svc.start('p', t.id);
    await plain.svc.onTurnDone('sess-1');
    expect((await plain.svc.list('p'))![0]!.status).toBe('review');

    const broken = limited('limite-5', {
      awaitingLimit: async () => {
        throw new Error('sem resposta');
      },
    });
    const b = await broken.make('B');
    await broken.svc.start('p', b.id);
    await broken.svc.onIdle('s-1', 'p', 'lu-1');
    expect(await broken.status()).toEqual([['B', 'review']]);
    expect(broken.notified).toHaveLength(1);
  });

  it('a pendência vale só para a conversa de trabalho: a revisão automática segue o seu caminho', async () => {
    const { svc, reviewed, limit, make, status } = limited('limite-6');
    const t = await make('A', 'rev-1');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // parou no limite: não entrega, o revisor não é chamado
    expect(reviewed).toEqual([]);
    limit.waiting = false;
    await svc.onTurnDone('s-1');
    expect(await status()).toEqual([['A', 'review']]);
    expect(reviewed).toHaveLength(1);
  });
});

describe('revisão automática', () => {
  /** Ana faz a tarefa, Rui revisa. `texts` diz o que cada conversa respondeu por último. */
  function reviewFlow(dirName: string, extra: Partial<StaffProfile> = {}) {
    const dir = path.join(root, dirName);
    const sent: Array<{ staffId: string; text: string; session: string }> = [];
    const delivered: Array<{ sessionId: string; text: string }> = [];
    const texts = new Map<string, string>();
    let n = 0;
    const people: Record<string, StaffProfile> = {
      'ana-1': { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false, servers: [], ...extra } as unknown as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', autonomy: 'manual', worktree: false, servers: [] } as unknown as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => {
        const session = `s-${++n}`;
        sent.push({ staffId, text, session });
        return session;
      },
      branchFor: async () => null,
      lastText: (sessionId) => texts.get(sessionId) ?? null,
      sendTo: async (_p, sessionId, _staffId, text) => {
        delivered.push({ sessionId, text });
        return sessionId;
      },
    });
    const make = async (title: string, reviewerId: string | null = 'rev-1') => (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1', reviewerId }))!;
    const current = async () => (await svc.list('p'))![0]!;
    return { svc, dir, sent, delivered, texts, make, current };
  }

  it('aprovada pelo revisor vai para pronto sozinha; ao entregar, ele é chamado com o veredito na primeira linha', async () => {
    const { svc, sent, texts, make, current } = reviewFlow('auto-ok');
    const t = await make('Tabela paginada');
    expect(t).toMatchObject({ reviewerId: 'rev-1' });
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // entregou: o Rui revisa sozinho (s-2)
    expect(await current()).toMatchObject({ status: 'review', reviewRounds: 1, review: { staffId: 'rev-1', sessionId: 's-2' } });
    expect(sent.at(-1)).toMatchObject({ staffId: 'rev-1', session: 's-2' });
    expect(sent.at(-1)!.text).toContain('APROVADO ou REPROVADO na primeira linha');

    texts.set('s-2', '**APROVADO**\n\nPaginação e testes conferidos.');
    await svc.onTurnDone('s-2');
    const done = await current();
    expect(done).toMatchObject({ status: 'done', review: { verdict: 'approved' } });
    expect(done.history.at(-1)).toMatchObject({ status: 'done', by: 'auto', note: 'aprovada por Rui' });
  });

  it('aprovada, mas o código ainda está numa worktree por mesclar: fica em revisão, com a nota', async () => {
    const { svc, dir, texts, make, current } = reviewFlow('auto-wt', { worktree: true });
    // A worktree dela: a pasta com o arquivo `.git` (é assim que o Claudio’s Club acha a worktree).
    const wt = path.join(dir, '.claude', 'worktrees', 'myco-ana-1');
    await fs.mkdir(wt, { recursive: true });
    await fs.writeFile(path.join(wt, '.git'), 'gitdir: nao-existe\n');
    const t = await make('Filtro de datas');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // s-2
    texts.set('s-2', 'APROVADO\n\nok');
    await svc.onTurnDone('s-2');
    expect(await current()).toMatchObject({ status: 'review', review: { verdict: 'approved' } });
    expect((await current()).history.at(-1)?.note).toBe('aprovada por Rui; falta mesclar');
  });

  it('reprovada: a tarefa volta para fazendo, a resposta do revisor vai para a conversa de trabalho, e a próxima rodada é pedida quando ela terminar', async () => {
    const { svc, texts, delivered, make, current } = reviewFlow('auto-no');
    const t = await make('Botão de exportar');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // s-2: revisão automática
    texts.set('s-2', 'REPROVADO\n\nbotao.tsx:12 falta o aria-label' + BLOCK);
    await svc.onTurnDone('s-2');
    const back = await current();
    expect(back).toMatchObject({ status: 'doing', review: { verdict: 'rejected' } });
    expect(back.history.map((h) => h.note)).toContain('reprovada por Rui');
    expect(delivered).toEqual([{ sessionId: 's-1', text: expect.stringContaining('botao.tsx:12 falta o aria-label') }]);

    await svc.onTurnDone('s-1'); // ajustou e terminou: volta para revisão, e o Rui revisa de novo (s-3)
    expect(await current()).toMatchObject({ status: 'review', reviewRounds: 2, review: { sessionId: 's-3' } });
  });

  it('reprovada com ela ocupada com outra tarefa: o ajuste espera na conversa dela, e a tarefa segue em revisão', async () => {
    const { svc, texts, delivered, make } = reviewFlow('auto-busy');
    const a = await make('A');
    const b = await make('B', null);
    await svc.start('p', a.id); // s-1
    await svc.onTurnDone('s-1'); // A em revisão; o Rui revisa (s-2)
    await svc.start('p', b.id); // a Ana está livre (A em revisão não ocupa): B começa (s-3)
    texts.set('s-2', 'REPROVADO\n\nfalta o teste da paginação' + BLOCK);
    await svc.onTurnDone('s-2');
    const held = (await svc.list('p'))!.find((x) => x.id === a.id)!;
    expect(held).toMatchObject({ status: 'review', held: [expect.objectContaining({ text: expect.stringContaining('falta o teste da paginação') })] });
    expect(held.held![0]!.reason).toBe('espera Ana terminar “B”');
    expect(delivered).toEqual([]);

    await svc.onTurnDone('s-3'); // B termina: a fila da Ana anda, e o ajuste da A vai primeiro
    await svc.tick();
    expect(delivered).toEqual([{ sessionId: 's-1', text: expect.stringContaining('falta o teste da paginação') }]);
  });

  it('no máximo AUTO_REVIEW_ROUNDS (3) rodadas automáticas (a entrega e as reauditorias): depois, a tarefa fica com você e a entrega não pede mais revisão', async () => {
    const { svc, sent, texts, delivered, make, current } = reviewFlow('auto-limit');
    const t = await make('Relatório');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // rodada 1 (s-2)
    for (const round of [1, 2, 3]) {
      texts.set(`s-${round + 1}`, `REPROVADO\n\najuste ${round}${BLOCK}`);
      await svc.onTurnDone(`s-${round + 1}`); // reprovou: volta para fazendo
      await svc.onTurnDone('s-1'); // ajustou e terminou: vai para revisão (a rodada 3 é a última, s-4)
    }
    const end = await current();
    expect(sent.filter((m) => m.staffId === 'rev-1')).toHaveLength(AUTO_REVIEW_ROUNDS);
    expect(delivered).toHaveLength(AUTO_REVIEW_ROUNDS);
    expect(end).toMatchObject({ status: 'review', reviewRounds: AUTO_REVIEW_ROUNDS });
    expect(end.history.at(-1)?.note).toBe(
      `limite de ${AUTO_REVIEW_ROUNDS} revisões automáticas; o que sobrou vai a quem pediu decidir: aceitar com trade-off, reabrir com instrução nova ou cancelar`,
    );
    // Card do dono (sem `requestedBy`): a decisão é do usuário, e a tarefa segue em revisão com o pedido gravado (ver `Task.capWait`).
    expect(end.capWait).toMatchObject({ to: 'owner', deliveryAt: end.delivery?.at ?? null, items: [{ id: 'R1' }] }); // o item é o do bloco válido da última reprovação (sem bloco não há reprovação: ver reviewProtocol.test.ts)
  });

  it('o pedido de revisão diz o que vale: com SPEC.md, manda ler o guia; a severidade só reprova com 🔴', async () => {
    const { svc, dir, sent, make } = reviewFlow('auto-guide');
    const t = await make('Ajuste de tela');
    await svc.start('p', t.id); // s-1
    await svc.requestReview('p', t.id, 'rev-1'); // s-2, sem SPEC.md
    expect(sent.at(-1)!.text).not.toContain('Leia `SPEC.md`');
    expect(sent.at(-1)!.text).toContain('REPROVADO só se houver algum 🔴');
    await fs.writeFile(path.join(dir, 'SPEC.md'), '# Guia\n', 'utf8');
    await svc.requestReview('p', t.id, 'rev-1'); // s-3, com SPEC.md
    expect(sent.at(-1)!.text).toContain('Leia `SPEC.md`: o que contrariar o guia é 🔴.');
    expect(sent.at(-1)!.text).toContain('APROVADO ou REPROVADO na primeira linha');
  });

  it('revisor: outro funcionário do projeto, que não é quem faz a tarefa, nem na troca', async () => {
    const { svc, make } = reviewFlow('auto-val');
    await expect(svc.create('p', { acceptance: '1. ok', title: 'x', staffId: 'ana-1', reviewerId: 'ana-1' })).rejects.toThrow(/outro funcionário/);
    await expect(svc.create('p', { acceptance: '1. ok', title: 'x', staffId: 'ana-1', reviewerId: 'ninguem' })).rejects.toThrow(/revisor não encontrado/);
    const t = await make('y');
    await expect(svc.update('p', t.id, { staffId: 'rev-1' })).rejects.toThrow(/outro funcionário/);
    await expect(svc.update('p', t.id, { reviewerId: 'ana-1' })).rejects.toThrow(/outro funcionário/);
    expect(await svc.update('p', t.id, { reviewerId: null })).toMatchObject({ reviewerId: null });
  });

  it('sem revisor marcado, nada muda: entregue fica em revisão; um veredito de revisão pedida à mão só é anotado', async () => {
    const { svc, sent, texts, make, current } = reviewFlow('auto-none');
    const t = await make('Sem revisor', null);
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1');
    expect(sent).toHaveLength(1);
    expect(await current()).toMatchObject({ status: 'review' });
    expect((await current()).reviewRounds).toBeUndefined();

    await svc.requestReview('p', t.id, 'rev-1'); // s-2, pedida à mão
    texts.set('s-2', 'APROVADO');
    await svc.onTurnDone('s-2');
    expect(await current()).toMatchObject({ status: 'review', review: { verdict: 'approved' } });
    expect((await current()).reviewerId).toBeNull();
  });

  it('pedido à mão com assign marca o revisor: APROVADO vai para pronto, sem contar rodada', async () => {
    const { svc, texts, make, current } = reviewFlow('manual-ok');
    const t = await make('Pedido do quadro', null);
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // entregue, sem revisor: fica em revisão
    await svc.requestReview('p', t.id, 'rev-1', false, { assign: true }); // s-2
    expect(await current()).toMatchObject({ status: 'review', reviewerId: 'rev-1', review: { staffId: 'rev-1', sessionId: 's-2' } });
    expect((await current()).reviewRounds).toBeUndefined();
    texts.set('s-2', 'APROVADO\n\nok');
    await svc.onTurnDone('s-2');
    expect(await current()).toMatchObject({ status: 'done', review: { verdict: 'approved' } });
  });

  it('pedido à mão com assign: REPROVADO manda o ajuste para a conversa de trabalho (fazendo)', async () => {
    const { svc, delivered, texts, make, current } = reviewFlow('manual-no');
    const t = await make('Pedido reprovado', null);
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1');
    await svc.requestReview('p', t.id, 'rev-1', false, { assign: true }); // s-2
    texts.set('s-2', 'REPROVADO\n\n- 🔴 a.ts:1 quebra o login' + BLOCK);
    await svc.onTurnDone('s-2');
    expect(await current()).toMatchObject({ status: 'doing', reviewerId: 'rev-1' });
    expect(delivered.at(-1)).toMatchObject({ sessionId: 's-1' });
    expect(delivered.at(-1)!.text).toContain('quebra o login');
  });

  it('pedido à mão com assign numa tarefa sem executor: não quebra, e a reprovação fica com você', async () => {
    const { svc, texts, current } = reviewFlow('manual-noexec');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Sem executor' }))!;
    expect(await svc.requestReview('p', t.id, 'rev-1', false, { assign: true })).toMatchObject({ status: 'review', reviewerId: 'rev-1' });
    texts.set('s-1', 'REPROVADO\n\n- 🔴 x' + BLOCK);
    await svc.onTurnDone('s-1');
    expect(await current()).toMatchObject({ status: 'review', reviewerId: 'rev-1', review: { verdict: 'rejected' } });
    expect((await current()).history.at(-1)?.note).toBe('reprovada por Rui, mas não tem conversa de trabalho: fica com você');
  });

  it('o veredito é a primeira linha, sem markdown e em maiúsculas; o resto não decide', () => {
    expect(parseVerdict('**APROVADO**\n\nok')).toBe('approved');
    expect(parseVerdict('\n  # REPROVADO\n- x')).toBe('rejected');
    expect(parseVerdict('APROVADO.')).toBe('approved');
    expect(parseVerdict('APROVADO com ressalvas')).toBeNull();
    expect(parseVerdict('APROVADO, mas o teste X falha')).toBeNull();
    expect(parseVerdict('Aprovado')).toBeNull();
    expect(parseVerdict('Acho que está APROVADO')).toBeNull();
    expect(parseVerdict('APROVADOS os dois')).toBeNull();
    expect(parseVerdict('')).toBeNull();
    expect(parseVerdict(null)).toBeNull();
  });
});

describe('limite de consumo ao começar', () => {
  /** Ana com o consumo acima da linha: `state.capped` diz se o envio é recusado. */
  function capped(dirName: string) {
    const dir = path.join(root, dirName);
    const state = { capped: true, n: 0 };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => {
        if (state.capped) throw new UsageStopError({ kind: 'five_hour', percentUsed: 91, limit: 85, resetsAt: null });
        return `s-${++state.n}`;
      },
      branchFor: async () => null,
    });
    const task = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
    return { svc, state, task };
  }
  const STOP = 'não começou: o consumo 5h está em 91% (linha de parada: 85%)';

  it('start com o consumo no limite: não lança, fica na fila com queuedAt e sem conversa', async () => {
    const { svc, task } = capped('stop-1');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    const got = (await svc.start('p', t.id, true))!;
    expect(got).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String), queuedForce: true });
    expect(got.history.at(-1)?.note).toBe(`${STOP}; na fila de Ana, começa quando o consumo baixar`);
    expect(await task(t.id)).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
  });

  it('depois que o consumo baixa, o tick começa a tarefa da fila', async () => {
    const { svc, state, task } = capped('stop-2');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id);
    await svc.tick(); // ainda no limite: segue na fila
    expect(await task(t.id)).toMatchObject({ status: 'todo', sessionId: null });
    state.capped = false;
    await svc.tick();
    expect(await task(t.id)).toMatchObject({ status: 'doing', sessionId: 's-1', queuedAt: null, queuedForce: false });
  });

  it('o tick repete a recusa sem duplicar a nota no histórico', async () => {
    const { svc, task } = capped('stop-3');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id);
    await svc.tick();
    const once = (await task(t.id)).history.length;
    expect((await task(t.id)).history.filter((h) => h.note === STOP)).toHaveLength(1);
    await svc.tick();
    await svc.tick();
    const after = await task(t.id);
    expect(after.history).toHaveLength(once);
    expect(after.history.filter((h) => h.note === STOP)).toHaveLength(1);
  });
});

describe('reinício: a fila não perde a vez', () => {
  /** Ana com o servidor fechando (`state.closing`): o envio é recusado como no ChatManager.closing(). */
  function closingSvc(dirName: string) {
    const dir = path.join(root, dirName);
    const state = { closing: true, n: 0 };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => {
        if (state.closing) throw new ChatClosingError();
        return `s-${++state.n}`;
      },
      branchFor: async () => null,
    });
    const task = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
    return { svc, state, task };
  }
  const CLOSING_NOTE = 'não começou: o Claudio’s Club está reiniciando; na fila de Ana, começa quando o servidor voltar';

  it('começar com o servidor fechando: fica na fila, sem falha, e o tick do boot começa', async () => {
    const { svc, state, task } = closingSvc('closing-1');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    const got = (await svc.start('p', t.id))!;
    expect(got).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    expect(got.history.at(-1)?.note).toBe(CLOSING_NOTE);
    await svc.tick(); // ainda fechando: segue na fila, e a nota não se repete
    expect(await task(t.id)).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    expect((await task(t.id)).history.filter((h) => h.note === CLOSING_NOTE)).toHaveLength(1);
    state.closing = false; // o servidor subiu: o tick do boot pega a tarefa
    await svc.tick();
    expect(await task(t.id)).toMatchObject({ status: 'doing', sessionId: 's-1', queuedAt: null });
  });

  it('fim de turno com o servidor fechando (onIdle e onTurnDone): a tarefa segue em fazendo; depois do boot, o turno conclui', async () => {
    const dir = path.join(root, 'closing-turn');
    const state = { closing: false };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => 's-1',
      branchFor: async () => null,
      closing: () => state.closing,
    });
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id);
    const task = async () => (await svc.list('p'))!.find((x) => x.id === t.id)!;
    state.closing = true; // o turno termina durante o build
    await svc.onIdle('s-1', 'p', 'ana-1');
    await svc.onTurnDone('s-1');
    expect(await task()).toMatchObject({ status: 'doing', sessionId: 's-1' });
    state.closing = false; // o boot: a conversa retomada termina o turno de verdade
    await svc.onTurnDone('s-1');
    expect((await task()).status).toBe('review');
  });
});

describe('gate de recursos na fila', () => {
  const REASON = 'RAM disponível 1,2 GB (reserva 1,5 GB)';
  const NOTE = `aguardando recursos: ${REASON}`;
  /**
   * Ana ocupada (`state.busy`) põe a tarefa na fila. O gate (`state.free`) deixa passar ou segura, e conta as chamadas e as
   * partidas devolvidas (`state.released`). `state.failSend`: a conversa não abre.
   */
  function gated(dirName: string) {
    const dir = path.join(root, dirName);
    const state = { busy: true, free: false, calls: 0, released: 0, failSend: false };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    let n = 0;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => {
        if (state.failSend) throw new Error('conversa não abriu');
        return `s-${++n}`;
      },
      branchFor: async () => null,
      isWorking: () => state.busy,
      resourceGate: async (): Promise<Reservation> => {
        state.calls++;
        return state.free ? { ok: true, release: () => void state.released++ } : { ok: false, reason: REASON };
      },
    });
    const task = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
    return { svc, state, task };
  }

  it('bloqueada: fica na fila com o motivo; a nota entra uma vez, mesmo com ticks seguidos', async () => {
    const { svc, state, task } = gated('gate-1');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id); // Ana ocupada: entra na fila
    state.busy = false;
    await svc.tick();
    const first = await task(t.id);
    expect(first).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String), resourceWait: { reason: REASON, since: expect.any(String) } });
    expect(first.history.filter((h) => h.note === NOTE)).toHaveLength(1);
    await svc.tick();
    await svc.tick();
    const later = await task(t.id);
    expect(later).toMatchObject({ status: 'todo', sessionId: null, resourceWait: { reason: REASON, since: first.resourceWait!.since } });
    expect(later.history.filter((h) => h.note === NOTE)).toHaveLength(1);
    expect(state.calls).toBe(3);
    expect(state.released).toBe(0);
  });

  it('liberada: começa, tira o motivo e devolve a reserva', async () => {
    const { svc, state, task } = gated('gate-2');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id);
    state.busy = false;
    await svc.tick();
    expect((await task(t.id)).resourceWait).not.toBeNull();
    state.free = true;
    await svc.tick();
    expect(await task(t.id)).toMatchObject({ status: 'doing', sessionId: 's-1', queuedAt: null, resourceWait: null });
    expect(state.released).toBe(1);
  });

  it('erro ao começar: a reserva volta mesmo assim, e a tarefa segue na fila', async () => {
    const { svc, state, task } = gated('gate-3');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id);
    state.busy = false;
    state.free = true;
    state.failSend = true;
    await svc.tick();
    expect(state.released).toBe(1);
    const got = await task(t.id);
    expect(got).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    expect(got.history.at(-1)?.note).toBe('não começou: conversa não abriu');
  });

  it('começar à mão ignora o gate, e tira o motivo que a fila tinha', async () => {
    const { svc, state, task } = gated('gate-4');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', staffId: 'ana-1' }))!;
    await svc.start('p', t.id);
    state.busy = false;
    await svc.tick(); // segurada pelo gate
    expect((await task(t.id)).resourceWait).not.toBeNull();
    const calls = state.calls;
    expect(await svc.start('p', t.id)).toMatchObject({ status: 'doing', sessionId: 's-1', resourceWait: null });
    expect(state.calls).toBe(calls);
    expect(state.released).toBe(0);
  });
});

describe('quadro: Aguardar', () => {
  /** Ana com o que o ChatManager sabe: `working` diz quais conversas estão trabalhando agora. */
  function parked(dirName: string) {
    const dir = path.join(root, dirName);
    const sent: string[] = [];
    const working = new Set<string>();
    let n = 0;
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async (_p, _s, text) => {
        const session = `s-${++n}`;
        sent.push(text);
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => [...working].some((s) => s !== except),
    });
    /** O turno acabou: o processo avisa (onIdle) e o vigia também (onTurnDone). */
    const finish = async (session: string) => {
      working.delete(session);
      await svc.onIdle(session, 'p', 'ana-1');
      await svc.onTurnDone(session);
    };
    const tasksFile = path.join(dir, '.myco', 'tasks.json');
    return { svc, sent, finish, tasksFile };
  }

  it('criar sem começar (start false) vai para Aguardar, que conta como aberta; começar leva para fazendo', async () => {
    const { svc, sent } = parked('aguardar-1');
    const w = (await svc.create('p', { acceptance: '1. ok', title: 'Espera', staffId: 'ana-1', start: false }))!;
    expect(w).toMatchObject({ status: 'waiting', sessionId: null });
    expect(w.history).toMatchObject([{ status: 'waiting' }]);
    expect((await svc.create('p', { acceptance: '1. ok', title: 'Com start', staffId: 'ana-1' }))!.status).toBe('todo');
    expect(await svc.summary()).toMatchObject({ p: { open: 2, review: 0 } });

    expect(await svc.start('p', w.id)).toMatchObject({ status: 'doing', sessionId: 's-1' });
    expect(sent[0]).toContain('[Tarefa "Espera"]');
  });

  it('a fila nunca pega Aguardar: quando a da frente entrega, a próxima da fila começa e a de Aguardar fica', async () => {
    const { svc, sent, finish } = parked('aguardar-2');
    const [a, w, b] = [
      (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!,
      (await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false }))!,
      (await svc.create('p', { acceptance: '1. ok', title: 'B', staffId: 'ana-1' }))!,
    ];
    await svc.start('p', a.id); // s-1
    await svc.start('p', b.id); // fila
    await finish('s-1');
    expect((await svc.list('p'))!.map((t) => [t.title, t.status])).toEqual([
      ['A', 'review'],
      ['W', 'waiting'],
      ['B', 'doing'],
    ]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('[Tarefa "B"]');
    const waiting = (await svc.list('p'))!.find((t) => t.id === w.id)!;
    expect(waiting.status).toBe('waiting');
    expect(waiting.queuedAt ?? null).toBeNull();
  });

  it('começar uma de Aguardar com ele ocupado põe na fila como A fazer; mover para Aguardar tira da fila', async () => {
    const { svc, sent, finish } = parked('aguardar-3');
    const [a, w, b] = [
      (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!,
      (await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false }))!,
      (await svc.create('p', { acceptance: '1. ok', title: 'B', staffId: 'ana-1' }))!,
    ];
    await svc.start('p', a.id); // s-1
    await svc.start('p', b.id); // fila
    expect(await svc.start('p', w.id)).toMatchObject({ status: 'todo', queuedAt: expect.any(String) });
    expect(await svc.update('p', b.id, { status: 'waiting' })).toMatchObject({ status: 'waiting', queuedAt: null, queuedForce: false });

    await finish('s-1');
    expect((await svc.list('p'))!.map((t) => [t.title, t.status])).toEqual([
      ['A', 'review'],
      ['W', 'doing'],
      ['B', 'waiting'],
    ]);
    expect(sent[1]).toContain('[Tarefa "W"]');
    expect(sent).toHaveLength(2);
  });

  it('Aguardar não arquiva: só Pronto parado há mais de 7 dias sai do quadro', async () => {
    const { svc, tasksFile } = parked('aguardar-4');
    await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false });
    const raw = JSON.parse(await fs.readFile(tasksFile, 'utf8')) as Array<Record<string, unknown>>;
    raw[0]!.updatedAt = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await fs.writeFile(tasksFile, JSON.stringify(raw));
    const [l] = (await svc.list('p'))!;
    expect(l).toMatchObject({ status: 'waiting' });
    expect(l!.archived).toBeUndefined();
  });

  it('"no ar" gravado antes carrega como pronto (tarefa e histórico), e não conta como aberto', async () => {
    const { svc, tasksFile } = parked('aguardar-5');
    await fs.mkdir(path.dirname(tasksFile), { recursive: true });
    const now = new Date().toISOString();
    const old = { id: 't-antiga', title: 'Antiga', description: '', status: 'live', staffId: null, sessionId: null, plan: null, branch: null, pr: null, createdAt: now, updatedAt: now, history: [{ at: now, status: 'live', by: 'you' }] };
    await fs.writeFile(tasksFile, JSON.stringify([old]));
    const [t] = (await svc.list('p'))!;
    expect(t).toMatchObject({ status: 'done', history: [{ status: 'done' }] });
    expect(await svc.summary()).toEqual({});
  });

  it('motivo: opcional, no máximo 200 caracteres, sem espaço nas bordas; sai junto com a coluna', async () => {
    const { svc } = parked('aguardar-6');
    const w = (await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false }))!;
    expect(await svc.update('p', w.id, { waitReason: '  Esperando o cliente  ' })).toMatchObject({ status: 'waiting', waitReason: 'Esperando o cliente' });
    await expect(svc.update('p', w.id, { waitReason: 'x'.repeat(201) })).rejects.toThrow(/máx. 200/);
    expect(await svc.update('p', w.id, { waitReason: '' })).toMatchObject({ waitReason: null });
    await svc.update('p', w.id, { waitReason: 'Cliente' });
    expect(await svc.update('p', w.id, { status: 'todo' })).toMatchObject({ status: 'doing', waitReason: null });
  });

  it('apagar o responsável: a tarefa em Aguardar continua em Aguardar, só solta o responsável', async () => {
    const { svc } = parked('aguardar-7');
    await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false });
    expect(await svc.releaseStaff('p', 'ana-1')).toBe(1);
    expect((await svc.list('p'))![0]).toMatchObject({ status: 'waiting', staffId: null });
  });

  it('Aguardar → a fazer com responsável livre: começa na hora (fazendo, com conversa)', async () => {
    const { svc, sent } = parked('aguardar-8');
    const w = (await svc.create('p', { acceptance: '1. ok', title: 'Agora', staffId: 'ana-1', start: false }))!;
    expect(await svc.update('p', w.id, { status: 'todo' })).toMatchObject({ status: 'doing', sessionId: 's-1' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('[Tarefa "Agora"]');
  });

  it('a fazer com responsável ocupado: entra na fila dele e começa quando ele termina', async () => {
    const { svc, sent, finish } = parked('aguardar-9');
    const [a, w] = [
      (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!,
      (await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false }))!,
    ];
    await svc.start('p', a.id); // s-1
    expect(await svc.update('p', w.id, { status: 'todo' })).toMatchObject({ status: 'todo', queuedAt: expect.any(String) });
    expect(sent).toHaveLength(1);
    await finish('s-1');
    expect((await svc.list('p'))!.find((t) => t.id === w.id)).toMatchObject({ status: 'doing' });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('[Tarefa "W"]');
  });

  it('a fazer sem responsável: fica em a fazer, sem fila e sem conversa', async () => {
    const { svc, sent } = parked('aguardar-10');
    const w = (await svc.create('p', { acceptance: '1. ok', title: 'Solta', start: false }))!;
    expect(await svc.update('p', w.id, { status: 'todo' })).toMatchObject({ status: 'todo', staffId: null, sessionId: null });
    expect((await svc.list('p'))![0]!.queuedAt ?? null).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('revisão → a fazer (cartão com conversa): não manda nem enfileira, e a mudança não lança', async () => {
    const { svc, sent, finish } = parked('aguardar-11');
    const a = (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!;
    await svc.start('p', a.id); // s-1
    await finish('s-1');
    expect((await svc.list('p'))!.find((t) => t.id === a.id)).toMatchObject({ status: 'review', sessionId: 's-1' });
    expect(await svc.update('p', a.id, { status: 'todo' })).toMatchObject({ status: 'todo', sessionId: 's-1', queuedAt: null });
    expect(sent).toHaveLength(1);
  });

  it('trocar o responsável de um cartão em a fazer: começa com o novo (ou entra na fila dele)', async () => {
    const dir = path.join(root, 'aguardar-trocar');
    const names: Record<string, string> = { 'ana-1': 'Ana', 'bia-2': 'Bia' };
    const sent: Array<{ staffId: string; text: string }> = [];
    /** Conversa → funcionário que está nela (ocupado enquanto a conversa estiver aberta). */
    const busyBy = new Map<string, string>();
    let n = 0;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (names[id] ? ({ id, name: names[id], autonomy: 'acceptEdits', worktree: false } as StaffProfile) : null),
      send: async (_p, staffId, text) => {
        const session = `s-${++n}`;
        sent.push({ staffId, text });
        busyBy.set(session, staffId);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, staffId) => [...busyBy.values()].includes(staffId),
    });
    const [a, w] = [
      (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1' }))!,
      (await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false }))!,
    ];
    await svc.start('p', a.id); // Ana, s-1
    expect(await svc.update('p', w.id, { status: 'todo' })).toMatchObject({ status: 'todo', staffId: 'ana-1', queuedAt: expect.any(String) });
    expect(await svc.update('p', w.id, { staffId: 'bia-2' })).toMatchObject({ status: 'doing', staffId: 'bia-2' });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ staffId: 'bia-2' });
    expect(sent[1]!.text).toContain('[Tarefa "W"]');
  });

  it('{ queued: false } junto de Aguardar → a fazer: fica em a fazer, fora da fila, sem começar', async () => {
    const { svc, sent } = parked('aguardar-12');
    const w = (await svc.create('p', { acceptance: '1. ok', title: 'W', staffId: 'ana-1', start: false }))!;
    expect(await svc.update('p', w.id, { status: 'todo', queued: false })).toMatchObject({ status: 'todo', staffId: 'ana-1' });
    expect((await svc.list('p'))![0]!.queuedAt ?? null).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('gestor como revisor (tarefa que ele passou)', () => {
  /** Giovana pede a Luana: sem `reviewerId` no pedido, Giovana revisa (conversa nova dela). `failReview`: a revisão não começa. */
  async function selfFlow(dirName: string, opts: { failReview?: boolean } = {}) {
    const dir = path.join(root, dirName);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' } }));
    const sent: Array<{ staffId: string; text: string; session: string }> = [];
    const notified: Array<{ staffId: string; text: string; sessionId: string | null | undefined }> = [];
    const texts = new Map<string, string>();
    let n = 0;
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'lu-1': { id: 'lu-1', name: 'Luana', role: 'Front-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', role: 'Revisor', autonomy: 'manual', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => {
        if (opts.failReview && staffId === 'gio-1') throw new Error('sem conversa');
        const session = `s-${++n}`;
        sent.push({ staffId, text, session });
        return session;
      },
      branchFor: async () => null,
      notify: async (_p, staffId, text, sessionId) => void notified.push({ staffId, text, sessionId }),
      lastText: (sid) => texts.get(sid) ?? 'Pronto.',
      requesterSession: (_p, staffId) => (staffId === 'gio-1' ? 's-gio' : null),
      runTests: async (_c, command) => ({ command, ok: true, output: '', ms: 2000, at: '2026-11-09T12:00:00Z' }),
      sendTo: async (_p, sessionId) => sessionId,
    });
    const make = async (title: string) => (await svc.create('p', { acceptance: '1. ok', title, staffId: 'lu-1' }, 'gio-1'))!;
    const current = async () => (await svc.list('p'))![0]!;
    return { svc, sent, notified, texts, make, current };
  }

  it('create: sem reviewerId no pedido, o gestor revisa; reviewerId mandado (null inclusive) vale; gestor = executor não revisa', async () => {
    const { svc } = await selfFlow('self-create');
    expect(await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'lu-1' }, 'gio-1')).toMatchObject({ reviewerId: 'gio-1' });
    expect(await svc.create('p', { acceptance: '1. ok', title: 'B', staffId: 'lu-1', reviewerId: null }, 'gio-1')).toMatchObject({ reviewerId: null });
    expect(await svc.create('p', { acceptance: '1. ok', title: 'C', staffId: 'lu-1', reviewerId: 'rev-1' }, 'gio-1')).toMatchObject({ reviewerId: 'rev-1' });
    expect(await svc.create('p', { acceptance: '1. ok', title: 'D', staffId: 'gio-1' }, 'gio-1')).toMatchObject({ reviewerId: null });
    expect(await svc.create('p', { acceptance: '1. ok', title: 'E', staffId: 'lu-1' })).toMatchObject({ reviewerId: null });
  });

  it('na entrega não avisa o gestor; a revisão vai para a conversa nova dele, com os testes já rodados', async () => {
    const { svc, sent, notified, make, current } = await selfFlow('self-entrega');
    const t = await make('Botão');
    expect(t).toMatchObject({ requestedBy: 'gio-1', reviewerId: 'gio-1' });
    await svc.start('p', t.id); // s-1 (Luana)
    // O arquivo que ela alterou: as provas da entrega rodam os testes relacionados a ele.
    const dir = path.join(root, 'self-entrega');
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'botao.ts'), 'export {};\n');
    const file = path.join(dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    all.find((x) => x.id === t.id)!.changedFiles = ['src/botao.ts'];
    await fs.writeFile(file, JSON.stringify(all));
    await svc.onTurnDone('s-1');
    expect(notified).toEqual([]);
    expect(sent.at(-1)).toMatchObject({ staffId: 'gio-1', session: 's-2' });
    expect(sent.at(-1)!.text).toContain('(`npx vitest related src/botao.ts --run --passWithNoTests --maxWorkers=2`, código de saída 0, 2 s)');
    expect(await current()).toMatchObject({ status: 'review', tests: { ok: true }, review: { staffId: 'gio-1', sessionId: 's-2' } });
  });

  it('aprovada na revisão dele: ele é avisado na conversa em que pediu, com título e id', async () => {
    const { svc, notified, texts, make } = await selfFlow('self-aprova');
    const t = await make('Formulário');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // s-2: revisão dela
    texts.set('s-2', 'APROVADO\n\nok');
    await svc.onTurnDone('s-2');
    expect((await svc.list('p'))![0]!.status).toBe('done');
    expect(notified).toEqual([{ staffId: 'gio-1', sessionId: 's-gio', text: `[MyCo] Tarefa “Formulário” (id ${t.id}): aprovada na sua revisão, foi para pronto.` }]);
  });

  it('reprovada: não avisa o gestor; o ajuste volta para a conversa da Luana e a próxima rodada é pedida sozinha', async () => {
    const { svc, notified, texts, make, current } = await selfFlow('self-reprova');
    const t = await make('Tabela');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // s-2
    texts.set('s-2', 'REPROVADO\n\ntabela.tsx:3 falta o aria-label' + BLOCK);
    await svc.onTurnDone('s-2');
    expect(notified).toEqual([]);
    expect(await current()).toMatchObject({ status: 'doing' });
    await svc.onTurnDone('s-1'); // ajustou: a rodada 2 é pedida à Giovana (s-3)
    expect(await current()).toMatchObject({ status: 'review', reviewRounds: 2, review: { sessionId: 's-3' } });
    expect(notified).toEqual([]);
  });

  it('no limite de revisões, o que sobrou é decisão dele (quem pediu): o pedido de decisão vai à conversa em que pediu, com os três caminhos', async () => {
    const { svc, notified, texts, make } = await selfFlow('self-limite');
    const t = await make('Relatório');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // rodada 1 (s-2)
    for (const s of ['s-2', 's-3', 's-4']) {
      texts.set(s, 'REPROVADO\n\najuste' + BLOCK);
      await svc.onTurnDone(s); // reprovou: volta para fazendo
      await svc.onTurnDone('s-1'); // ajustou e terminou: a rodada 3 (s-4) é a última
    }
    expect(notified).toEqual([{ staffId: 'gio-1', sessionId: 's-gio', text: expect.stringContaining(`(id \`${t.id}\`) usou as ${AUTO_REVIEW_ROUNDS} revisões automáticas`) }]);
    expect(notified[0]!.text).toContain(`/tasks/${t.id}/review-limit`);
    for (const decision of ['accept', 'reopen', 'cancel']) expect(notified[0]!.text).toContain(`"decision": "${decision}"`);
  });

  /** Entrega a tarefa em `work` (conversa da Luana) e aprova na revisão dele (`review`). */
  async function approveFlow(f: Awaited<ReturnType<typeof selfFlow>>, id: string, work: string, review: string) {
    await f.svc.start('p', id);
    await f.svc.onTurnDone(work);
    f.texts.set(review, 'APROVADO\n\nok');
    await f.svc.onTurnDone(review);
  }
  const byId = async (f: Awaited<ReturnType<typeof selfFlow>>, id: string) => (await f.svc.list('p'))!.find((t) => t.id === id)!;

  describe('aprovadas agrupadas (aviso só quando o gestor fecha tudo que pediu)', () => {
    it('com outra tarefa dele aberta, a aprovação não avisa: fica retida', async () => {
      const f = await selfFlow('self-retem');
      const a = await f.make('A');
      await f.make('B'); // Aguardar: aberta
      f.texts.set('s-1', 'Fiz o A.\nDetalhe.');
      await approveFlow(f, a.id, 's-1', 's-2');
      expect(f.notified).toEqual([]);
      expect(await byId(f, a.id)).toMatchObject({ status: 'done', outcomeHeld: true });
    });

    it('a última a fechar manda UMA mensagem com o desfecho dela e a lista das retidas, e limpa as marcas', async () => {
      const f = await selfFlow('self-despeja');
      const a = await f.make('A');
      const b = await f.make('B');
      f.texts.set('s-1', 'Fiz o A.\nDetalhe.');
      await approveFlow(f, a.id, 's-1', 's-2');
      await approveFlow(f, b.id, 's-3', 's-4');
      expect(f.notified).toHaveLength(1);
      const msg = f.notified[0]!;
      expect(msg).toMatchObject({ staffId: 'gio-1', sessionId: 's-gio' });
      expect(msg.text).toContain(`Tarefa “B” (id ${b.id}): aprovada na sua revisão, foi para pronto.`);
      expect(msg.text).toContain(`- “A” (id ${a.id}): “aprovada por Giovana; Fiz o A.”`);
      expect(msg.text).not.toContain(`“B” (id ${b.id}): aprovada por`);
      expect((await f.svc.list('p').then((l) => l!)).some((t) => t.outcomeHeld)).toBe(false);
    });

    it('limite de revisões vai na hora e não despeja as retidas', async () => {
      const f = await selfFlow('self-limite-retida');
      const a = await f.make('A');
      const b = await f.make('B');
      await approveFlow(f, a.id, 's-1', 's-2');
      await f.svc.start('p', b.id); // s-3
      await f.svc.onTurnDone('s-3'); // rodada 1 (s-4)
      for (const s of ['s-4', 's-5', 's-6']) {
        f.texts.set(s, 'REPROVADO\n\najuste' + BLOCK);
        await f.svc.onTurnDone(s);
        await f.svc.onTurnDone('s-3');
      }
      expect(f.notified).toHaveLength(1);
      expect(f.notified[0]!.text).toContain(`usou as ${AUTO_REVIEW_ROUNDS} revisões automáticas`);
      expect(f.notified[0]!.text).not.toContain('Aprovadas antes');
      expect(await byId(f, a.id)).toMatchObject({ outcomeHeld: true });
    });

    it('reprovada: nada vai ao gestor e a retida continua retida', async () => {
      const f = await selfFlow('self-reprova-retida');
      const a = await f.make('A');
      const b = await f.make('B');
      await approveFlow(f, a.id, 's-1', 's-2');
      await f.svc.start('p', b.id); // s-3
      await f.svc.onTurnDone('s-3'); // s-4
      f.texts.set('s-4', 'REPROVADO\n\najuste' + BLOCK);
      await f.svc.onTurnDone('s-4');
      expect(f.notified).toEqual([]);
      expect(await byId(f, a.id)).toMatchObject({ outcomeHeld: true });
    });

    it('quem pediu é o usuário (sem gestor): nada muda, nem aviso nem marca', async () => {
      const f = await selfFlow('self-usuario');
      const a = (await f.svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'lu-1', reviewerId: 'rev-1' }))!;
      await f.svc.create('p', { acceptance: '1. ok', title: 'B', staffId: 'lu-1', reviewerId: 'rev-1' });
      await f.svc.start('p', a.id);
      await f.svc.onTurnDone('s-1'); // revisão do Rui (s-2)
      f.texts.set('s-2', 'APROVADO\n\nok');
      await f.svc.onTurnDone('s-2');
      expect(await byId(f, a.id)).toMatchObject({ status: 'done' });
      expect((await byId(f, a.id)).outcomeHeld).toBeUndefined();
      expect(f.notified).toEqual([]);
    });

    it('apagar a última aberta despeja as retidas', async () => {
      const f = await selfFlow('self-cancela');
      const a = await f.make('A');
      const b = await f.make('B');
      await approveFlow(f, a.id, 's-1', 's-2');
      expect(await f.svc.remove('p', b.id)).toBe(true);
      expect(f.notified).toHaveLength(1);
      expect(f.notified[0]!.text).toContain(`Tarefa “B” (id ${b.id}): foi apagada.`);
      expect(f.notified[0]!.text).toContain(`- “A” (id ${a.id}):`);
      expect((await f.svc.list('p').then((l) => l!)).some((t) => t.outcomeHeld)).toBe(false);
    });

    it('duas fechando quase juntas: uma só mensagem, sem perder a retida', async () => {
      const f = await selfFlow('self-corrida');
      const a = await f.make('A');
      const b = await f.make('B');
      const c = await f.make('C');
      await approveFlow(f, a.id, 's-1', 's-2');
      await Promise.all([f.svc.update('p', b.id, { status: 'done' }), f.svc.update('p', c.id, { status: 'done' })]);
      expect(f.notified).toHaveLength(1);
      expect(f.notified[0]!.text).toContain(`- “A” (id ${a.id}):`);
      expect((await f.svc.list('p').then((l) => l!)).some((t) => t.outcomeHeld)).toBe(false);
    });
  });

  it('revisão dele não começou: tenta de novo, e só passado o prazo ele recebe o aviso da entrega (uma vez)', async () => {
    const { svc, notified, make, current } = await selfFlow('self-falha', { failReview: true });
    const t = await make('Cabeçalho');
    await svc.start('p', t.id);
    await svc.onTurnDone('s-1');
    // A falha passa sozinha (envio): nota, retry marcado e nenhum aviso ainda.
    expect(notified).toEqual([]);
    expect((await current()).history.at(-1)?.note).toBe('revisão automática não começou: sem conversa');
    expect((await current()).reviewRetry).toMatchObject({ attempts: 1, deliveryAt: (await current()).delivery!.at });
    await svc.tick(new Date(Date.now() + 31 * 60_000));
    expect(notified).toEqual([{ staffId: 'gio-1', sessionId: 's-gio', text: expect.stringContaining('Luana entregou a tarefa “Cabeçalho”') }]);
    expect((await current()).history.at(-1)?.note).toBe('revisão automática não começou em 30 min: a tarefa fica com você');
    await svc.tick(new Date(Date.now() + 40 * 60_000));
    expect(notified).toHaveLength(1);
  });

  it('revisor diferente do gestor: a entrega avisa o gestor como antes, e a revisão vai para o revisor', async () => {
    const { svc, sent, notified } = await selfFlow('self-outro');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Lista', staffId: 'lu-1', reviewerId: 'rev-1' }, 'gio-1'))!;
    await svc.start('p', t.id);
    await svc.onTurnDone('s-1');
    expect(notified).toEqual([{ staffId: 'gio-1', sessionId: 's-gio', text: expect.stringContaining('Luana entregou a tarefa “Lista”') }]);
    expect(sent.at(-1)).toMatchObject({ staffId: 'rev-1' });
  });
});

describe('recusar o plano pelo Claudio’s Club', () => {
  /** Ana com um claude falso por conversa; o ChatManager de verdade. Os cards dela são postos em "planejando" (`planning`). Sem plano pendente, nada muda. */
  function rejectHarness(dirName: string) {
    const dir = path.join(root, dirName);
    const procs: Array<{ emit: (ev: object) => void; written: string[] }> = [];
    const idle: Array<Promise<void>> = [];
    const rejected: Array<Promise<void>> = [];
    const notified: Array<{ staffId: string; text: string; sessionId: string | null }> = [];
    let n = 0;
    const settle = async () => {
      for (let i = 0; i < 2; i++) {
        await new Promise((r) => setTimeout(r, 20));
        await Promise.all([...idle, ...rejected]);
      }
    };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const gio = { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    let svc: TaskService | null = null;
    const chats = new ChatManager({
      transcriptsDir: dir,
      usageFile: path.join(dir, 'usage.json'),
      listLive: async () => [],
      resolve: async (_p, sid) => ({ sessionId: sid ?? `s-${++n}`, cwd: '.', args: [] }),
      spawnImpl: () => {
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        const written: string[] = [];
        stdin.on('data', (c) => written.push(String(c)));
        const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 6000 + procs.length, kill: () => {} });
        procs.push({ emit: (ev) => stdout.write(JSON.stringify(ev) + '\n'), written });
        return proc as never;
      },
      onIdle: (sid, pid, staffId) => void idle.push(svc!.onIdle(sid, pid, staffId)),
      onPlanRejected: (sid) => void rejected.push(svc!.onPlanRejected(sid)),
    });
    svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : id === 'gio-1' ? gio : null),
      send: async (_p, staffId, text) => chats.send('p', null, staffId, text, 'next'),
      branchFor: async () => null,
      isWorking: (p, s, except) => chats.staffWorking(p, s, except),
      sendTo: (p, sid, s, text, images) => chats.send(p, sid, s, text, 'next', images),
      notify: async (_p, staffId, text, sessionId) => void notified.push({ staffId, text, sessionId: sessionId ?? null }),
      requesterSession: () => 's-gio',
    });
    const task = async (id: string) => (await svc!.list('p'))!.find((t) => t.id === id)!;
    /** Começa o card e o põe em "planejando", com a conversa dele já aberta. */
    const planning = async (id: string) => {
      await svc!.start('p', id);
      await putInPlanning(dir, id);
    };
    return { svc, chats, procs, notified, rejected, settle, task, planning };
  }

  it('recusa: vai para Aguardar sem executar, o gestor é avisado, a fila anda quando a conversa termina o turno', async () => {
    const { svc, chats, procs, notified, settle, task, planning } = rejectHarness('rejeita-1');
    const a = (await svc.create('p', { acceptance: '1. ok', title: 'A', description: 'refazer o login', staffId: 'ana-1' }, 'gio-1'))!;
    const b = (await svc.create('p', { acceptance: '1. ok', title: 'B', staffId: 'ana-1' }))!;
    await planning(a.id);
    expect(await task(a.id)).toMatchObject({ status: 'planning', sessionId: 's-1' });
    await svc.start('p', b.id); // fila: A ocupa o funcionário enquanto planeja
    procs[0]!.emit({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '1. Trocar a senha' } } });
    await settle();

    expect(chats.answer('s-1', 'r1', false, { reject: true, message: 'quero mudar tudo' })).toBe(true);
    await settle();
    // O texto que a conversa recebe é o fixo do servidor, não o que foi digitado.
    const denied = procs[0]!.written.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(denied.at(-1)).toMatchObject({ response: { response: { behavior: 'deny', message: PLAN_REJECTED_MESSAGE } } });
    expect(await task(a.id)).toMatchObject({ status: 'waiting' });
    expect((await task(a.id)).history.at(-1)?.note).toBe('plano recusado pelo usuário');
    expect(notified).toEqual([
      { staffId: 'gio-1', sessionId: 's-gio', text: `[MyCo] O usuário recusou o plano da tarefa “A” (id ${a.id}); ela foi para Aguardar e não será executada.` },
    ]);
    // A conversa ainda termina o turno (o "entendi"): B só começa quando ela fica livre.
    expect((await task(b.id)).status).toBe('todo');

    procs[0]!.emit({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Entendi, parei.' }] } });
    procs[0]!.emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: 'Entendi, parei.' });
    await settle();
    expect(await task(b.id)).toMatchObject({ status: 'doing', sessionId: 's-2' });
    // O fim do turno (processo e vigia) não move A para revisão nem entrega: ela segue em Aguardar.
    await svc.onTurnDone('s-1');
    await svc.onIdle('s-1', 'p', 'ana-1');
    expect(await task(a.id)).toMatchObject({ status: 'waiting' });
    expect(notified).toHaveLength(1);
    expect(chats.isWorking('s-1')).toBe(false);
  });

  it('sem plano pendente, recusar é negar normal: a mensagem digitada vai, nada muda na tarefa', async () => {
    const { svc, chats, procs, rejected, settle, task, planning } = rejectHarness('rejeita-2');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'C', staffId: 'ana-1' }))!;
    await planning(t.id); // s-1, planejando
    procs[0]!.emit({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
    await settle();
    expect(chats.answer('s-1', 'r1', false, { reject: true, message: 'agora não' })).toBe(true);
    await settle();
    const denied = procs[0]!.written.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(denied.at(-1)).toMatchObject({ response: { response: { behavior: 'deny', message: 'agora não' } } });
    expect(rejected).toHaveLength(0);
    expect(await task(t.id)).toMatchObject({ status: 'planning' });
  });

  it('pedido de permissão que não é de plano, recusado com reject, não chama a recusa de plano', async () => {
    const { svc, chats, procs, rejected, settle, task, planning } = rejectHarness('rejeita-3');
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'D', staffId: 'ana-1' }))!;
    await planning(t.id); // s-1
    procs[0]!.emit({ type: 'control_request', request_id: 'r9', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: {} } });
    await settle();
    expect(chats.answer('s-1', 'r9', false, { reject: true })).toBe(true);
    expect(rejected).toHaveLength(0);
    expect(await task(t.id)).toMatchObject({ status: 'planning' });
  });

  it('recusa sem a tarefa em planejando (já aprovada) não mexe nela', async () => {
    const dir = path.join(root, 'rejeita-4');
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const notified: string[] = [];
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => 'sess-1',
      branchFor: async () => null,
      notify: async (_p, _s, text) => void notified.push(text),
    });
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'E', staffId: 'ana-1' }))!;
    await svc.start('p', t.id); // doing
    await svc.onPlanRejected('sess-1');
    expect((await svc.list('p'))![0]).toMatchObject({ status: 'doing' });
    expect(notified).toEqual([]);
  });
});

describe('dúvida da tarefa ao gestor', () => {
  const people: Record<string, StaffProfile> = {
    'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
  };

  /** Tarefa da Ana pedida pela Giovana (sem revisor), já começada: a sessão de trabalho é `task().sessionId`. */
  async function pedida(dirName: string, perfilGestor: Partial<StaffProfile> = {}) {
    const dir = path.join(root, dirName);
    const gio = { ...people['gio-1'], ...perfilGestor } as StaffProfile; // ficha do gestor (ex.: `engine: 'codex'`)
    const sent: Array<{ staffId: string; text: string; force: boolean }> = [];
    const delivered: Array<{ sessionId: string; text: string }> = [];
    const asks = new Set<string>(); // perguntas por opções abertas na conversa de trabalho
    const answeredAsks: Array<{ sessionId: string; requestId: string; answers: Record<string, string | string[]> }> = [];
    const lastTexts: Record<string, string> = {};
    const working = new Set<string>();
    const gestor = { falha: false };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'gio-1' ? gio : people[id] ?? null),
      send: async (_p, staffId, text, force) => {
        sent.push({ staffId, text, force });
        if (staffId === 'gio-1' && gestor.falha) throw new Error('sem conversa');
        return `${staffId}-${sent.length}`;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => [...working].some((s) => s !== except),
      sendTo: async (_p, sessionId, _s, text) => {
        delivered.push({ sessionId, text });
        return sessionId;
      },
      lastText: (s) => lastTexts[s] ?? null,
      hasAsk: (_s, id) => asks.has(id),
      answerAsk: (sessionId, requestId, answers) => {
        if (!asks.has(requestId)) return false;
        asks.delete(requestId);
        answeredAsks.push({ sessionId, requestId, answers });
        return true;
      },
      apiUrl: 'http://127.0.0.1:4848',
      sandboxApiUrl: 'http://127.0.0.2:4848',
    });
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Relatório', description: 'Exportar CSV', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await svc.start('p', t.id);
    const task = async () => (await svc.list('p'))![0]!;
    return { svc, sent, delivered, asks, answeredAsks, lastTexts, working, gestor, task };
  }

  it('onAsk leva a pergunta com opções ao gestor, numa conversa nova dele; a tarefa segue', async () => {
    const h = await pedida('d-ask');
    const antes = await h.task();
    h.asks.add('req-1');
    expect(await h.svc.onAsk(antes.sessionId!, 'req-1', [{ question: 'Qual banco?', options: ['Postgres', 'MySQL'] }])).toBe(true);

    const msg = h.sent.at(-1)!;
    expect(msg).toMatchObject({ staffId: 'gio-1', force: false });
    expect(msg.text).toContain('Qual banco?');
    expect(msg.text).toContain('Postgres | MySQL');
    expect(msg.text).toContain(`POST http://127.0.0.1:4848/api/projects/p/tasks/${antes.id}/answer`);
    expect(msg.text).toContain('{"questionId": "req-1", "answers": {"<pergunta>": "<opção, ou o texto/número da pergunta livre>"}}');
    expect(msg.text).toContain('"escalate": true');

    const depois = await h.task();
    expect(depois).toMatchObject({ status: 'doing', questionCount: 1, question: { id: 'req-1', source: 'ask', status: 'open', managerSession: expect.stringMatching(/^gio-1-/) } });
    // A conversa do gestor não é da tarefa: a resposta dele ao fim do turno não muda nada.
    await h.svc.onTurnDone(depois.question!.managerSession!);
    expect(await h.task()).toMatchObject({ status: 'doing', question: { status: 'open' } });
  });

  it('a 4ª dúvida não vai ao gestor: fica escalada, com você', async () => {
    const h = await pedida('d-limite');
    const work = (await h.task()).sessionId!;
    for (const id of ['req-1', 'req-2', 'req-3']) {
      h.asks.add(id);
      expect(await h.svc.onAsk(work, id, [{ question: id, options: ['sim', 'não'] }])).toBe(true);
      const t = await h.task();
      await h.svc.answerQuestion('p', t.id, { staffId: 'gio-1', sessionId: t.question!.managerSession! }, { questionId: id, answers: { [id]: 'sim' } });
    }
    const enviados = h.sent.length;
    h.asks.add('req-4');
    expect(await h.svc.onAsk(work, 'req-4', [{ question: 'Quarta?', options: ['a'] }])).toBe(false);
    expect(h.sent.length).toBe(enviados);
    expect(await h.task()).toMatchObject({ questionCount: 3, question: { id: 'req-4', status: 'escalated' } });
  });

  it('se o envio ao gestor falha (motivo que passa), a dúvida segue aberta com retry marcado; a contagem só sobe quando chega', async () => {
    const h = await pedida('d-falha');
    const work = (await h.task()).sessionId!;
    h.gestor.falha = true;
    h.asks.add('req-1');
    expect(await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a'] }])).toBe(false);
    const t = await h.task();
    expect(t).toMatchObject({ question: { id: 'req-1', status: 'open', pending: { attempts: 1 } } });
    expect(t.questionCount ?? 0).toBe(0);
    expect(t.question!.managerSession).toBeUndefined();
  });

  it('answerQuestion: quem não pediu, ou fala de outra conversa, leva 403; id errado, 400', async () => {
    const h = await pedida('d-403');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a', 'b'] }]);
    const t = await h.task();
    const body = { questionId: 'req-1', answers: { 'Qual?': 'a' } };
    await expect(h.svc.answerQuestion('p', t.id, null, body)).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(h.svc.answerQuestion('p', t.id, { staffId: 'ana-1', sessionId: t.question!.managerSession! }, body)).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(h.svc.answerQuestion('p', t.id, { staffId: 'gio-1', sessionId: 'outra' }, body)).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(h.svc.answerQuestion('p', t.id, { staffId: 'gio-1', sessionId: t.question!.managerSession! }, { ...body, questionId: 'outra' })).rejects.toThrow('não há essa dúvida');
    expect(h.answeredAsks).toEqual([]);
  });

  it('answerQuestion numa pergunta por opções chama answerAsk e fecha como resposta do gestor', async () => {
    const h = await pedida('d-ok-ask');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a', 'b'] }]);
    const t = await h.task();
    const answers = { 'Qual?': 'a' };
    const out = await h.svc.answerQuestion('p', t.id, { staffId: 'gio-1', sessionId: t.question!.managerSession! }, { questionId: 'req-1', answers });
    expect(h.answeredAsks).toEqual([{ sessionId: work, requestId: 'req-1', answers }]);
    expect(out?.question).toMatchObject({ status: 'answered', answeredBy: 'manager', answer: 'Qual?: a' });
  });

  it('pergunta por opções que já não está aberta na conversa: 409', async () => {
    const h = await pedida('d-409');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a'] }]);
    const t = await h.task();
    h.asks.delete('req-1'); // sumiu da conversa (já respondida ali, ou o processo caiu)
    await expect(
      h.svc.answerQuestion('p', t.id, { staffId: 'gio-1', sessionId: t.question!.managerSession! }, { questionId: 'req-1', answers: { 'Qual?': 'a' } }),
    ).rejects.toBeInstanceOf(TaskConflictError);
  });

  it('dúvida escrita: a resposta do gestor vai ao funcionário como mensagem', async () => {
    const h = await pedida('d-texto');
    const before = await h.task();
    const work = before.sessionId!;
    h.lastTexts[work] = 'Até aqui ok.\nDÚVIDA: devo mexer no SPEC?';
    await h.svc.onTurnDone(work);
    const q = (await h.task()).question!;
    expect(q).toMatchObject({ source: 'text', status: 'open', text: 'DÚVIDA: devo mexer no SPEC?' });

    const out = await h.svc.answerQuestion('p', before.id, { staffId: 'gio-1', sessionId: q.managerSession! }, { questionId: q.id, text: 'Não, só o código.' });
    expect(h.delivered).toEqual([{ sessionId: work, text: 'Resposta de Giovana à sua dúvida: Não, só o código.' }]);
    expect(out?.question).toMatchObject({ status: 'answered', answeredBy: 'manager' });
  });

  it('escalate: a dúvida passa para você, e nada vai à conversa do funcionário', async () => {
    const h = await pedida('d-escala');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Apagar a base?', options: ['sim', 'não'] }]);
    const t = await h.task();
    const out = await h.svc.answerQuestion('p', t.id, { staffId: 'gio-1', sessionId: t.question!.managerSession! }, { questionId: 'req-1', escalate: true });
    expect(out?.question).toMatchObject({ status: 'escalated' });
    expect(h.answeredAsks).toEqual([]);
    expect(h.delivered).toEqual([]);
  });

  it('respondida pelo usuário no chat: o gestor que tentar depois leva 409 com o resumo', async () => {
    const h = await pedida('d-usuario');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a'] }]);
    const t = await h.task();
    await h.svc.onAskAnswered(work, 'req-1', 'user', 'Postgres');
    const fechada = (await h.task()).question!;
    expect(fechada).toMatchObject({ status: 'answered', answeredBy: 'user', answer: 'Postgres' });

    // Repetida (ou de outro lado), não muda nada.
    await h.svc.onAskAnswered(work, 'req-1', 'manager', 'MySQL');
    expect((await h.task()).question).toMatchObject({ answeredBy: 'user', answer: 'Postgres', answeredAt: fechada.answeredAt });

    const body = { questionId: 'req-1', answers: { 'Qual?': 'a' } };
    const gestor = { staffId: 'gio-1', sessionId: t.question!.managerSession! };
    await expect(h.svc.answerQuestion('p', t.id, gestor, body)).rejects.toBeInstanceOf(TaskConflictError);
    await expect(h.svc.answerQuestion('p', t.id, gestor, body)).rejects.toThrow('o usuário já respondeu: Postgres');
    expect(h.answeredAsks).toEqual([]);
  });

  it('DÚVIDA: no fim do turno segura a entrega; o turno seguinte sem marcador fecha a dúvida e entrega', async () => {
    const h = await pedida('d-segura');
    const work = (await h.task()).sessionId!;
    h.lastTexts[work] = '**Dúvida:** o endpoint é público?\nAté lá, sigo.';
    await h.svc.onTurnDone(work);
    await h.svc.onTurnDone(work); // o mesmo turno de novo: não abre outra dúvida
    expect(await h.task()).toMatchObject({ status: 'doing', questionCount: 1, question: { source: 'text', status: 'open' } });
    expect((await h.task()).question!.text).toBe('**Dúvida:** o endpoint é público?\nAté lá, sigo.');

    h.lastTexts[work] = 'Segui com o SPEC.';
    await h.svc.onTurnDone(work);
    expect(await h.task()).toMatchObject({ status: 'review', question: { status: 'answered', answeredBy: 'user' } });
  });

  it('tarefa com dúvida ao gestor não é órfã: a conversa parada de propósito não é retomada', async () => {
    const h = await pedida('d-orfa');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a'] }]);
    await h.svc.tick(new Date(Date.now() + 5 * 60_000)); // passou do ORPHAN_MS, mas não do prazo da dúvida
    expect(h.delivered).toEqual([]);
    const t = await h.task();
    expect(t).toMatchObject({ status: 'doing', question: { status: 'open' } });
    expect(t.resumedAt).toBeFalsy();
  });

  it('dúvida sem resposta do gestor em 30 min escala para você; a demora não conta como resposta', async () => {
    const h = await pedida('d-prazo');
    const work = (await h.task()).sessionId!;
    h.asks.add('req-1');
    await h.svc.onAsk(work, 'req-1', [{ question: 'Qual?', options: ['a'] }]);
    await h.svc.tick(new Date(Date.now() + 16 * 60_000));
    expect((await h.task()).question).toMatchObject({ status: 'open' }); // 15 min não é mais o prazo
    await h.svc.tick(new Date(Date.now() + 31 * 60_000));
    const t = await h.task();
    expect(t.question).toMatchObject({ status: 'escalated', escalatedAt: expect.any(String) });
    expect(t.question!.answeredBy).toBeUndefined();
    expect(t.history.at(-1)?.note).toBe('dúvida sem resposta do gestor no prazo: vai para você');
    expect(h.delivered).toEqual([]);
  });

  it('no reinício, a pergunta por opções que ficou aberta vira dúvida escrita; a resposta do gestor chega como mensagem', async () => {
    const dir = path.join(root, 'd-reinicio');
    await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
    const antes = new Date(Date.now() - 60_000).toISOString();
    const tarefa = {
      id: 't-old', title: 'Antiga', description: '', status: 'doing', staffId: 'ana-1', sessionId: 'ana-sess', plan: null, branch: null, pr: null,
      createdAt: antes, updatedAt: antes, history: [], requestedBy: 'gio-1', requestedSession: 'gio-s', questionCount: 1,
      question: { id: 'req-old', source: 'ask', questions: [{ question: 'Qual?', options: ['a'] }], status: 'open', askedAt: antes, managerSession: 'gio-old' },
    };
    await fs.writeFile(path.join(dir, '.myco', 'tasks.json'), JSON.stringify([tarefa]));
    const delivered: Array<{ sessionId: string; text: string }> = [];
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => 'nova',
      branchFor: async () => null,
      sendTo: async (_p, sessionId, _s, text) => {
        delivered.push({ sessionId, text });
        return sessionId;
      },
      hasAsk: () => false,
      apiUrl: 'http://127.0.0.1:4848',
    });
    const t = (await svc.list('p'))![0]!;
    expect(t.question).toMatchObject({ id: 'req-old', source: 'text', status: 'open' });
    expect(t.history.at(-1)?.note).toBe('dúvida de antes do reinício: a resposta do gestor chega como mensagem');

    await expect(
      svc.answerQuestion('p', 't-old', { staffId: 'gio-1', sessionId: 'gio-old' }, { questionId: 'req-old', text: 'Use a' }),
    ).resolves.toMatchObject({ question: { status: 'answered', answeredBy: 'manager' } });
    expect(delivered).toEqual([{ sessionId: 'ana-sess', text: 'Resposta de Giovana à sua dúvida: Use a' }]);
  });

  it('a URL da dúvida segue o motor da ficha do gestor: Codex, a da sandbox; Claude, a da API local', async () => {
    const codex = await pedida('d-url-codex', { engine: 'codex' });
    codex.asks.add('req-1');
    await codex.svc.onAsk((await codex.task()).sessionId!, 'req-1', [{ question: 'Qual?', options: ['a'] }]);
    expect(codex.sent.at(-1)!.text).toContain('POST http://127.0.0.2:4848/api/projects/p/tasks/');
    expect(codex.sent.at(-1)!.text).not.toContain('127.0.0.1');

    const claude = await pedida('d-url-claude');
    claude.asks.add('req-1');
    await claude.svc.onAsk((await claude.task()).sessionId!, 'req-1', [{ question: 'Qual?', options: ['a'] }]);
    expect(claude.sent.at(-1)!.text).toContain('POST http://127.0.0.1:4848/api/projects/p/tasks/');
    expect(claude.sent.at(-1)!.text).not.toContain('127.0.0.2');
  });
});

describe('conversas da tarefa (sessions) e retrabalho (reworkRounds)', () => {
  /** Ana faz, Rui revisa, Giovana pede (`requestedBy`). `limit`: o motor que está no limite agora; `ana.fallback`: o secundário dela. */
  function flow(dirName: string, opts: { ana?: Partial<StaffProfile>; limit?: 'claude' | 'codex'; fixedReviewSession?: string; gestorEngine?: 'claude' | 'codex' } = {}) {
    const dir = path.join(root, dirName);
    const texts = new Map<string, string>();
    let n = 0;
    const people: Record<string, StaffProfile> = {
      'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false, engine: opts.gestorEngine } as StaffProfile,
      'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false, ...opts.ana } as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', role: 'Revisor', autonomy: 'manual', worktree: false } as StaffProfile,
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId) => {
        if (staffId === 'rev-1' && opts.fixedReviewSession) return opts.fixedReviewSession;
        return `s-${++n}`;
      },
      branchFor: async () => null,
      apiUrl: 'http://127.0.0.1:4848',
      sandboxApiUrl: 'http://127.0.0.2:4848',
      lastText: (sid) => texts.get(sid) ?? null,
      sendTo: async (_p, sessionId) => sessionId,
      readLimit: async (engine) => (opts.limit === engine ? { resetsAt: Date.now() + 120 * 60_000, window: 'five_hour' } : null),
    });
    const make = async (title: string, reviewerId: string | null = 'rev-1', requestedBy?: string) =>
      (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1', reviewerId }, requestedBy ?? null, requestedBy ? 'gio-s' : undefined))!;
    const current = async () => (await svc.list('p'))![0]!;
    const sessions = async () => ((await current()).sessions ?? []).map(({ id, role, staffId, engine }) => ({ id, role, staffId, engine }));
    return { svc, texts, make, current, sessions };
  }

  it('a partida registra a conversa de trabalho; começar no limite abre no secundário, e essa conversa também fica registrada', async () => {
    const { svc, make, current, sessions } = flow('ss-partida', { ana: { fallback: { engine: 'codex', model: 'gpt-5' } }, limit: 'claude' });
    const t = await make('Tabela');
    await svc.start('p', t.id);
    expect(await sessions()).toEqual([{ id: 's-1', role: 'work', staffId: 'ana-1', engine: 'codex' }]);
    expect(await current()).toMatchObject({ sessionId: 's-1', fallback: { engine: 'codex' } });
  });

  it('troca de motor no meio do turno: a conversa antiga e a nova ficam na lista, cada uma com o motor dela', async () => {
    const { svc, make, current, sessions } = flow('ss-meio', { ana: { fallback: { engine: 'codex', model: 'gpt-5' } } });
    const t = await make('Filtro');
    await svc.start('p', t.id); // s-1 (Claude)
    await svc.onLimit({ sessionId: 's-1', engine: 'claude', hit: { resetsAt: Date.now() + 120 * 60_000, window: 'five_hour' } }); // s-2 (Codex)
    expect(await sessions()).toEqual([
      { id: 's-1', role: 'work', staffId: 'ana-1', engine: 'claude' },
      { id: 's-2', role: 'work', staffId: 'ana-1', engine: 'codex' },
    ]);
    expect(await current()).toMatchObject({ sessionId: 's-2' });
  });

  it('revisão automática entra na lista; a reprovação manda o ajuste para a conversa de trabalho, sem repetir nela', async () => {
    const { svc, texts, make, sessions } = flow('ss-revisao');
    const t = await make('Botão');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // entregue: o Rui revisa sozinho (s-2)
    expect(await sessions()).toEqual([
      { id: 's-1', role: 'work', staffId: 'ana-1', engine: 'claude' },
      { id: 's-2', role: 'review', staffId: 'rev-1', engine: 'claude' },
    ]);
    texts.set('s-2', 'REPROVADO\n\nbotao.tsx:12 falta o aria-label' + BLOCK);
    await svc.onTurnDone('s-2'); // reprovou: o ajuste volta para s-1 (retomada, não é conversa nova)
    await svc.onTurnDone('s-1'); // ajustou: revisão de novo (s-3)
    expect((await sessions()).map((s) => s.id)).toEqual(['s-1', 's-2', 's-3']);
  });

  it('dúvida ao gestor: a conversa nova dele entra na lista com o papel de dúvida e o motor dele', async () => {
    const { svc, make, sessions } = flow('ss-duvida', { gestorEngine: 'codex' });
    const t = await make('Relatório', null, 'gio-1');
    await svc.start('p', t.id); // s-1
    expect(await svc.onAsk('s-1', 'req-1', [{ question: 'Qual banco?', options: ['Postgres', 'MySQL'] }])).toBe(true); // s-2 (gestor)
    expect(await sessions()).toEqual([
      { id: 's-1', role: 'work', staffId: 'ana-1', engine: 'claude' },
      { id: 's-2', role: 'question', staffId: 'gio-1', engine: 'codex' },
    ]);
  });

  it('a mesma conversa não entra duas vezes', async () => {
    const { svc, make, sessions } = flow('ss-dup', { fixedReviewSession: 'rev-fixa' });
    const t = await make('Duplicada');
    await svc.start('p', t.id); // s-1
    await svc.requestReview('p', t.id, 'rev-1'); // rev-fixa
    await svc.requestReview('p', t.id, 'rev-1'); // rev-fixa de novo: não repete
    expect((await sessions()).map((s) => s.id)).toEqual(['s-1', 'rev-fixa']);
  });

  it('passando de 50 conversas, sai a mais antiga', async () => {
    const { svc, make, sessions } = flow('ss-limite');
    const t = await make('Longa');
    await svc.start('p', t.id); // s-1
    for (let i = 0; i < 52; i++) await svc.requestReview('p', t.id, 'rev-1'); // s-2 a s-53, uma conversa nova a cada pedido
    const list = await sessions();
    expect(list).toHaveLength(50);
    expect(list[0]!.id).toBe('s-4'); // s-1, s-2 e s-3 saíram
    expect(list.at(-1)!.id).toBe('s-53');
  }, 20_000);

  it('reworkRounds conta cada reprovação automática; a aprovação não conta', async () => {
    const { svc, texts, make, current } = flow('ss-rw-auto');
    const t = await make('Exportar');
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // revisão automática: s-2
    texts.set('s-2', 'REPROVADO\n\nfalta o teste' + BLOCK);
    await svc.onTurnDone('s-2'); // 1ª reprovação
    expect(await current()).toMatchObject({ status: 'doing', reworkRounds: 1, reviewRounds: 1 });
    await svc.onTurnDone('s-1'); // ajustou: revisão 2 (s-3)
    texts.set('s-3', 'APROVADO\n\nok');
    await svc.onTurnDone('s-3');
    expect(await current()).toMatchObject({ status: 'done', reworkRounds: 1, reviewRounds: 2 });
  });

  it('reworkRounds conta a reprovação manual: revisão que você delegou (assign) e que foi reprovada', async () => {
    const { svc, texts, make, current } = flow('ss-rw-manual');
    const t = await make('Relatório', null); // sem revisão automática
    await svc.start('p', t.id); // s-1
    await svc.onTurnDone('s-1'); // entregue: em revisão, sem revisor
    await svc.requestReview('p', t.id, 'rev-1', false, { assign: true }); // s-2, delegada à mão
    texts.set('s-2', 'REPROVADO\n\nfalta o teste da paginação' + BLOCK);
    await svc.onTurnDone('s-2');
    const back = await current();
    expect(back).toMatchObject({ status: 'doing', reworkRounds: 1 });
    expect(back.reviewRounds).toBeUndefined(); // não foi automática
  });
});

describe('dependências entre tarefas (bloqueada por)', () => {
  /** Ana, uma conversa por vez. `gate()`: quantas partidas automáticas a fila pediu ao gate de recursos. */
  function depsService(dirName: string) {
    const dir = path.join(root, dirName);
    const sent: Array<{ text: string; session: string }> = [];
    const working = new Set<string>();
    let gate = 0;
    let n = 0;
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async (_p, _staffId, text) => {
        const session = `s-${++n}`;
        sent.push({ text, session });
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _staffId, except) => [...working].some((s) => s !== except),
      sendTo: async (_p, sessionId) => {
        working.add(sessionId);
        return sessionId;
      },
      resourceGate: async () => {
        gate++;
        return { ok: true, release: () => {} };
      },
    });
    // O turno acabou: o processo avisa (onIdle) e o vigia também (onTurnDone), como nos outros blocos de fila.
    const finish = async (session: string) => {
      working.delete(session);
      await svc.onIdle(session, 'p', 'ana-1');
      await svc.onTurnDone(session);
    };
    const make = async (title: string, blockedBy?: string[]) => (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1', ...(blockedBy && { blockedBy }) }))!;
    const list = async () => (await svc.list('p'))!;
    const titled = async () => Object.fromEntries((await list()).map((t) => [t.title, t]));
    return { svc, sent, finish, make, list, titled, gate: () => gate };
  }

  it('ciclo, dependência inexistente e a própria tarefa são recusados, e a recusa não grava nada', async () => {
    const { svc, make, list } = depsService('dep-ciclo');
    const a = await make('A');
    const b = await make('B', [a.id]);
    await expect(svc.update('p', a.id, { blockedBy: [b.id] })).rejects.toThrow(/ciclo de dependências/);
    await expect(svc.update('p', a.id, { blockedBy: [a.id] })).rejects.toThrow(/não pode depender dela mesma/);
    await expect(make('C', ['t-nope1'])).rejects.toThrow(/não encontrada neste projeto/);
    await expect(svc.create('p', { acceptance: '1. ok', title: 'D', staffId: 'ana-1', blockedBy: ['t-a', 't-a'] })).rejects.toThrow(/mais de uma vez/);
    expect((await list()).map((t) => [t.title, t.blockedBy])).toEqual([
      ['A', undefined],
      ['B', [a.id]],
    ]);
  });

  it('a fila pula a tarefa bloqueada e começa a seguinte desbloqueada', async () => {
    const { svc, sent, finish, make, titled } = depsService('dep-fila');
    const a = await make('A');
    const d = await make('D'); // dependência ainda a fazer
    const x = await make('X', [d.id]);
    const b = await make('B');
    expect((await svc.start('p', a.id))!.status).toBe('doing'); // s-1
    // X é começada enquanto A ocupa Ana: fica na fila, bloqueada por D.
    expect(await svc.start('p', x.id)).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    await svc.start('p', b.id); // na fila, depois de X
    await finish('s-1'); // A vai para revisão e a fila anda
    expect(sent.at(-1)!.text).toContain('[Tarefa "B"]');
    expect(await titled()).toMatchObject({ A: { status: 'review' }, B: { status: 'doing' }, X: { status: 'todo', queuedAt: expect.any(String) } });
    expect((await svc.list('p'))!.find((t) => t.id === x.id)!.history.some((h) => h.note?.startsWith('esperando'))).toBe(false);
  });

  it('começar numa bloqueada não abre conversa: entra na fila com o motivo, e começa sozinha quando a dependência fica pronta', async () => {
    const { svc, sent, make, list } = depsService('dep-start');
    const d = await make('Migrar banco');
    const x = await make('Tela nova', [d.id]);
    const queued = (await svc.start('p', x.id))!;
    expect(queued).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    expect(queued.history.some((h) => h.note?.startsWith('esperando'))).toBe(false); // o motivo é calculado na leitura, não gravado
    expect(sent).toHaveLength(0);
    await svc.update('p', d.id, { status: 'done' }); // a dependência fica pronta: o dono é acordado (sem await, de propósito)
    // A partida manda a mensagem antes de gravar a tarefa como "fazendo": espera o estado final, não o envio.
    await vi.waitFor(async () => expect((await list()).find((t) => t.id === x.id)).toMatchObject({ status: 'doing', queuedAt: null, sessionId: expect.any(String) }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('[Tarefa "Tela nova"]');
  });

  it('apagar uma dependência que outra tarefa ainda espera é recusado, listando quem depende; pronta, só tira o id', async () => {
    const { svc, make, list } = depsService('dep-remove');
    const d = await make('Base');
    const x = await make('Usa a base', [d.id]);
    await expect(svc.remove('p', d.id)).rejects.toThrow(TaskConflictError);
    await expect(svc.remove('p', d.id)).rejects.toThrow(/“Usa a base”/);
    expect((await list()).map((t) => t.id)).toContain(d.id);
    // Com a dependente já pronta, apagar a dependência só tira o id dela.
    await svc.update('p', x.id, { status: 'done' });
    expect(await svc.remove('p', d.id)).toBe(true);
    expect((await list()).find((t) => t.id === x.id)!.blockedBy).toEqual([]);
  });

  it('tick não acorda quem tem na fila só tarefas bloqueadas', async () => {
    const { svc, sent, make, gate } = depsService('dep-tick');
    const d = await make('Pré-requisito');
    await svc.update('p', d.id, { queued: false }); // fora da fila de propósito: a varredura do tick não a começa
    const x = await make('Depende', [d.id]);
    await svc.start('p', x.id); // na fila, bloqueada: sem conversa
    const before = gate();
    await svc.tick();
    expect(sent).toHaveLength(0);
    expect(gate()).toBe(before); // nenhuma partida automática foi tentada
  });
});

describe('dependências: aviso ao gestor de quem espera e caixa "blocked"', () => {
  /** Ana faz as tarefas (Rui e Lia revisam; Gio é gestor e pede as dependentes). `notified`: o que vai aos gestores. */
  function warnFlow(dirName: string, opts: { autonomy?: StaffProfile['autonomy']; turnCap?: string; failNotify?: boolean } = {}) {
    const dir = path.join(root, dirName);
    const notified: Array<{ staffId: string; text: string; sessionId: string | null }> = [];
    const texts = new Map<string, string>();
    let n = 0;
    const person = (id: string, name: string, autonomy: StaffProfile['autonomy'] = 'acceptEdits') =>
      ({ id, name, autonomy, worktree: false, servers: [] }) as unknown as StaffProfile;
    const people: Record<string, StaffProfile> = {
      'ana-1': person('ana-1', 'Ana', opts.autonomy),
      'rev-1': person('rev-1', 'Rui', 'manual'),
      'rev-2': person('rev-2', 'Lia', 'manual'),
      'gio-1': person('gio-1', 'Gio', 'manual'),
    };
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => `s-${++n}`,
      sendTo: async (_p, sessionId) => sessionId,
      branchFor: async () => null,
      // Nenhuma conversa de funcionário está trabalhando (como em `reviewFlow`): o turno termina quando o teste manda.
      isWorking: () => false,
      lastText: (sessionId) => texts.get(sessionId) ?? null,
      turnCap: (sessionId) => (sessionId === opts.turnCap ? { kind: 'tools', limit: 5 } : null),
      notify: async (_p, staffId, text, sessionId) => {
        if (opts.failNotify) throw new Error('conversa do gestor fechada');
        notified.push({ staffId, text, sessionId: sessionId ?? null });
      },
    });
    const make = async (title: string, o: { reviewerId?: string; blockedBy?: string[]; by?: string } = {}) =>
      (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1', ...(o.reviewerId && { reviewerId: o.reviewerId }), ...(o.blockedBy && { blockedBy: o.blockedBy }) }, o.by ?? null))!;
    const list = async () => (await svc.list('p'))!;
    const byTitle = async (title: string) => (await list()).find((t) => t.title === title)!;
    // Para o que NÃO deve acontecer: o aviso não tem await (de propósito), então dá um tempo antes de conferir a ausência.
    const settle = () => new Promise((r) => setTimeout(r, 25));
    return { svc, dir, notified, texts, make, list, byTitle, settle };
  }

  it('caso 3: a bloqueadora perde o responsável (ficha apagada) → o gestor de quem espera é avisado, uma vez', async () => {
    const { svc, notified, make } = warnFlow('w-sem-resp');
    const b = await make('Base');
    await make('Tela', { blockedBy: [b.id], by: 'gio-1' });
    expect(await svc.releaseStaff('p', 'ana-1')).toBe(2);
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]).toMatchObject({ staffId: 'gio-1', sessionId: null, text: expect.stringContaining('parou: “sem responsável') });
    expect(notified[0]!.text).toContain('“Tela” (id');
  });

  it('caso 1: limite de revisões automáticas atingido → o gestor de quem espera é avisado', async () => {
    const { svc, notified, texts, make } = warnFlow('w-limite');
    const b = await make('Relatório', { reviewerId: 'rev-1' });
    await make('Dashboard', { blockedBy: [b.id], by: 'gio-1' });
    await svc.start('p', b.id); // s-1
    await svc.onTurnDone('s-1'); // entregou: o Rui revisa (s-2)
    for (const round of [1, 2, 3]) {
      texts.set(`s-${round + 1}`, `REPROVADO\n\najuste ${round}${BLOCK}`);
      await svc.onTurnDone(`s-${round + 1}`); // reprovou: volta para fazendo
      await svc.onTurnDone('s-1'); // ajustou e terminou: a rodada 3 é a última
    }
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]).toMatchObject({ staffId: 'gio-1', text: expect.stringContaining('parou: “limite de revisões automáticas atingido') });
  });

  it('limite de revisões: com a última revisão em curso não conta como empacada; encerrada sem aprovar, conta', async () => {
    const { svc, dir, texts, make, byTitle } = warnFlow('w-limite-curso');
    const b = await make('Parecer', { reviewerId: 'rev-1' });
    await make('Anexo', { blockedBy: [b.id], by: 'gio-1' });
    await svc.start('p', b.id); // s-1
    await svc.onTurnDone('s-1'); // 1ª revisão: o Rui (s-2)
    texts.set('s-2', 'REPROVADO\n\najuste' + BLOCK);
    await svc.onTurnDone('s-2'); // reprovou: volta para fazendo
    await svc.onTurnDone('s-1'); // ajustou: 2ª revisão (s-3) em curso
    texts.set('s-3', 'REPROVADO\n\nmais um ajuste' + BLOCK);
    await svc.onTurnDone('s-3'); // a 2ª revisão respondeu sem aprovar: volta para fazendo
    await svc.onTurnDone('s-1'); // ajustou: a 3ª revisão (s-4), a última, em curso; reviewRounds já é 3
    expect(await byTitle('Parecer')).toMatchObject({ status: 'review', reviewRounds: AUTO_REVIEW_ROUNDS, review: { sessionId: 's-4' } });
    expect(stuckDependencies(await readTasks(dir))).toEqual([]);
    texts.set('s-4', 'REPROVADO\n\nainda falta' + BLOCK);
    await svc.onTurnDone('s-4'); // a 3ª revisão respondeu sem aprovar: volta para fazendo
    await svc.onTurnDone('s-1'); // ajustou de novo: no limite, a tarefa fica com você
    expect(await byTitle('Parecer')).toMatchObject({ status: 'review', reviewRounds: AUTO_REVIEW_ROUNDS, review: { verdict: 'rejected' } });
    expect(stuckDependencies(await readTasks(dir)).map((s) => [s.blocker.title, s.reason])).toEqual([['Parecer', 'limite de revisões automáticas atingido: espera você decidir (aceitar com trade-off, reabrir com instrução nova ou cancelar)']]);
  });

  it('caso 2: teto de ferramentas no meio do turno → Aguardar, e o gestor de quem espera é avisado', async () => {
    const { svc, notified, make } = warnFlow('w-teto', { turnCap: 's-1' });
    const b = await make('Pesquisa');
    await make('Resumo', { blockedBy: [b.id], by: 'gio-1' });
    await svc.start('p', b.id); // s-1
    await svc.onTurnDone('s-1'); // parou no teto: vai para Aguardar, não para revisão
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]!.text).toMatch(/parou: “em Aguardar: /);
  });

  it('caso 2: plano recusado → Aguardar, e o gestor de quem espera é avisado', async () => {
    const { svc, dir, notified, make } = warnFlow('w-plano');
    const b = await make('Plano');
    await make('Depois', { blockedBy: [b.id], by: 'gio-1' });
    await svc.start('p', b.id); // s-1
    await putInPlanning(dir, b.id);
    expect((await svc.list('p'))!.find((t) => t.id === b.id)).toMatchObject({ status: 'planning' });
    await svc.onPlanRejected('s-1');
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]!.text).toContain('parou: “em Aguardar');
  });

  it('caso 4: conversa órfã que vira revisão → o gestor de quem espera é avisado', async () => {
    const { svc, notified, make } = warnFlow('w-orfa');
    const b = await make('Migração');
    await make('Painel', { blockedBy: [b.id], by: 'gio-1' });
    await svc.start('p', b.id); // s-1; nenhuma conversa trabalha (isWorking false): o processo "morreu"
    const later = (min: number) => new Date(Date.now() + min * 60_000);
    await svc.tick(later(3)); // retoma sozinha (a retomada conta como tentativa)
    await svc.tick(later(6)); // parou sem terminar de novo: vai para revisão
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]!.text).toContain('parou: “conversa parou sem terminar; está em revisão”');
  });

  it('agrupa: dois dependentes do mesmo gestor = uma mensagem só', async () => {
    const { svc, notified, make } = warnFlow('w-grupo');
    const b = await make('Base');
    await make('Um', { blockedBy: [b.id], by: 'gio-1' });
    await make('Dois', { blockedBy: [b.id], by: 'gio-1' });
    await svc.releaseStaff('p', 'ana-1');
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]!.text).toContain('“Um” (id');
    expect(notified[0]!.text).toContain('“Dois” (id');
    expect(notified[0]!.text).toContain('Estas tarefas esperam');
  });

  it('sem gestor no dependente: ninguém é avisado pelo gestor (quem vê é o dono, na caixa)', async () => {
    const { svc, notified, make, settle } = warnFlow('w-sem-gestor');
    const b = await make('Sozinha');
    await make('Órfã de gestor', { blockedBy: [b.id] });
    await svc.releaseStaff('p', 'ana-1');
    await settle();
    expect(notified).toEqual([]);
  });

  it('não repete o mesmo motivo; volta a avisar se o motivo mudar; e limpa quando a bloqueadora volta a andar', async () => {
    const { svc, notified, make, byTitle, settle } = warnFlow('w-repete');
    const b = await make('Fonte', { reviewerId: 'rev-1' });
    await make('Uso', { blockedBy: [b.id], by: 'gio-1' });
    await svc.releaseStaff('p', 'rev-1'); // perdeu o revisor: avisa
    await vi.waitFor(async () => expect((await byTitle('Fonte')).blockAlert).toBe('sem revisor'));
    expect(notified).toHaveLength(1);
    await svc.update('p', b.id, { reviewerId: 'rev-2' });
    await svc.releaseStaff('p', 'rev-2'); // mesmo motivo: não repete
    await settle();
    expect(notified).toHaveLength(1);
    await svc.releaseStaff('p', 'ana-1'); // o motivo mudou (sem responsável): avisa de novo
    await vi.waitFor(async () => expect((await byTitle('Fonte')).blockAlert).toBe('sem responsável'));
    expect(notified).toHaveLength(2);
    await svc.update('p', b.id, { status: 'doing' }); // voltou a andar: a marca sai
    expect((await byTitle('Fonte')).blockAlert ?? null).toBeNull();
  });

  it('falha do aviso não quebra a transição: a tarefa muda mesmo assim, e sem marca (a próxima tenta de novo)', async () => {
    const { svc, make, byTitle, settle } = warnFlow('w-falha', { failNotify: true });
    const b = await make('Dados');
    await make('Gráfico', { blockedBy: [b.id], by: 'gio-1' });
    expect(await svc.releaseStaff('p', 'ana-1')).toBe(2);
    await settle();
    expect(await byTitle('Dados')).toMatchObject({ staffId: null, status: 'todo' });
    expect((await byTitle('Dados')).blockAlert ?? null).toBeNull();
  });

  it('caixa "blocked": aparece com a bloqueadora empacada e o motivo; some quando ela volta a andar ou fica pronta', async () => {
    const { svc, dir, make } = warnFlow('w-caixa');
    const b = await make('Contrato');
    const d = await make('Aceite', { blockedBy: [b.id] });
    const inbox = async () =>
      stuckDependencies(await readTasks(dir)).map((s) => blockedInboxItem(s, { projectId: 'p', projectName: 'P', sessionId: '', staffId: s.task.staffId, name: 'Ana' }));
    expect(await inbox()).toEqual([]); // a fazer, com responsável: ainda não empacou
    await svc.update('p', b.id, { status: 'waiting', waitReason: 'Cliente' });
    expect(await inbox()).toEqual([
      expect.objectContaining({
        id: `blocked:${d.id}:${b.id}`,
        kind: 'blocked',
        sessionId: '',
        summary: '“Aceite” espera “Contrato”: em Aguardar: Cliente',
        blocked: { taskId: d.id, taskTitle: 'Aceite', blockerId: b.id, blockerTitle: 'Contrato', blockerStatus: 'waiting', reason: 'em Aguardar: Cliente', selfHeals: false, humanAction: 'decide' },
      }),
    ]);
    await svc.update('p', b.id, { status: 'doing' }); // voltou a andar: some
    expect(await inbox()).toEqual([]);
    await svc.update('p', b.id, { status: 'waiting', waitReason: null });
    expect(await inbox()).toHaveLength(1);
    await svc.update('p', b.id, { status: 'done' }); // pronta: some
    expect(await inbox()).toEqual([]);
  });
});

describe('rotina de tarefa (mode task)', () => {
  /** Ana, uma conversa por vez (`working`). `state.capped`: o envio recusa pelo consumo, como no limite de 5h. */
  function routineService(dirName: string) {
    const dir = path.join(root, dirName);
    const working = new Set<string>();
    const state = { capped: false, n: 0 };
    const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
      send: async () => {
        if (state.capped) throw new UsageStopError({ kind: 'five_hour', percentUsed: 91, limit: 85, resetsAt: null });
        const session = `s-${++state.n}`;
        working.add(session);
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => [...working].some((s) => s !== except),
    });
    const finish = async (session: string) => {
      working.delete(session);
      await svc.onIdle(session, 'p', 'ana-1');
      await svc.onTurnDone(session);
    };
    const list = async () => (await svc.list('p'))!;
    const task = async (id: string) => (await list()).find((t) => t.id === id)!;
    /** Uma rodada da rotina, como `runRoutineAsTask` (index.ts): cria já na fila e manda o funcionário andar a fila. */
    const fire = async (routineId: string, minute: string) => {
      const made = await svc.createFromRoutine('p', 'ana-1', { id: routineId, name: 'Revisar PRs', message: 'Revise os PRs abertos.' }, minute);
      if (made.kind === 'created') await svc.kickStaff('p', 'ana-1');
      return made;
    };
    return { svc, dir, state, finish, list, task, fire };
  }

  it('cria a tarefa com a mensagem como descrição, e começa com o gatilho routine (idemKey no registro)', async () => {
    const { dir, fire, task } = routineService('rot-1');
    const made = await fire('r1', '2026-10-26T19:00');
    expect(made.kind).toBe('created');
    expect(await task(made.task.id)).toMatchObject({
      title: 'Rotina: Revisar PRs',
      description: 'Revise os PRs abertos.',
      staffId: 'ana-1',
      routineId: 'r1',
      idemKey: 'rotina:ana-1:r1:2026-10-26T19:00',
      status: 'doing',
      sessionId: 's-1',
    });
    expect((await readRuns(dir, made.task.id)).map((e) => [e.ev, e.trigger, e.idemKey])).toEqual([['start', 'routine', 'rotina:ana-1:r1:2026-10-26T19:00']]);
  });

  it('o mesmo minuto não cria de novo (idemKey), nem depois que a tarefa ficou pronta', async () => {
    const { svc, list, fire, task } = routineService('rot-2');
    const first = await fire('r1', 'M1');
    expect((await svc.createFromRoutine('p', 'ana-1', { id: 'r1', name: 'Revisar PRs', message: 'x' }, 'M1')).kind).toBe('repeated');
    await svc.update('p', first.task.id, { status: 'done' });
    expect(await svc.createFromRoutine('p', 'ana-1', { id: 'r1', name: 'Revisar PRs', message: 'x' }, 'M1')).toMatchObject({ kind: 'repeated', task: { id: first.task.id } });
    expect(await list()).toHaveLength(1);
    expect((await task(first.task.id)).status).toBe('done');
  });

  it('com a anterior da mesma rotina ainda aberta, não cria; outra rotina da ficha cria normal', async () => {
    const { svc, list, fire } = routineService('rot-3');
    const first = await fire('r1', 'M1');
    expect(await svc.createFromRoutine('p', 'ana-1', { id: 'r1', name: 'Revisar PRs', message: 'x' }, 'M2')).toMatchObject({ kind: 'open', task: { id: first.task.id } });
    expect((await svc.createFromRoutine('p', 'ana-1', { id: 'r2', name: 'Outra', message: 'x' }, 'M2')).kind).toBe('created');
    expect(await list()).toHaveLength(2);
  });

  it('depois que a anterior fica pronta, a rotina cria outra no minuto seguinte', async () => {
    const { svc, list, fire } = routineService('rot-4');
    const first = await fire('r1', 'M1');
    await svc.update('p', first.task.id, { status: 'done' });
    expect((await fire('r1', 'M2')).kind).toBe('created');
    expect(await list()).toHaveLength(2);
  });

  it('consumo no limite: a tarefa entra na fila (a rotina não pula) e começa com routine quando o consumo baixa', async () => {
    const { dir, state, fire, task, svc } = routineService('rot-5');
    state.capped = true;
    const made = await fire('r1', 'M1');
    expect(await task(made.task.id)).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });
    state.capped = false;
    await svc.tick();
    expect(await task(made.task.id)).toMatchObject({ status: 'doing', sessionId: 's-1', queuedAt: null });
    expect((await readRuns(dir, made.task.id)).map((e) => [e.ev, e.trigger])).toEqual([['start', 'routine']]);
  });

  it('ele ocupado: a tarefa da rotina na fila começa com trigger routine (não queue) quando ele fica livre', async () => {
    const { dir, svc, finish, fire, task } = routineService('rot-6');
    const busy = (await svc.create('p', { acceptance: '1. ok', title: 'Outra', staffId: 'ana-1' }))!;
    await svc.start('p', busy.id); // s-1: Ana ocupada
    const made = await fire('r1', 'M1'); // na fila
    expect(await task(made.task.id)).toMatchObject({ status: 'todo', queuedAt: expect.any(String) });
    await finish('s-1'); // a outra vai para revisão e a fila anda
    expect(await task(made.task.id)).toMatchObject({ status: 'doing' });
    expect((await readRuns(dir, made.task.id)).map((e) => [e.ev, e.trigger])).toEqual([['start', 'routine']]);
  });

  it('nasce na fila no mesmo gravar: queda antes do kick não perde a rotina, o tick do boot a começa com routine', async () => {
    const { dir, svc, task } = routineService('rot-7');
    // Só a criação (sem o kickStaff): é o que sobra se o servidor cair logo depois de gravar.
    const made = await svc.createFromRoutine('p', 'ana-1', { id: 'r1', name: 'Revisar PRs', message: 'x' }, 'M1');
    expect(made.kind).toBe('created');
    expect(await task(made.task.id)).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String), queuedForce: false });
    expect(await readRuns(dir, made.task.id)).toEqual([]);
    await svc.tick(); // o tick do boot
    expect(await task(made.task.id)).toMatchObject({ status: 'doing', sessionId: 's-1', queuedAt: null });
    expect((await readRuns(dir, made.task.id)).map((e) => [e.ev, e.trigger])).toEqual([['start', 'routine']]);
  });
});
