import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveCaller, SANDBOX_HOST, SessionTokens } from '../server/callers';
import { gate } from '../server/gate';
import { Pairing } from '../server/pairing';
import { stuckInboxItem } from '../server/inboxItems';
import { inboxWaits, managerPlanItemIds, taskInboxItems, withInboxWait, type PendingChats } from '../server/inboxWait';
import { TaskConflictError, TaskError, TaskForbiddenError, TaskService, ownAlerts, planToManager, stuckState, wantsPlan } from '../server/tasks';
import type { Engine, StaffProfile } from '../shared/model';

// Plano não é entrega (t-bb54bc): o card que pede o plano primeiro (`Task.planFirst`, ou a descrição o pede) e termina o turno sem editar nada entregou o plano. Ele fica em "planejando"
// com o plano pendente de quem pediu (`Task.planWait`): sem revisão, sem rodada, sem reprovação. Aprovar leva o MESMO card a "fazendo" com o plano gravado; recusar devolve ao responsável
// com o motivo. Card que não pediu plano segue o fluxo de sempre (entrega, ou "sem código"). Repositórios git de verdade, nos dois motores.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-planfirst-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const PAST = '2020-01-01T00:00:00';
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: PAST, GIT_COMMITTER_DATE: PAST } }).toString();
const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, reportsTo: [], ...extra }) as StaffProfile;
const PLAN = 'Plano: 1) mexer em a.ts; 2) teste novo; riscos: nenhum.';

/** Gio (gestor) pede a Ana. Gio é o revisor por padrão (quem pede e não manda `reviewerId`): se o plano abrisse revisão, `h.sent` teria uma conversa de revisão dele. */
async function club(dirName: string, opts: { engine?: Engine } = {}) {
  const dir = path.join(root, dirName);
  await fs.mkdir(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n');
  git(dir, 'add', 'a.ts');
  git(dir, 'commit', '-q', '-m', 'base');
  const engine = opts.engine ?? 'claude';
  const people: Record<string, StaffProfile> = {
    'gio-1': profile('gio-1', 'Gio', { role: 'Orquestrador', engine }),
    'ana-1': profile('ana-1', 'Ana', { engine, reportsTo: ['gio-1'] }),
    'rui-1': profile('rui-1', 'Rui', { engine }),
    'pla-1': profile('pla-1', 'Pla', { engine: 'codex', reportsTo: ['gio-1'] }),
    // Card em "planejando" no Claude: o plano vem pelo cartão ExitPlanMode da conversa (`TaskService.onPlan`). A ficha "só planeja" saiu: `begin` põe o card deles em "planejando" pelo estado gravado.
    'cla-1': profile('cla-1', 'Cla', { engine: 'claude', reportsTo: ['gio-1'] }),
    'cla-2': profile('cla-2', 'Clo', { engine: 'claude', reportsTo: ['gio-1'] }),
  };
  const PLANNING = new Set(['pla-1', 'cla-1', 'cla-2']);
  const h = {
    sent: [] as Array<{ staffId: string; text: string; reviewOnly: boolean | undefined }>,
    delivered: [] as Array<{ sessionId: string; text: string }>,
    notified: [] as Array<{ staffId: string; text: string; sessionId: string | null | undefined }>,
    /** Os cartões ExitPlanMode pendentes (`<conversa>|<pedido>`) e as respostas que a decisão de quem pediu deu a eles. */
    cards: new Set<string>(),
    answered: [] as Array<{ sessionId: string; requestId: string; allow: boolean; message?: string; executeAs?: string }>,
    permission: {} as Record<string, { tool: string; since: string }>,
    texts: {} as Record<string, string>,
    notifyFails: false,
    n: 0,
  };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, _force, _override, reviewOnly) => {
      h.sent.push({ staffId, text, reviewOnly });
      return `${staffId}-${++h.n}`;
    },
    branchFor: async () => null,
    isWorking: () => false,
    sendTo: async (_p, sessionId, _s, text) => {
      h.delivered.push({ sessionId, text });
      return sessionId;
    },
    notify: async (_p, staffId, text, sessionId) => {
      if (h.notifyFails) throw new Error('conversa dele não abriu');
      h.notified.push({ staffId, text, sessionId });
    },
    hasPlanCard: (s, r) => h.cards.has(`${s}|${r}`),
    answerPlan: (s, r, d) => {
      if (!h.cards.delete(`${s}|${r}`)) return false;
      h.answered.push({ sessionId: s, requestId: r, ...d });
      return true;
    },
    permissionOf: (s) => h.permission[s] ?? null,
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
    lastText: (s) => h.texts[s] ?? null,
    log: () => {},
  });
  const list = async () => (await svc.list('p'))!;
  const get = async (id: string) => (await list()).find((t) => t.id === id)!;
  const tokens = new SessionTokens();
  const as = (staffId: string, session: string) => {
    const r = resolveCaller(false, tokens.issue({ staffId, projectId: 'p', sessionId: session, engine }), tokens);
    return r.ok ? r.caller : null;
  };
  /** O card de `staffId`, pedido por `by` (null = o dono pela tela), já começado; devolve a conversa de trabalho. Sem `reviewerId` no corpo, o gestor que pediu é o revisor. */
  const begin = async (extra: Record<string, unknown> = {}, by: string | null = 'gio-1', staffId = 'ana-1') => {
    const body = { title: 'Exportar CSV', description: 'Faça a exportação', acceptance: '1. ok', staffId, ...(by === null && { reviewerId: null }), ...extra };
    const t = (await svc.create('p', body, by, by ? 'gio-s' : undefined))!;
    await svc.start('p', t.id);
    if (PLANNING.has(staffId)) {
      const file = path.join(dir, '.myco', 'tasks.json');
      const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
      const mine = all.find((x) => x.id === t.id)!;
      mine.status = 'planning';
      mine.history.at(-1).status = 'planning';
      await fs.writeFile(file, JSON.stringify(all, null, 2));
    }
    return { id: t.id, work: (await get(t.id)).sessionId! };
  };
  /** O turno da conversa acaba, com a última mensagem `text`. */
  const endTurn = async (work: string, text = PLAN) => {
    h.texts[work] = text;
    await svc.onTurnDone(work);
    await svc.kickStaff('p', 'ana-1');
  };
  const edit = (work: string) => svc.onCodeEdit({ sessionId: work, projectId: 'p', staffId: 'ana-1', engine, cwd: dir, files: [path.join(dir, 'a.ts')], request: null });
  /** As conversas de revisão abertas (o `send` com `reviewOnly`). */
  const reviewsOpened = () => h.sent.filter((s) => s.reviewOnly);
  /** O token de `staffId` (o do motor do rig), para chamar a API pelo gate de verdade. */
  const tokenOf = (staffId: string, session: string, projectId = 'p') => tokens.issue({ staffId, projectId, sessionId: session, engine });
  /** O Claude em modo plano chama ExitPlanMode: o cartão fica pendente na conversa e o processo avisa o servidor (`onPlan`). Devolve se o plano foi ao gestor. */
  const card = async (work: string, requestId = 'r1', plan = PLAN) => {
    h.cards.add(`${work}|${requestId}`);
    return svc.onPlan(work, requestId, plan);
  };
  /** Os cartões pendentes como `ChatManager.attention()` os dá (a caixa lê daí). */
  const pending = (): PendingChats =>
    [...h.cards].map((c) => {
      const [sessionId, rid] = c.split('|') as [string, string];
      return { sessionId, pending: [{ kind: 'permission', id: `p:${rid}`, tool: 'ExitPlanMode', summary: 'plano pronto para aprovar', description: null, input: '', status: 'pending', at: new Date().toISOString(), plan: PLAN }] };
    }) as PendingChats;
  return { dir, h, svc, list, get, as, begin, endTurn, edit, people, reviewsOpened, tokens, tokenOf, card, pending };
}
const place = { projectId: 'p', projectName: 'Painel', sessionId: '', staffId: 'ana-1', name: 'Ana' };

describe.each<Engine>(['claude', 'codex'])('card de plano primeiro entrega o plano: %s', (engine) => {
  it('fica em "planejando" com o plano pendente do gestor: sem revisão, sem rodada, sem reprovação', async () => {
    const b = await club(`plano-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    const t = await b.get(id);
    expect(t.status).toBe('planning');
    expect(t.planWait).toMatchObject({ to: 'manager', text: PLAN });
    expect(t.planWait!.deliveredAt).toBeTruthy();
    expect(t.planWait!.notifyRetry).toBeUndefined();
    // Nada de entrega: sem revisão pedida, sem rodada, sem reprovação, sem resumo de entrega, sem passagem por "revisão".
    expect(t.review).toBeUndefined();
    expect(t.delivery).toBeUndefined();
    expect(t.reviewRounds).toBeUndefined();
    expect(t.reworkRounds).toBeUndefined();
    expect(t.rejections).toBeUndefined();
    expect(t.plan).toBeNull();
    expect(t.history.map((x) => x.status)).not.toContain('review');
    expect(b.reviewsOpened()).toEqual([]);
    expect(t.history.at(-1)).toMatchObject({ status: 'planning', note: expect.stringContaining('entregou o plano') });
    // O aviso: na conversa em que o gestor pediu, com o plano como dado dele, no endereço do motor do gestor e com os dois caminhos.
    expect(b.h.notified).toHaveLength(1);
    const n = b.h.notified[0]!;
    expect(n).toMatchObject({ staffId: 'gio-1', sessionId: 'gio-s' });
    const api = `${engine === 'codex' ? 'http://127.0.0.2:4848' : 'http://127.0.0.1:4848'}/api/projects/p`;
    expect(n.text).toContain('Ana entregou o PLANO da tarefa “Exportar CSV”');
    expect(n.text).toContain('Plano não é entrega');
    expect(n.text).toContain(PLAN);
    expect(n.text).toContain(`${api}/tasks/${id}/plan`);
    expect(n.text).toContain('{"decision": "approve"}');
    expect(n.text).toContain('{"decision": "reject", "reason": "<o que ajustar no plano>"}');
    // Quem decide é o gestor (não vai para a caixa do dono); a parada é a regra única.
    expect(ownAlerts([t])).toEqual([]);
    expect(stuckState(t)).toMatchObject({ humanAction: 'decide', selfHeals: false, reason: expect.stringContaining('plano') });
  });

  it('o plano entregue não prende o funcionário (como a Revisão): o card da fila dele começa e o plano segue esperando a decisão', async () => {
    const b = await club(`libera-${engine}`, { engine });
    const first = await b.begin({ planFirst: true, title: 'Com plano' });
    // Estava na fila antes de o plano chegar: o fim do turno do plano (que acorda a fila) já o começa.
    const queued = (await b.svc.create('p', { acceptance: '1. ok', title: 'Na fila', description: 'x', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', queued.id);
    expect((await b.get(queued.id)).sessionId).toBeNull();
    await b.endTurn(first.work);
    const started = await b.get(queued.id);
    expect(started.status).toBe('doing');
    expect(started.sessionId).toBeTruthy();
    // Um card que chega depois também começa na hora (o funcionário não está ocupado pelo plano).
    const late = (await b.svc.create('p', { acceptance: '1. ok', title: 'Depois', description: 'x', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', late.id);
    expect((await b.get(late.id)).sessionId).toBeNull(); // o da fila já ocupa: este espera a vez dele, como sempre
    // O plano segue esperando quem pediu, no mesmo card.
    const waiting = await b.get(first.id);
    expect(waiting.status).toBe('planning');
    expect(waiting.planWait).toMatchObject({ to: 'manager' });
    expect(stuckState(waiting)).toMatchObject({ humanAction: 'decide' });
  });

  it('o card chega depois do plano e começa na hora: o plano entregue não é ocupante', async () => {
    const b = await club(`livre-${engine}`, { engine });
    const first = await b.begin({ planFirst: true, title: 'Com plano' });
    await b.endTurn(first.work);
    const next = (await b.svc.create('p', { acceptance: '1. ok', title: 'Próxima', description: 'x', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', next.id);
    const t = await b.get(next.id);
    expect(t.status).toBe('doing');
    expect(t.sessionId).toBeTruthy();
    expect((await b.get(first.id)).status).toBe('planning');
  });

  it('aprovado com o funcionário livre: o card segue a "fazendo" na conversa dele, como sempre', async () => {
    const b = await club(`aprova-livre-${engine}`, { engine });
    const first = await b.begin({ planFirst: true, title: 'Com plano' });
    await b.endTurn(first.work);
    await b.svc.decidePlan('p', first.id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' });
    const t = await b.get(first.id);
    expect(t.status).toBe('doing');
    expect(b.h.delivered.filter((d) => d.sessionId === first.work).at(-1)!.text).toContain('O plano foi aprovado por Gio');
  });

  it('aprovado com o funcionário em outro card: volta à fila com a aprovação guardada e retoma na vez dele, na mesma conversa', async () => {
    const b = await club(`aprova-ocupado-${engine}`, { engine });
    const first = await b.begin({ planFirst: true, title: 'Com plano' });
    await b.endTurn(first.work);
    const other = (await b.svc.create('p', { acceptance: '1. ok', title: 'Outro card', description: 'x', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', other.id);
    const otherWork = (await b.get(other.id)).sessionId!;
    expect(otherWork).toBeTruthy();
    const out = await b.svc.decidePlan('p', first.id, b.as('gio-1', 'gio-s'), false, { decision: 'approve', note: 'Sem mexer na API.' });
    // Não volta a "fazendo" por cima do outro card (dois ocupantes): espera na fila, com o plano gravado e a decisão guardada.
    expect(out).toMatchObject({ id: first.id, status: 'todo', plan: PLAN, sessionId: first.work });
    expect(out!.planWait).toBeUndefined();
    expect(out!.queuedAt).toBeTruthy();
    expect(out!.held).toHaveLength(1);
    expect(out!.held![0]).toMatchObject({ auto: true, reason: 'espera Ana terminar “Outro card”' });
    expect(out!.held![0]!.text).toContain('O plano foi aprovado por Gio');
    expect(out!.held![0]!.text).toContain('Observação de quem aprovou: Sem mexer na API.');
    expect(out!.history.at(-1)!.note).toContain('plano aprovado por Gio; espera Ana terminar “Outro card”');
    expect(b.h.delivered.filter((d) => d.sessionId === first.work)).toEqual([]);
    expect((await b.get(other.id)).status).toBe('doing');
    // O outro card entrega: o funcionário fica livre, a aprovação vai à conversa que o card já tinha e ele volta a "fazendo".
    await b.edit(otherWork);
    await b.endTurn(otherWork, 'Feito.');
    const back = await b.get(first.id);
    expect(back).toMatchObject({ status: 'doing', plan: PLAN, sessionId: first.work });
    expect(back.held ?? []).toEqual([]);
    expect(b.h.delivered.filter((d) => d.sessionId === first.work).at(-1)!.text).toContain('O plano foi aprovado por Gio');
    expect(b.reviewsOpened().length).toBe(0);
  });

  it('recusado com o funcionário em outro card: também espera a vez dele, com o motivo guardado', async () => {
    const b = await club(`recusa-ocupado-${engine}`, { engine });
    const first = await b.begin({ planFirst: true, title: 'Com plano' });
    await b.endTurn(first.work);
    const other = (await b.svc.create('p', { acceptance: '1. ok', title: 'Outro card', description: 'x', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', other.id);
    const otherWork = (await b.get(other.id)).sessionId!;
    const out = await b.svc.decidePlan('p', first.id, b.as('gio-1', 'gio-s'), false, { decision: 'reject', reason: 'Falta a migração.' });
    expect(out).toMatchObject({ status: 'todo', plan: null });
    expect(out!.held![0]!.text).toContain('O plano foi recusado por Gio. Motivo: Falta a migração.');
    expect(b.h.delivered.filter((d) => d.sessionId === first.work)).toEqual([]);
    await b.edit(otherWork);
    await b.endTurn(otherWork, 'Feito.');
    expect(await b.get(first.id)).toMatchObject({ status: 'doing', plan: null });
    expect(b.h.delivered.filter((d) => d.sessionId === first.work).at(-1)!.text).toContain('Falta a migração.');
  });

  it('mensagem na conversa do plano com o funcionário em outro card fica guardada; enviada, o card volta a "fazendo" e o plano deixa de esperar', async () => {
    const b = await club(`mensagem-ocupado-${engine}`, { engine });
    const first = await b.begin({ planFirst: true, title: 'Com plano' });
    await b.endTurn(first.work);
    const other = (await b.svc.create('p', { acceptance: '1. ok', title: 'Outro card', description: 'x', staffId: 'ana-1', reviewerId: null }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', other.id);
    const otherWork = (await b.get(other.id)).sessionId!;
    const reason = await b.svc.hold(first.work, { text: 'Mude o plano: use a lib X.' });
    expect(reason).toContain('espera Ana terminar “Outro card”');
    expect((await b.get(first.id)).status).toBe('planning');
    await b.edit(otherWork);
    await b.endTurn(otherWork, 'Feito.');
    const t = await b.get(first.id);
    expect(t.status).toBe('doing');
    expect(t.planWait).toBeUndefined();
    expect(t.held ?? []).toEqual([]);
    expect(b.h.delivered.filter((d) => d.sessionId === first.work).at(-1)!.text).toContain('Mude o plano: use a lib X.');
  });

  it('o mesmo fim de turno duas vezes (o vigia e o processo) marca e avisa uma vez só', async () => {
    const b = await club(`duas-vezes-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    b.h.texts[work] = PLAN;
    await Promise.all([b.svc.onTurnDone(work), b.svc.onTurnDone(work)]);
    await b.svc.onTurnDone(work);
    const t = await b.get(id);
    expect(t.history.filter((x) => x.note?.includes('entregou o plano'))).toHaveLength(1);
    expect(t.status).toBe('planning');
    expect(b.h.notified).toHaveLength(1);
    expect(b.reviewsOpened()).toEqual([]);
  });

  it('a descrição pede ("Comece pelo plano... espere aprovação"), sem o campo: vale do mesmo jeito', async () => {
    const b = await club(`descricao-${engine}`, { engine });
    const { id, work } = await b.begin({ description: 'Parte do servidor.\nComece pelo plano (fase planejando) e espere aprovação antes de editar.' });
    await b.endTurn(work);
    expect((await b.get(id)).status).toBe('planning');
    expect((await b.get(id)).planWait).toBeDefined();
    expect(b.reviewsOpened()).toEqual([]);
  });

  it('projeto compartilhado (outra tarefa mexeu em arquivo): o plano continua não sendo entrega, e o mesmo card sem plano primeiro vai para revisão como antes', async () => {
    const b = await club(`compartilhado-${engine}`, { engine });
    const plan = await b.begin({ planFirst: true, title: 'Com plano' });
    const plain = await b.begin({ title: 'Sem plano' }, 'gio-1', 'rui-1');
    await new Promise((r) => setTimeout(r, 25));
    // O que esconde o "sem código": arquivo mexido no projeto depois do começo (por outra tarefa ou por shell).
    await fs.writeFile(path.join(b.dir, 'outra-tarefa.ts'), 'export const o = 1;\n');
    await b.endTurn(plan.work);
    expect((await b.get(plan.id)).status).toBe('planning');
    expect(b.reviewsOpened()).toEqual([]);
    // Controle: sem plano primeiro, o mesmo cenário entrega (a regra de antes, que não muda).
    b.h.texts[plain.work] = 'Concluí.';
    await b.svc.onTurnDone(plain.work);
    expect((await b.get(plain.id)).status).toBe('review');
    expect(b.reviewsOpened()).toHaveLength(1);
  });

  it('plano primeiro, mas o turno editou (changedFiles): é entrega, vai para revisão como sempre', async () => {
    const b = await club(`editou-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.edit(work);
    await b.endTurn(work, 'Implementei direto.');
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.planWait).toBeUndefined();
    expect(t.delivery?.summary).toBe('Implementei direto.');
  });
});

describe.each<Engine>(['claude', 'codex'])('a decisão do plano: %s', (engine) => {
  it('aprovar: o MESMO card segue a "fazendo" com o plano gravado e a mensagem de implementar; a entrega depois é a de sempre', async () => {
    const b = await club(`aprovar-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    const out = await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve', note: 'Use a lib que já existe.' });
    expect(out).toMatchObject({ id, status: 'doing', plan: PLAN, sessionId: work });
    expect(out!.planWait).toBeUndefined();
    expect(out!.history.at(-1)).toMatchObject({ status: 'doing', note: 'plano aprovado por Gio' });
    expect(out!.reworkRounds).toBeUndefined();
    expect(out!.rejections).toBeUndefined();
    expect(b.reviewsOpened()).toEqual([]);
    const msg = b.h.delivered.filter((d) => d.sessionId === work).at(-1)!.text;
    expect(msg).toContain('[Tarefa "Exportar CSV"]');
    expect(msg).toContain('O plano foi aprovado por Gio. Implemente-o agora, neste mesmo card');
    expect(msg).toContain('Observação de quem aprovou: Use a lib que já existe.');
    // Implementa e entrega: revisão normal, a primeira rodada.
    await b.edit(work);
    await b.endTurn(work, 'Feito.');
    const done = await b.get(id);
    expect(done.status).toBe('review');
    expect(done.plan).toBe(PLAN);
    expect(done.delivery?.summary).toBe('Feito.');
    expect(done.reviewRounds).toBe(1);
    expect(b.reviewsOpened()).toHaveLength(1);
  });

  it('aprovado e o turno seguinte sem edição: o plano já foi decidido, vale o "sem código" de sempre (não pede plano de novo)', async () => {
    const b = await club(`aprovado-sem-edicao-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' });
    await b.endTurn(work, 'Nada a mudar.');
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.planWait).toBeUndefined();
    expect(t.noCode).toBeDefined();
  });

  it('recusar: volta ao responsável com o motivo, em "fazendo", sem reprovação; o plano novo espera de novo', async () => {
    const b = await club(`recusar-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    const first = (await b.get(id)).planWait!.since;
    // Sem motivo: 400, nada muda.
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'reject' })).rejects.toBeInstanceOf(TaskError);
    expect((await b.get(id)).status).toBe('planning');
    const out = await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'reject', reason: 'Falta o plano de migração.' });
    expect(out).toMatchObject({ status: 'doing', plan: null });
    expect(out!.planWait).toBeUndefined();
    expect(out!.history.at(-1)).toMatchObject({ status: 'doing', note: 'plano recusado por Gio: Falta o plano de migração.' });
    expect(out!.reworkRounds).toBeUndefined();
    expect(out!.rejections).toBeUndefined();
    expect(b.reviewsOpened()).toEqual([]);
    const msg = b.h.delivered.filter((d) => d.sessionId === work).at(-1)!.text;
    expect(msg).toContain('O plano foi recusado por Gio. Motivo: Falta o plano de migração.');
    expect(msg).toContain('ainda sem editar arquivos');
    // O responsável ajusta e entrega o plano novo: espera de novo, e o gestor é avisado de novo.
    await b.endTurn(work, 'Plano v2, com migração.');
    const again = await b.get(id);
    expect(again.status).toBe('planning');
    expect(again.planWait).toMatchObject({ text: 'Plano v2, com migração.', to: 'manager' });
    expect(again.planWait!.since).not.toBe(first);
    expect(b.h.notified).toHaveLength(2);
    expect(b.reviewsOpened()).toEqual([]);
  });

  it('quem decide: o usuário (pela tela) e o gestor que pediu; o responsável e outro gestor levam 403; o que já foi decidido, 409', async () => {
    const b = await club(`quem-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    await expect(b.svc.decidePlan('p', id, b.as('ana-1', work), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(b.svc.decidePlan('p', id, b.as('rui-1', 'rui-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(b.svc.decidePlan('p', id, null, false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskForbiddenError);
    expect((await b.get(id)).status).toBe('planning');
    // Corpo inválido: 400.
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'talvez' })).rejects.toBeInstanceOf(TaskError);
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve', reason: 'x' })).rejects.toBeInstanceOf(TaskError);
    const out = await b.svc.decidePlan('p', id, null, true, { decision: 'approve' });
    expect(out!.history.at(-1)!.note).toBe('plano aprovado por o usuário');
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    expect(await b.svc.decidePlan('p', 't-naoexiste', b.as('gio-1', 'gio-s'), false, { decision: 'approve' })).toBeNull();
  });

  it('mensagem na conversa do card (a de quem pediu, ou a do dono) devolve o card a "fazendo", sem gravar o plano', async () => {
    const b = await club(`mensagem-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    await b.svc.onSent(work);
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'doing', plan: null });
    expect(t.planWait).toBeUndefined();
    expect(t.history.at(-1)!.note).toContain('o plano deixou de esperar a decisão');
    // Ele não está mais esperando decisão: a rota responde 409.
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    expect(b.reviewsOpened()).toEqual([]);
  });

  it('cancelar o card que espera o plano tira a marca e nada vai para revisão', async () => {
    const b = await club(`cancelar-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    await b.svc.cancel('p', id, { by: 'user' });
    const t = await b.get(id);
    expect(t.status).toBe('cancelled');
    expect(t.planWait).toBeUndefined();
    expect(b.reviewsOpened()).toEqual([]);
  });
});

describe('plano pedido pelo dono, aviso que falha e a rede de segurança', () => {
  it('pedido pelo dono (sem gestor): o plano é o item "stuck" da caixa, com a marca e o começo do plano; o dono aprova pela tela', async () => {
    const b = await club('dono');
    const { id, work } = await b.begin({ planFirst: true }, null);
    await b.endTurn(work);
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'planning', planWait: { to: 'owner', text: PLAN } });
    expect(b.h.notified).toHaveLength(0);
    const [alert] = ownAlerts([t]);
    expect(alert).toBeDefined();
    expect(stuckInboxItem(alert!, place)).toMatchObject({ kind: 'stuck', id: `stuck:${id}:decide`, stuck: { taskId: id, humanAction: 'decide', selfHeals: false, planWait: true, summary: PLAN } });
    // Só o dono, pela tela: um gestor sem ter pedido o card leva 403.
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskForbiddenError);
    const out = await b.svc.decidePlan('p', id, null, true, { decision: 'approve' });
    expect(out).toMatchObject({ status: 'doing', plan: PLAN });
    expect(ownAlerts([out!])).toEqual([]);
  });

  it.each<Engine>(['claude', 'codex'])('a caixa do dono: o plano de card pedido por gestor não é decisão dele (sem item e sem selo "by: owner"); o do dono tem o item: %s', async (engine) => {
    const b = await club(`caixa-${engine}`, { engine });
    const byManager = await b.begin({ planFirst: true });
    await b.endTurn(byManager.work);
    const byOwner = await b.begin({ planFirst: true, title: 'Do dono' }, null, 'rui-1');
    b.h.texts[byOwner.work] = PLAN;
    await b.svc.onTurnDone(byOwner.work);
    const tasks = await b.list();
    expect(tasks.find((t) => t.id === byManager.id)!.planWait).toMatchObject({ to: 'manager' });
    expect(tasks.find((t) => t.id === byOwner.id)!.planWait).toMatchObject({ to: 'owner' });
    const items = taskInboxItems(tasks, [], 'p');
    expect(items.filter((i) => i.stuck?.taskId === byManager.id)).toEqual([]);
    expect(items.filter((i) => i.stuck?.taskId === byOwner.id).map((i) => i.stuck)).toMatchObject([{ humanAction: 'decide', planWait: true, summary: PLAN }]);
    expect(items.some((i) => i.kind === 'plan')).toBe(false);
    // O selo do quadro (`Task.inboxWait`) segue a mesma regra: o gestor decide, então nada prende o card na caixa do dono.
    expect(inboxWaits(items, tasks).has(byManager.id)).toBe(false);
    expect(withInboxWait(tasks, 'p', [])!.find((t) => t.id === byManager.id)!.inboxWait).toBeUndefined();
    // O gestor decide e o card sai de vez da espera.
    await b.svc.decidePlan('p', byManager.id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' });
    expect(taskInboxItems(await b.list(), [], 'p').filter((i) => i.stuck?.taskId === byManager.id)).toEqual([]);
  });

  it('o aviso ao gestor falha: o card fica esperando, o tick refaz com backoff, e passados 30 min o item vai para a caixa do dono', async () => {
    const b = await club('aviso-falha');
    b.h.notifyFails = true;
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    const failed = (await b.get(id)).planWait!;
    expect(failed).toMatchObject({ to: 'manager', notifyRetry: { attempts: 1, lastError: expect.stringContaining('conversa dele não abriu') } });
    expect(failed.deliveredAt).toBeUndefined();
    expect((await b.get(id)).status).toBe('planning');
    expect(ownAlerts([await b.get(id)])).toEqual([]);
    b.h.notifyFails = false;
    await b.svc.tick(new Date(Date.parse(failed.notifyRetry!.nextAt) + 1000));
    expect(b.h.notified).toHaveLength(1);
    expect((await b.get(id)).planWait).toMatchObject({ to: 'manager', deliveredAt: expect.any(String) });
    expect((await b.get(id)).planWait!.notifyRetry).toBeUndefined();
    // Outro card: o aviso nunca chega, e depois de 30 min vai para o dono.
    b.h.notifyFails = true;
    const slow = await b.begin({ planFirst: true, title: 'Outro' }, 'gio-1', 'rui-1');
    b.h.texts[slow.work] = PLAN;
    await b.svc.onTurnDone(slow.work);
    const file = path.join(b.dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    all.find((x) => x.id === slow.id)!.planWait.notifyRetry = { attempts: 4, nextAt: new Date(Date.now() - 1000).toISOString(), firstAt: new Date(Date.now() - 40 * 60_000).toISOString() };
    await fs.writeFile(file, JSON.stringify(all, null, 2));
    await b.svc.tick(new Date());
    const t = await b.get(slow.id);
    expect(t.planWait).toMatchObject({ to: 'owner', escalatedAt: expect.any(String) });
    expect(t.planWait!.notifyRetry).toBeUndefined();
    expect(t.history.at(-1)!.note).toContain('foi para você');
    expect(ownAlerts([t]).map((a) => a.task.id)).toEqual([slow.id]);
  });

  it.each<Engine>(['claude', 'codex'])('a órfã não leva o card que espera o plano para a revisão (no Codex "planejando" entrega no fim do turno): %s', async (engine) => {
    const b = await club(`orfa-${engine}`, { engine });
    const { id, work } = await b.begin({ planFirst: true });
    await b.endTurn(work);
    await b.svc.tick(new Date(Date.now() + 60 * 60_000));
    const t = await b.get(id);
    expect(t.status).toBe('planning');
    expect(t.planWait).toBeDefined();
    expect(t.review).toBeUndefined();
    expect(b.reviewsOpened()).toEqual([]);
    expect(b.h.delivered.filter((d) => d.sessionId === work)).toEqual([]);
  });
});

// O plano pelo cartão ExitPlanMode (ficha `plan`, Claude): card de gestor leva o plano ao gestor (`planWait` com `card`), e nada de item da caixa do dono. Decidir pela rota `/plan` responde o cartão;
// decidir pelo cartão da conversa (`onPlanApproved`, `onPlanRejected`, `onPlanDenied`) encerra a espera. O cartão pendente não prende o funcionário (t-d85ca6): com ele em outro card na hora da decisão,
// a resposta ao cartão fica guardada no card (`HeldMessage.plan`) e sai uma vez só, na vez dele.
describe('plano pelo cartão ExitPlanMode da conversa (ficha plan, Claude)', () => {
  const newCard = (b: Awaited<ReturnType<typeof club>>, title: string, staffId = 'cla-1') => b.svc.create('p', { acceptance: '1. ok', title, description: 'x', staffId, reviewerId: null }, 'gio-1', 'gio-s');

  it('card de gestor: o plano vai ao gestor, e o cartão não é item da caixa do dono nem selo "by: owner"; o card não prende o funcionário', async () => {
    const b = await club('cartao-gestor');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    expect((await b.get(id)).status).toBe('planning');
    expect(await b.card(work)).toBe(true);
    const t = await b.get(id);
    expect(t.status).toBe('planning');
    expect(t.planWait).toMatchObject({ to: 'manager', card: 'r1', text: PLAN, deliveredAt: expect.any(String) });
    expect(t.planWait!.notifyRetry).toBeUndefined();
    // O gestor recebe o plano (dado do funcionário) e os dois caminhos, na conversa em que pediu.
    expect(b.h.notified).toHaveLength(1);
    expect(b.h.notified[0]).toMatchObject({ staffId: 'gio-1', sessionId: 'gio-s' });
    expect(b.h.notified[0]!.text).toContain('Cla entregou o PLANO da tarefa “Exportar CSV”');
    expect(b.h.notified[0]!.text).toContain(`/tasks/${id}/plan`);
    // Caixa do dono: nenhum item (nem o do cartão, nem o de parada), e nenhum selo.
    const tasks = await b.list();
    const items = taskInboxItems(tasks, b.pending(), 'p');
    expect(items.filter((i) => i.kind === 'plan' || i.stuck?.taskId === id)).toEqual([]);
    expect(managerPlanItemIds(tasks)).toEqual(new Set(['perm:p:r1']));
    expect(inboxWaits(items, tasks).has(id)).toBe(false);
    expect(withInboxWait(tasks, 'p', b.pending())!.find((x) => x.id === id)!.inboxWait).toBeUndefined();
    expect(ownAlerts(tasks)).toEqual([]);
    expect(stuckState(t)).toMatchObject({ humanAction: 'decide', reason: expect.stringContaining('plano') });
    // O cartão pendente não prende o funcionário (`parked`, t-d85ca6): a próxima da fila dele começa, e o plano segue esperando a decisão.
    const next = (await newCard(b, 'Próxima'))!;
    await b.svc.start('p', next.id);
    expect((await b.get(next.id)).sessionId).toBeTruthy();
    expect((await b.get(id)).planWait).toMatchObject({ card: 'r1', to: 'manager' });
    expect((await b.get(id)).status).toBe('planning');
  });

  it('card do dono (sem gestor): o plano segue sendo o item "plan" da caixa, com o selo do dono, e nada vai a ninguém', async () => {
    const b = await club('cartao-dono');
    const { id, work } = await b.begin({}, null, 'cla-1');
    expect(await b.card(work)).toBe(false);
    const t = await b.get(id);
    expect(t.planWait).toBeUndefined();
    expect(b.h.notified).toEqual([]);
    const tasks = await b.list();
    const items = taskInboxItems(tasks, b.pending(), 'p');
    expect(items.filter((i) => i.kind === 'plan')).toHaveLength(1);
    expect(inboxWaits(items, tasks).get(id)).toMatchObject({ kind: 'plan', by: 'owner', itemId: 'perm:p:r1' });
    expect(withInboxWait(tasks, 'p', b.pending())!.find((x) => x.id === id)!.inboxWait).toMatchObject({ kind: 'plan', by: 'owner' });
  });

  it('o aviso ao gestor se perde (30 min): o plano passa ao dono, que o decide pelo cartão (item "plan"), sem item de parada junto', async () => {
    const b = await club('cartao-escalada');
    b.h.notifyFails = true;
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    expect(await b.card(work)).toBe(true);
    expect((await b.get(id)).planWait).toMatchObject({ to: 'manager', card: 'r1', notifyRetry: { attempts: 1 } });
    const file = path.join(b.dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    all.find((x) => x.id === id)!.planWait.notifyRetry = { attempts: 4, nextAt: new Date(Date.now() - 1000).toISOString(), firstAt: new Date(Date.now() - 40 * 60_000).toISOString() };
    await fs.writeFile(file, JSON.stringify(all, null, 2));
    await b.svc.tick(new Date());
    const t = await b.get(id);
    expect(t.planWait).toMatchObject({ to: 'owner', card: 'r1', escalatedAt: expect.any(String) });
    expect(planToManager(t)).toBe(false);
    const items = taskInboxItems(await b.list(), b.pending(), 'p');
    expect(items.filter((i) => i.kind === 'plan')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'stuck')).toEqual([]);
    expect(ownAlerts([t])).toEqual([]);
  });

  it('aprovar pela rota /plan responde o cartão pendente (executando com a autonomia de execução da ficha), grava o plano e o card vai a "fazendo"; a segunda decisão dá 409', async () => {
    const b = await club('cartao-aprova');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    const out = await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve', note: 'Sem mexer na API.' });
    expect(b.h.answered).toEqual([{ sessionId: work, requestId: 'r1', allow: true, executeAs: 'acceptEdits' }]);
    expect(b.h.cards.size).toBe(0);
    expect(out).toMatchObject({ id, status: 'doing', plan: PLAN, sessionId: work });
    expect(out!.planWait).toBeUndefined();
    expect(out!.history.at(-1)).toMatchObject({ status: 'doing', note: 'plano aprovado por Gio' });
    expect(taskInboxItems(await b.list(), b.pending(), 'p')).toEqual([]);
    // A mensagem de "implemente" não vai (o cartão aprovado já é a ordem); só a observação, como mensagem.
    const msgs = b.h.delivered.filter((d) => d.sessionId === work).map((d) => d.text);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('Observação de Gio ao aprovar o plano: Sem mexer na API.');
    expect(msgs[0]).not.toContain('Implemente-o agora');
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    expect(b.h.answered).toHaveLength(1);
  });

  it('recusar pela rota /plan nega o cartão com o motivo (sem recusar de vez), o card segue em "planejando" sem a espera, e o plano novo volta ao gestor', async () => {
    const b = await club('cartao-recusa');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    // Sem motivo: 400, e o cartão segue pendente.
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'reject' })).rejects.toBeInstanceOf(TaskError);
    expect(b.h.cards.size).toBe(1);
    const out = await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'reject', reason: 'Falta a migração.' });
    expect(b.h.answered).toHaveLength(1);
    expect(b.h.answered[0]).toMatchObject({ requestId: 'r1', allow: false, message: expect.stringContaining('Falta a migração.') });
    expect(b.h.answered[0]!.executeAs).toBeUndefined();
    expect(out).toMatchObject({ status: 'planning', plan: null });
    expect(out!.planWait).toBeUndefined();
    expect(out!.history.at(-1)!.note).toContain('plano recusado por Gio: Falta a migração.');
    await expect(b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'reject', reason: 'outra' })).rejects.toBeInstanceOf(TaskConflictError);
    // O funcionário ajusta e apresenta de novo (cartão novo): espera de novo, e o gestor é avisado de novo.
    expect(await b.card(work, 'r2', 'Plano v2, com migração.')).toBe(true);
    expect((await b.get(id)).planWait).toMatchObject({ to: 'manager', card: 'r2', text: 'Plano v2, com migração.' });
    expect(b.h.notified).toHaveLength(2);
  });

  it('o dono também decide pela rota (pela tela) e responde o cartão; quem não pediu o card leva 403 e o cartão segue pendente', async () => {
    const b = await club('cartao-dono-decide');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    await expect(b.svc.decidePlan('p', id, b.as('rui-1', 'rui-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(b.h.cards.size).toBe(1);
    const out = await b.svc.decidePlan('p', id, null, true, { decision: 'approve' });
    expect(b.h.answered).toHaveLength(1);
    expect(out).toMatchObject({ status: 'doing', plan: PLAN });
  });

  it('decidir pelo cartão da conversa encerra a espera, e a rota /plan dá 409: aprovado, recusado de vez e negado', async () => {
    // Aprovado no cartão: o card vai a "fazendo" com o plano (onPlanApproved), e a espera some.
    const a = await club('cartao-pelo-cartao-aprova');
    const ap = await a.begin({}, 'gio-1', 'cla-1');
    await a.card(ap.work);
    a.h.cards.clear();
    await a.svc.onPlanApproved(ap.work, PLAN);
    expect(await a.get(ap.id)).toMatchObject({ status: 'doing', plan: PLAN });
    expect((await a.get(ap.id)).planWait).toBeUndefined();
    await expect(a.svc.decidePlan('p', ap.id, a.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    expect(taskInboxItems(await a.list(), a.pending(), 'p')).toEqual([]);
    // Recusado de vez no cartão: o card vai a Aguardar (onPlanRejected), sem espera.
    const r = await club('cartao-pelo-cartao-recusa');
    const rj = await r.begin({}, 'gio-1', 'cla-1');
    await r.card(rj.work);
    r.h.cards.clear();
    await r.svc.onPlanRejected(rj.work);
    expect(await r.get(rj.id)).toMatchObject({ status: 'waiting' });
    expect((await r.get(rj.id)).planWait).toBeUndefined();
    await expect(r.svc.decidePlan('p', rj.id, r.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    // Negado no cartão sem recusar de vez: segue em "planejando", sem espera (o plano novo gera outra).
    const d = await club('cartao-pelo-cartao-nega');
    const dn = await d.begin({}, 'gio-1', 'cla-1');
    await d.card(dn.work);
    d.h.cards.clear();
    await d.svc.onPlanDenied(dn.work, 'r1');
    expect(await d.get(dn.id)).toMatchObject({ status: 'planning' });
    expect((await d.get(dn.id)).planWait).toBeUndefined();
    await expect(d.svc.decidePlan('p', dn.id, d.as('gio-1', 'gio-s'), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    // Negar outro cartão (não o desta espera) não a encerra.
    const o = await club('cartao-pelo-cartao-outro');
    const ot = await o.begin({}, 'gio-1', 'cla-1');
    await o.card(ot.work, 'r9');
    await o.svc.onPlanDenied(ot.work, 'r1');
    expect((await o.get(ot.id)).planWait).toMatchObject({ card: 'r9' });
  });

  it('o cartão some da conversa (o servidor reiniciou): o tick tira o `card` e a decisão passa a ir como mensagem; o card não prende o funcionário nem antes nem depois', async () => {
    const b = await club('cartao-perdido');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    const next = (await newCard(b, 'Próxima'))!;
    await b.svc.start('p', next.id);
    expect((await b.get(next.id)).sessionId).toBeTruthy(); // já com o cartão pendente a fila anda (t-d85ca6)
    b.h.cards.clear();
    await b.svc.tick(new Date());
    const t = await b.get(id);
    expect(t.planWait).toMatchObject({ to: 'manager' });
    expect(t.planWait!.card).toBeUndefined();
    expect(t.history.at(-1)!.note).toContain('o cartão do plano não está mais pendente');
    // Sem o cartão, ele é parado como o plano do fim de turno: a fila segue andando.
    expect((await b.get(next.id)).sessionId).toBeTruthy();
    // Aprovado agora (com a outra no lugar): volta à fila com a aprovação guardada, como o plano entregue no fim do turno.
    const out = await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' });
    expect(b.h.answered).toEqual([]);
    expect(out).toMatchObject({ status: 'todo', plan: PLAN });
    expect(out!.held![0]!.text).toContain('O plano foi aprovado por Gio');
  });

  it('o cartão já saiu da conversa e a espera ainda tem o `card` (antes do tick): a decisão cai na mensagem, sem 409', async () => {
    const b = await club('cartao-saiu');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    b.h.cards.clear();
    const out = await b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, { decision: 'approve' });
    expect(b.h.answered).toEqual([]);
    expect(out).toMatchObject({ status: 'doing', plan: PLAN });
    expect(b.h.delivered.filter((d) => d.sessionId === work).at(-1)!.text).toContain('O plano foi aprovado por Gio');
  });

  /** X espera a decisão do plano pelo cartão e Y, outro card da mesma pessoa, começou e trabalha. */
  const waitingPlusBusy = async (b: Awaited<ReturnType<typeof club>>) => {
    const x = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(x.work);
    const y = (await newCard(b, 'Outro card'))!;
    await b.svc.start('p', y.id);
    expect((await b.get(y.id)).sessionId).toBeTruthy();
    return { x, y };
  };
  /** Y sai (cancelada) e a fila dele anda. */
  const finish = async (b: Awaited<ReturnType<typeof club>>, y: { id: string }) => {
    await b.svc.cancel('p', y.id, { by: 'user' });
    await b.svc.kickStaff('p', 'cla-1');
  };
  const decide = (b: Awaited<ReturnType<typeof club>>, id: string, body: Record<string, unknown>) => b.svc.decidePlan('p', id, b.as('gio-1', 'gio-s'), false, body);

  it('aprovado com o funcionário em outro card: o cartão NÃO é respondido (nada de dois ocupantes); a resposta fica guardada e sai na vez dele, na mesma conversa, uma vez só', async () => {
    const b = await club('cartao-aprova-ocupado');
    const { x, y } = await waitingPlusBusy(b);
    const out = await decide(b, x.id, { decision: 'approve', note: 'Sem mexer na API.' });
    expect(b.h.answered).toEqual([]);
    expect(b.h.cards.has(`${x.work}|r1`)).toBe(true);
    expect(out).toMatchObject({ status: 'todo', plan: PLAN, sessionId: x.work });
    expect(out!.planWait).toBeUndefined();
    expect(out!.queuedAt).toBeTruthy();
    expect(out!.held).toHaveLength(2);
    expect(out!.held![0]).toMatchObject({ auto: true, reason: 'espera Cla terminar “Outro card”', plan: { requestId: 'r1', allow: true, executeAs: 'acceptEdits' } });
    expect(out!.held![0]!.text).toContain('O plano foi aprovado por Gio');
    expect(out!.held![1]!.plan).toBeUndefined();
    expect(out!.history.at(-1)!.note).toContain('plano aprovado por Gio; espera Cla terminar “Outro card”');
    expect(b.h.delivered.filter((d) => d.sessionId === x.work)).toEqual([]);
    // Enquanto Y trabalha, a fila não responde o cartão (tick e fila à vontade).
    await Promise.all([b.svc.kickStaff('p', 'cla-1'), b.svc.tick(new Date())]);
    expect(b.h.answered).toEqual([]);
    expect((await b.get(x.id)).status).toBe('todo');
    // Y sai: o cartão é respondido (executando), o card volta a "fazendo" na conversa dele e só a observação vai como mensagem.
    await finish(b, y);
    expect(b.h.answered).toEqual([{ sessionId: x.work, requestId: 'r1', allow: true, executeAs: 'acceptEdits' }]);
    const back = await b.get(x.id);
    expect(back).toMatchObject({ status: 'doing', plan: PLAN, sessionId: x.work });
    expect(back.held ?? []).toEqual([]);
    // Nada de entrega por engano: sem "sem código", sem revisão, sem mescla automática.
    expect(back.noCode).toBeUndefined();
    expect(back.autoMerge).toBeUndefined();
    expect(back.review).toBeUndefined();
    const msgs = b.h.delivered.filter((d) => d.sessionId === x.work).map((d) => d.text);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('Observação de Gio ao aprovar o plano: Sem mexer na API.');
    expect(msgs[0]).not.toContain('Implemente-o agora');
  });

  it('recusado com o funcionário em outro card: o cartão é negado na vez dele, o card volta a "planejando" na mesma conversa e o plano novo volta ao gestor', async () => {
    const b = await club('cartao-recusa-ocupado');
    const { x, y } = await waitingPlusBusy(b);
    const out = await decide(b, x.id, { decision: 'reject', reason: 'Falta a migração.' });
    expect(b.h.answered).toEqual([]);
    expect(out).toMatchObject({ status: 'todo', plan: null, sessionId: x.work });
    expect(out!.held).toHaveLength(1);
    expect(out!.held![0]).toMatchObject({ plan: { requestId: 'r1', allow: false, message: expect.stringContaining('Falta a migração.') } });
    await finish(b, y);
    expect(b.h.answered).toHaveLength(1);
    expect(b.h.answered[0]).toMatchObject({ sessionId: x.work, requestId: 'r1', allow: false, message: expect.stringContaining('Falta a migração.') });
    expect(b.h.answered[0]!.executeAs).toBeUndefined();
    const back = await b.get(x.id);
    expect(back).toMatchObject({ status: 'planning', plan: null, sessionId: x.work });
    expect(back.held ?? []).toEqual([]);
    expect(back.queuedAt ?? null).toBeNull();
    expect(b.h.delivered.filter((d) => d.sessionId === x.work)).toEqual([]);
    // O funcionário ajusta e apresenta de novo (cartão novo): o gestor decide outra vez, e agora com a vaga livre a resposta vai direto.
    expect(await b.card(x.work, 'r2', 'Plano v2, com migração.')).toBe(true);
    const again = await decide(b, x.id, { decision: 'approve' });
    expect(b.h.answered.at(-1)).toMatchObject({ requestId: 'r2', allow: true });
    expect(again).toMatchObject({ status: 'doing', plan: 'Plano v2, com migração.' });
  });

  it('a resposta guardada sai no máximo uma vez com kicks e tick concorrentes', async () => {
    const b = await club('cartao-envio-unico');
    const { x, y } = await waitingPlusBusy(b);
    await decide(b, x.id, { decision: 'approve' });
    await b.svc.cancel('p', y.id, { by: 'user' });
    await Promise.all([b.svc.kickStaff('p', 'cla-1'), b.svc.kickStaff('p', 'cla-1'), b.svc.kickStaff('p', 'cla-1'), b.svc.tick(new Date()), b.svc.tick(new Date())]);
    await b.svc.kickStaff('p', 'cla-1');
    expect(b.h.answered).toHaveLength(1);
    expect(b.h.delivered.filter((d) => d.sessionId === x.work)).toEqual([]);
    expect(await b.get(x.id)).toMatchObject({ status: 'doing', plan: PLAN });
  });

  it('o servidor reiniciou com a decisão guardada (o cartão morreu com o processo): o texto vai uma vez como mensagem; e a resposta já marcada como enviada não volta como texto', async () => {
    // Reiniciou antes de a vez chegar: sem cartão pendente, a decisão segue como mensagem comum.
    const a = await club('cartao-reinicio-texto');
    const ap = await waitingPlusBusy(a);
    await decide(a, ap.x.id, { decision: 'approve' });
    a.h.cards.clear();
    await finish(a, ap.y);
    await Promise.all([a.svc.kickStaff('p', 'cla-1'), a.svc.tick(new Date())]);
    expect(a.h.answered).toEqual([]);
    const texts = a.h.delivered.filter((d) => d.sessionId === ap.x.work).map((d) => d.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('O plano foi aprovado por Gio');
    expect(await a.get(ap.x.id)).toMatchObject({ status: 'doing', plan: PLAN });
    // A queda veio depois de responder o cartão (a marca `sentAt` já estava gravada): nada se repete.
    const m = await club('cartao-reinicio-marca');
    const mk = await waitingPlusBusy(m);
    await decide(m, mk.x.id, { decision: 'approve' });
    const file = path.join(m.dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    all.find((t) => t.id === mk.x.id)!.held[0].plan.sentAt = new Date().toISOString();
    await fs.writeFile(file, JSON.stringify(all, null, 2));
    m.h.cards.clear();
    await finish(m, mk.y);
    expect(m.h.answered).toEqual([]);
    expect(m.h.delivered.filter((d) => d.sessionId === mk.x.work)).toEqual([]);
    const back = await m.get(mk.x.id);
    expect(back.status).toBe('doing');
    expect(back.held ?? []).toEqual([]);
  });

  // O dono decide pelo cartão da conversa (a rota `/chat/:id/permission`): o mesmo cuidado da rota `/plan` (t-be591a).
  it('o dono aprova pelo cartão da conversa com o funcionário em outro card: o cartão NÃO é respondido, a autonomia escolhida fica guardada e nunca há dois ocupantes', async () => {
    const b = await club('cartao-clique-aprova-ocupado');
    const { x, y } = await waitingPlusBusy(b);
    expect(await b.svc.answerPlanCard(x.work, 'r1', { allow: true, executeAs: 'bypassPermissions' })).toBe(true);
    expect(b.h.answered).toEqual([]);
    const held = await b.get(x.id);
    expect(held).toMatchObject({ status: 'todo', plan: PLAN, sessionId: x.work });
    expect(held.held![0]).toMatchObject({ plan: { requestId: 'r1', allow: true, executeAs: 'bypassPermissions' } });
    expect(held.held![0]!.text).toContain('O plano foi aprovado por o usuário');
    expect((await b.list()).filter((t) => t.status === 'doing' || t.status === 'planning').map((t) => t.id)).toEqual([y.id]);
    await finish(b, y);
    expect(b.h.answered).toEqual([{ sessionId: x.work, requestId: 'r1', allow: true, executeAs: 'bypassPermissions' }]);
    expect(await b.get(x.id)).toMatchObject({ status: 'doing', plan: PLAN });
  });

  it('o dono nega pelo cartão da conversa com o funcionário em outro card: a mensagem fica guardada e o cartão é negado só na vez dele', async () => {
    const b = await club('cartao-clique-nega-ocupado');
    const { x, y } = await waitingPlusBusy(b);
    expect(await b.svc.answerPlanCard(x.work, 'r1', { allow: false, message: 'Falta a migração.' })).toBe(true);
    expect(b.h.answered).toEqual([]);
    expect((await b.get(x.id)).held![0]).toMatchObject({ plan: { requestId: 'r1', allow: false, message: expect.stringContaining('Falta a migração.') } });
    await finish(b, y);
    expect(b.h.answered).toHaveLength(1);
    expect(b.h.answered[0]).toMatchObject({ requestId: 'r1', allow: false, message: expect.stringContaining('Falta a migração.') });
    expect(await b.get(x.id)).toMatchObject({ status: 'planning', plan: null });
  });

  it('o dono aprova pelo cartão com o funcionário livre: responde na hora, com a autonomia da tela; cartão que não é de espera de plano fica para o caminho comum', async () => {
    const b = await club('cartao-clique-livre');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    expect(await b.svc.answerPlanCard(work, 'r9', { allow: true })).toBe(false); // outro cartão: não é o desta espera
    expect(b.h.answered).toEqual([]);
    expect(await b.svc.answerPlanCard(work, 'r1', { allow: true, executeAs: 'auto' })).toBe(true);
    expect(b.h.answered).toEqual([{ sessionId: work, requestId: 'r1', allow: true, executeAs: 'auto' }]);
    expect(await b.get(id)).toMatchObject({ status: 'doing', plan: PLAN });
    // Já decidido: nada a fazer aqui (o caminho comum responde "sem cartão").
    expect(await b.svc.answerPlanCard(work, 'r1', { allow: true })).toBe(false);
    expect(await b.svc.answerPlanCard('sessao-sem-card', 'r1', { allow: true })).toBe(false);
  });

  it('com o funcionário livre a decisão responde o cartão na hora, como antes (sem passar pela fila)', async () => {
    const b = await club('cartao-livre');
    const { id, work } = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(work);
    const out = await decide(b, id, { decision: 'approve' });
    expect(b.h.answered).toHaveLength(1);
    expect(out).toMatchObject({ status: 'doing', plan: PLAN });
    expect(out!.held ?? []).toEqual([]);
  });

  it('o plano do gestor não é "permissão que espera o dono" (sem selo nem aviso); no card do dono é', async () => {
    const b = await club('cartao-permissao');
    const m = await b.begin({}, 'gio-1', 'cla-1');
    await b.card(m.work);
    const o = await b.begin({ title: 'Do dono' }, null, 'cla-2');
    expect(await b.card(o.work, 'r2')).toBe(false);
    b.h.permission[m.work] = { tool: 'ExitPlanMode', since: new Date().toISOString() };
    b.h.permission[o.work] = { tool: 'ExitPlanMode', since: new Date().toISOString() };
    expect(b.svc.withPermission(await b.get(m.id)).permissionWait).toBeUndefined();
    expect(b.svc.withPermission(await b.get(o.id)).permissionWait).toMatchObject({ tool: 'ExitPlanMode' });
  });

  it('paridade: no Codex não há ExitPlanMode (nada muda), e card em "fazendo" ou de outro tipo de ficha também não vai pelo cartão', async () => {
    const b = await club('cartao-codex');
    const cx = await b.begin({}, 'gio-1', 'pla-1');
    expect((await b.get(cx.id)).status).toBe('planning');
    expect(await b.card(cx.work)).toBe(false);
    expect((await b.get(cx.id)).planWait).toBeUndefined();
    expect(b.h.notified).toEqual([]);
    const doing = await b.begin({ title: 'Em fazendo' }, 'gio-1', 'ana-1');
    expect((await b.get(doing.id)).status).toBe('doing');
    expect(await b.card(doing.work)).toBe(false);
    expect((await b.get(doing.id)).planWait).toBeUndefined();
    expect(b.h.notified).toEqual([]);
  });
});

describe('o que não muda', () => {
  it.each<Engine>(['claude', 'codex'])('card sem pedido de plano: o turno sem edição segue o "sem código" de sempre, e com edição vai para revisão: %s', async (engine) => {
    const b = await club(`sem-pedido-${engine}`, { engine });
    const plain = await b.begin({ title: 'Análise' });
    await b.endTurn(plain.work, 'Respondi: a análise está aqui.');
    const t = await b.get(plain.id);
    expect(t.status).toBe('doing');
    expect(t.planWait).toBeUndefined();
    expect(t.noCode).toMatchObject({ summary: 'Respondi: a análise está aqui.' });
    const coded = await b.begin({ title: 'Código' }, 'gio-1', 'rui-1');
    await b.svc.onCodeEdit({ sessionId: coded.work, projectId: 'p', staffId: 'rui-1', engine, cwd: b.dir, files: [path.join(b.dir, 'a.ts')], request: null });
    b.h.texts[coded.work] = 'Feito.';
    await b.svc.onTurnDone(coded.work);
    expect((await b.get(coded.id)).status).toBe('review');
    expect((await b.get(coded.id)).planWait).toBeUndefined();
  });

  it('planFirst: false dispensa o plano mesmo com a descrição pedindo: segue o "sem código"', async () => {
    const b = await club('dispensado');
    const { id, work } = await b.begin({ planFirst: false, description: 'Comece pelo plano e espere aprovação antes de editar.' });
    await b.endTurn(work);
    const t = await b.get(id);
    expect(t.planWait).toBeUndefined();
    expect(t.noCode).toBeDefined();
    expect(t.status).toBe('doing');
  });

  it('card em "planejando" no Codex segue como antes: o fim do turno entrega (codexPlanDelivery); nada de plano pendente por aqui', async () => {
    const b = await club('so-planeja');
    const { id, work } = await b.begin({ planFirst: true, reviewerId: null }, 'gio-1', 'pla-1');
    expect((await b.get(id)).status).toBe('planning');
    b.h.texts[work] = PLAN;
    await b.svc.onTurnDone(work);
    const t = await b.get(id);
    expect(t.planWait).toBeUndefined();
    expect(t.status).toBe('review');
  });
});

describe('a abertura do card e a API de tarefa', () => {
  it('o card de plano primeiro abre com a regra do plano (os dois motores); o comum não a leva', async () => {
    for (const engine of ['claude', 'codex'] as const) {
      const b = await club(`abertura-${engine}`, { engine });
      await b.begin({ planFirst: true, title: 'Com plano' });
      await b.begin({ title: 'Comum' }, 'gio-1', 'rui-1');
      const text = (title: string) => b.h.sent.find((s) => s.text.includes(`[Tarefa "${title}"]`))!.text;
      expect(text('Com plano')).toContain('Esta tarefa pede o plano primeiro: nesta rodada NÃO edite arquivos');
      expect(text('Comum')).not.toContain('pede o plano primeiro');
    }
  });

  it('criar e editar aceitam planFirst (booleano); outro tipo é 400; a chave de idempotência o confere', async () => {
    const b = await club('api');
    const made = (await b.svc.create('p', { acceptance: '1. ok', title: 'A', description: 'x', staffId: 'ana-1', planFirst: true, start: false, idempotencyKey: 'plano-chave-0001' }, 'gio-1', 'gio-s'))!;
    expect(made.planFirst).toBe(true);
    expect((await b.svc.create('p', { acceptance: '1. ok', title: 'B', description: 'x', staffId: 'ana-1', start: false }, 'gio-1', 'gio-s'))!.planFirst).toBeUndefined();
    await expect(b.svc.create('p', { acceptance: '1. ok', title: 'C', description: 'x', staffId: 'ana-1', planFirst: 'sim' }, 'gio-1', 'gio-s')).rejects.toBeInstanceOf(TaskError);
    // Retry igual: a mesma tarefa; mesma chave com outro planFirst: 409.
    const again = (await b.svc.create('p', { acceptance: '1. ok', title: 'A', description: 'x', staffId: 'ana-1', planFirst: true, start: false, idempotencyKey: 'plano-chave-0001' }, 'gio-1', 'gio-s'))!;
    expect(again).toMatchObject({ id: made.id, idempotentReplay: true });
    await expect(b.svc.create('p', { acceptance: '1. ok', title: 'A', description: 'x', staffId: 'ana-1', planFirst: false, start: false, idempotencyKey: 'plano-chave-0001' }, 'gio-1', 'gio-s')).rejects.toBeInstanceOf(TaskConflictError);
    // Edição: pela tela (update) e pelo gestor (editFrom), antes de a tarefa começar.
    expect((await b.svc.update('p', made.id, { planFirst: false }))!.planFirst).toBe(false);
    const edited = await b.svc.editFrom('p', made.id, b.as('gio-1', 'gio-s'), { planFirst: true });
    expect(edited!.planFirst).toBe(true);
    expect(edited!.history.at(-1)!.note).toContain('planFirst');
    await expect(b.svc.editFrom('p', made.id, b.as('gio-1', 'gio-s'), { planFirst: 'sim' })).rejects.toBeInstanceOf(TaskError);
  });
});

describe('wantsPlan: o campo manda; sem ele, a descrição pede por frase, e a que dispensa vence', () => {
  const t = (description: string, extra: { planFirst?: boolean; goal?: string | null } = {}) => ({ description, goal: extra.goal ?? null, ...(extra.planFirst !== undefined && { planFirst: extra.planFirst }) });

  it('os pedidos reais do quadro (t-d1a1ba, t-7e85fa, t-2a8ee8)', () => {
    expect(wantsPlan(t('Parte do servidor.\nComece pelo plano (fase planejando) e espere aprovação antes de editar.\n\nO que o plano precisa responder: 1.'))).toBe(true);
    expect(wantsPlan(t('Comece pelo plano (fase planejando). É complexidade alta e mexe em autenticação: mande o plano antes de implementar.'))).toBe(true);
    expect(wantsPlan(t('PLANO PRIMEIRO: entregue o plano na fase planejando antes de editar.\n\nCaso real (19/11): t-0c0699...'))).toBe(true);
    expect(wantsPlan(t('Planeje primeiro, depois implemente.'))).toBe(true);
    expect(wantsPlan(t('Faça X.', { goal: 'plan first: aprovar antes' }))).toBe(true);
  });

  it('descrição comum, ou que dispensa o plano, não pede (inclusive a desta própria tarefa)', () => {
    expect(wantsPlan(t(''))).toBe(false);
    expect(wantsPlan(t('Exportar o CSV com os pedidos do mês.'))).toBe(false);
    expect(wantsPlan(t('O plano de saúde aparece na tela de benefícios; ajuste o rótulo.'))).toBe(false);
    expect(wantsPlan(t('Planeje e implemente direto neste card (sem parar para aprovação de plano: é justamente o bug).'))).toBe(false);
    expect(wantsPlan(t('Plano primeiro? Não: sem plano, implemente direto.'))).toBe(false);
    expect(wantsPlan(t('Comece pelo plano, mas não precisa esperar aprovação.'))).toBe(false);
  });

  it('"aguarde/espere aprovação" solto não pede plano (t-d85ca6); com o contexto do plano ou de "antes de editar" pede, e "plano primeiro"/"comece pelo plano" seguem pedindo', () => {
    expect(wantsPlan(t('Faça a tela. Aguarde aprovação do cliente antes de publicar.'))).toBe(false);
    expect(wantsPlan(t('Aguarde aprovação.'))).toBe(false);
    expect(wantsPlan(t('Peça a revisão e espere a aprovação do Denzel para fechar.'))).toBe(false);
    expect(wantsPlan(t('Espere aprovação do plano.'))).toBe(true);
    expect(wantsPlan(t('Aguarde a aprovação antes de implementar.'))).toBe(true);
    expect(wantsPlan(t('Plano primeiro, por favor.'))).toBe(true);
    expect(wantsPlan(t('Comece pelo plano.'))).toBe(true);
    // O que dispensa o plano segue vencendo, mesmo com o contexto.
    expect(wantsPlan(t('Implemente direto; não espere aprovação do plano.'))).toBe(false);
  });

  it('o campo vence a descrição, nos dois sentidos', () => {
    expect(wantsPlan(t('Exportar o CSV.', { planFirst: true }))).toBe(true);
    expect(wantsPlan(t('Comece pelo plano e espere aprovação.', { planFirst: false }))).toBe(false);
  });
});

// A rota do plano pelo gate de verdade (t-5a9ef6): `POST tasks/<id>/plan` ficou fora de `STAFF_POSTS` (server/apiPolicy.ts) e o gestor, com x-myco e o token da conversa dele, levava 400
// "só pelo Claudio’s Club" antes de chegar a `decidePlan`: todo card com `planFirst` travava em "planejando". Aqui o pedido passa pelo `gate` (127.0.0.1 e a sandbox do Codex) e só então por `decidePlan`,
// como em server/index.ts: o que o gate deixa passar o serviço ainda confere (quem pediu o card), e o que o gate barra nem chega a ele.
describe('a rota do plano pelo gate de verdade', () => {
  const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', 'claudio.localhost']);
  const isLocalOrigin = (o: string | undefined) => !o || LOCAL.has(new URL(o).hostname);
  const STAFF = { 'x-myco': '1' };
  let rig: Awaited<ReturnType<typeof club>>;
  let pairing: Pairing;
  const servers: http.Server[] = [];
  let local: string;
  let sandbox: string | null = null;

  const listen = (srv: http.Server, host: string) =>
    new Promise<string | null>((resolve) => {
      srv.once('error', () => resolve(null));
      srv.listen(0, host, () => resolve(`http://${host}:${(srv.address() as AddressInfo).port}`));
    });
  const PLAN_ROUTE = /^\/api\/projects\/p\/tasks\/([A-Za-z0-9-]+)\/plan$/;
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const g = gate(req, res, { pairing, tokens: rig.tokens, localHostnames: LOCAL, isLocalOrigin, log: () => {} });
    if (!g) return;
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const m = PLAN_ROUTE.exec(g.url.pathname);
    if (!m) return reply(404, { error: 'rota fora do teste' });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      const t = await rig.svc.decidePlan('p', m[1]!, g.caller, g.fromBrowser, JSON.parse(raw || '{}'));
      reply(t ? 200 : 404, t ? { status: t.status } : { error: 'sem a tarefa' });
    } catch (err) {
      // Os mesmos códigos de server/index.ts.
      if (err instanceof TaskConflictError) return reply(409, { error: (err as Error).message });
      if (err instanceof TaskForbiddenError) return reply(403, { error: (err as Error).message });
      if (err instanceof TaskError) return reply(400, { error: (err as Error).message });
      throw err;
    }
  };

  beforeAll(async () => {
    pairing = new Pairing(path.join(root, 'gate-secrets', 'pairing.key'));
    const a = http.createServer((req, res) => void handler(req, res));
    const b = http.createServer((req, res) => void handler(req, res));
    servers.push(a, b);
    local = (await listen(a, '127.0.0.1'))!;
    sandbox = await listen(b, SANDBOX_HOST);
  });
  afterAll(async () => {
    for (const s of servers) await new Promise((r) => s.close(r));
  });

  interface Reply {
    status: number;
    body: { status?: string; error?: string };
  }
  const post = (base: string, pathname: string, body: unknown, headers: Record<string, string>): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const req = http.request(`${base}${pathname}`, { method: 'POST', headers }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d: string) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  const withToken = (t: string) => ({ ...STAFF, 'x-myco-token': t });
  const route = (id: string, project = 'p') => `/api/projects/${project}/tasks/${id}/plan`;
  const SO_PELO_CLUB = 'só pelo Claudio’s Club';

  it('o gestor que pediu o card aprova o plano com o token: passa do gate (não é 400 "só pelo Claudio’s Club") e o card segue em fazendo', async () => {
    rig = await club('gate-aprova');
    const { id, work } = await rig.begin({ planFirst: true });
    await rig.endTurn(work);
    expect((await rig.get(id)).status).toBe('planning');
    const r = await post(local, route(id), { decision: 'approve' }, withToken(rig.tokenOf('gio-1', 'gio-s')));
    expect(r.body.error).toBeUndefined();
    expect(r).toMatchObject({ status: 200, body: { status: 'doing' } });
    expect((await rig.get(id)).planWait).toBeUndefined();
  });

  it('a recusa com o motivo também passa do gate e devolve o card ao responsável', async () => {
    rig = await club('gate-recusa');
    const { id, work } = await rig.begin({ planFirst: true });
    await rig.endTurn(work);
    const r = await post(local, route(id), { decision: 'reject', reason: 'Falta o plano de migração.' }, withToken(rig.tokenOf('gio-1', 'gio-s')));
    expect(r).toMatchObject({ status: 200, body: { status: 'doing' } });
  });

  it('quem não pediu o card passa do gate e leva 403 do `decidePlan` (o responsável e outro funcionário); o card segue esperando a decisão', async () => {
    rig = await club('gate-403');
    const { id, work } = await rig.begin({ planFirst: true });
    await rig.endTurn(work);
    for (const [staffId, session] of [['ana-1', work], ['rui-1', 'rui-s']] as const) {
      const r = await post(local, route(id), { decision: 'approve' }, withToken(rig.tokenOf(staffId, session)));
      expect(r.status, staffId).toBe(403);
      expect(r.body.error, staffId).not.toBe(SO_PELO_CLUB);
    }
    expect(await rig.get(id)).toMatchObject({ status: 'planning', planWait: { to: 'manager' } });
  });

  it('o gate segue barrando: sem token 401, token inventado 401, token de outro projeto 403, e sem o `x-myco` nem chega (o card segue esperando)', async () => {
    rig = await club('gate-barra');
    const { id, work } = await rig.begin({ planFirst: true });
    await rig.endTurn(work);
    expect((await post(local, route(id), { decision: 'approve' }, STAFF)).status).toBe(401);
    expect((await post(local, route(id), { decision: 'approve' }, withToken('f'.repeat(64)))).status).toBe(401);
    expect((await post(local, route(id), { decision: 'approve' }, withToken(rig.tokenOf('gio-1', 'gio-s', 'p2')))).status).toBe(403);
    expect((await post(local, route(id), { decision: 'approve' }, { 'x-myco-token': rig.tokenOf('gio-1', 'gio-s') })).status).toBeGreaterThanOrEqual(400);
    expect((await rig.get(id)).status).toBe('planning');
  });

  it.skipIf(process.platform === 'darwin')('pela sandbox do Codex (127.0.0.2): o gestor aprova no projeto da própria conversa; em outro projeto, 403', async () => {
    if (!sandbox) return; // sem o alias 127.0.0.2, nada a provar aqui
    rig = await club('gate-sandbox', { engine: 'codex' });
    const { id, work } = await rig.begin({ planFirst: true });
    await rig.endTurn(work);
    expect((await post(sandbox, route(id, 'p2'), { decision: 'approve' }, withToken(rig.tokenOf('gio-1', 'gio-s')))).status).toBe(403);
    expect((await rig.get(id)).status).toBe('planning');
    const r = await post(sandbox, route(id), { decision: 'approve' }, withToken(rig.tokenOf('gio-1', 'gio-s')));
    expect(r.body.error).toBeUndefined();
    expect(r).toMatchObject({ status: 200, body: { status: 'doing' } });
  });
});