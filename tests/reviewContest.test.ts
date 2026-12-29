import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ESCALATE_AFTER_MS } from '../server/retryPolicy';
import { contestItems, declaresUnprovable, keptContestIds, parseContestAnswer, replyLineFor } from '../server/reviewBlockers';
import { TaskConflictError, TaskError, TaskForbiddenError, TaskService, stuckState } from '../server/tasks';
import type { Engine, Rejection, StaffProfile } from '../shared/model';
import { BLOCK } from './support/reviewText';
import { removeTemp } from './support/tmp';

// Contestação da reprovação (t-973be5): o card reprovado cujo executor reentrega SEM editar nada nessa rodada não volta a "revisão" como rodada nova. Fica em "fazendo" com `Task.contest`, o revisor
// que reprovou recebe só a resposta, item a item, e mantém ou retira cada 🔴: retirou todos, aprovado; manteve algum, volta ao executor como ajuste; o segundo impasse no mesmo item vai a Aguardar,
// para quem pediu decidir. Não conta no limite de revisões automáticas nem grava reprovação nova. Repositórios git de verdade (a prova de "sem edição" é o que o git e o disco dizem).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-contest-'));
});
afterAll(() => removeTemp(root));

const MIN = 60_000;
const later = (min: number) => new Date(Date.now() + min * MIN);
const PAST = '2020-01-01T00:00:00';
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: PAST, GIT_COMMITTER_DATE: PAST } }).toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
const R1 = 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug';
const R2 = 'R2 | b.ts:2 | sem teste | existir tests/b.test.ts verde | bug';
const REJECT = ['REPROVADO', '', '🔴 a.ts:1 quebra com lista vazia', '', '🔴 b.ts:2 sem teste', '', block(R1, R2)].join('\n');
const CONTEST = ['R1: feito — a prova já existia em .myco/prints/lista-vazia.png (print de 22/11)', 'R2: não feito — o teste está em tests/b.test.ts:4, o diff não mostra porque já estava commitado'].join('\n');

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, reportsTo: [], ...extra }) as StaffProfile;

async function club(dirName: string, reviewerEngine: Engine = 'claude', opts: { repo?: boolean } = {}) {
  const dir = path.join(root, dirName);
  await fs.mkdir(dir, { recursive: true });
  if (opts.repo !== false) {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    git(dir, 'add', 'a.ts');
    git(dir, 'commit', '-q', '-m', 'base');
  }
  const people: Record<string, StaffProfile> = {
    'ana-1': profile('ana-1', 'Ana'),
    'rev-1': profile('rev-1', 'Rui', { role: 'Revisor', engine: reviewerEngine }),
    'gio-1': profile('gio-1', 'Giovana', { role: 'Orquestradora' }),
  };
  const h = {
    sent: [] as Array<{ staffId: string; session: string; text: string; reviewOnly: boolean | undefined }>,
    sentTo: [] as Array<{ session: string; text: string }>,
    notified: [] as Array<{ staffId: string; text: string }>,
    said: new Map<string, string>(),
    working: new Set<string>(),
    /** A próxima conversa nova da contestação falha (limite de consumo): o tick tenta de novo. */
    failContest: false,
    n: 0,
  };
  const make = () =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text, _force, _override, reviewOnly) => {
        if (h.failContest && /^\[Contestação/.test(text)) {
          h.failContest = false;
          throw new Error('limite de consumo');
        }
        const session = `${staffId}-${++h.n}`;
        h.sent.push({ staffId, session, text, reviewOnly });
        return session;
      },
      sendTo: async (_p, session, _staff, text) => {
        h.sentTo.push({ session, text });
        return session;
      },
      branchFor: async () => null,
      isWorking: (_p, _s, except) => {
        const skip = typeof except === 'string' ? [except] : [...(except ?? [])];
        return [...h.working].some((s) => !skip.includes(s));
      },
      isSessionWorking: () => false,
      lastText: (session) => h.said.get(session) ?? null,
      notify: async (_p, staffId, text) => {
        h.notified.push({ staffId, text });
      },
      hasAsk: () => false,
      answerAsk: () => false,
      awaitingLimit: async () => false,
      apiUrl: 'http://127.0.0.1:4848',
      sandboxApiUrl: 'http://127.0.0.2:4848',
      log: () => {},
    });
  const b = {
    dir,
    h,
    people,
    svc: make(),
    restart() {
      b.svc = make();
    },
    get: async (id: string) => (await b.svc.list('p'))!.find((t) => t.id === id)!,
  };
  return b;
}
type Club = Awaited<ReturnType<typeof club>>;

/** A Ana começa a tarefa (pedida pela Giovana, ou pelo dono), edita e a conversa de trabalho dela abre. O revisor é o Rui. */
async function begin(b: Club, requested = false) {
  const input = { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' };
  const t = (requested ? await b.svc.create('p', input, 'gio-1', 'gio-s') : await b.svc.create('p', input))!;
  await b.svc.start('p', t.id);
  const work = (await b.get(t.id)).sessionId!;
  await edit(b, work);
  return { id: t.id, work };
}

/** O Club vê a Ana editar `a.ts` pela ferramenta de edição. */
const edit = (b: Club, work: string) => b.svc.onCodeEdit({ sessionId: work, projectId: 'p', staffId: 'ana-1', engine: 'claude', cwd: b.dir, files: [path.join(b.dir, 'a.ts')], request: null });

/** A Ana termina o turno dizendo `said`: o card vai a revisão e o Rui recebe o pedido da rodada. */
async function deliver(b: Club, id: string, work: string, said: string) {
  b.h.said.set(work, said);
  await b.svc.onTurnDone(work);
  return (await b.get(id)).review!.sessionId;
}

/** O Rui responde (a revisão da rodada, ou a conversa curta da contestação). */
async function answer(b: Club, session: string, text: string) {
  b.h.said.set(session, text);
  await b.svc.onTurnDone(session);
}

/** A primeira rodada até a reprovação: a Ana entrega, o Rui reprova com R1 e R2. */
async function rejected(b: Club, requested = false) {
  const { id, work } = await begin(b, requested);
  const review = await deliver(b, id, work, 'Fiz a tela.');
  await answer(b, review, REJECT);
  return { id, work, review };
}

const contestsTo = (b: Club) => b.h.sent.filter((s) => s.staffId === 'rev-1' && /^\[Contestação/.test(s.text));
const reviewRequests = (b: Club) => b.h.sent.filter((s) => s.staffId === 'rev-1' && /^\[Revisão da tarefa/.test(s.text));
const toWork = (b: Club, work: string) => b.h.sentTo.filter((m) => m.session === work);

/** A Ana responde ao ajuste SEM editar nada e o card vira contestação; devolve a conversa curta do Rui. */
async function contested(b: Club, id: string, work: string, said = CONTEST) {
  b.h.said.set(work, said);
  await b.svc.onTurnDone(work);
  const t = await b.get(id);
  return { t, session: t.contest?.sessionId ?? '' };
}

describe.each<Engine>(['claude', 'codex'])('contestação da reprovação, revisor no %s', (engine) => {
  it('1) reentrega depois da reprovação sem edição: o card fica em "fazendo" com a contestação exposta, sem rodada nova nem reprovação nova', async () => {
    const b = await club(`c1-${engine}`, engine);
    const { id, work } = await rejected(b);
    const before = await b.get(id);
    expect(before).toMatchObject({ status: 'doing', reviewRounds: 1, reworkRounds: 1 });
    const deliveryAt = before.delivery!.at;

    const { t } = await contested(b, id, work);
    expect(t.status).toBe('doing');
    expect(t.contest).toMatchObject({
      round: 1,
      at: expect.any(String),
      reviewer: { staffId: 'rev-1', name: 'Rui' },
      sessionId: expect.any(String),
      reply: CONTEST,
      items: [
        { id: 'R1', where: 'a.ts:1', problem: 'quebra com lista vazia', answer: 'R1: feito — a prova já existia em .myco/prints/lista-vazia.png (print de 22/11)' },
        { id: 'R2', where: 'b.ts:2', problem: 'sem teste', answer: expect.stringContaining('R2: não feito — o teste está em tests/b.test.ts:4') },
      ],
    });
    // Nada de rodada nova: a entrega é a mesma, as contagens não andam, a reprovação não se repete e o card nunca voltou a "revisão".
    expect(t.delivery!.at).toBe(deliveryAt);
    expect(t.reviewRounds).toBe(1);
    expect(t.reworkRounds).toBe(1);
    expect(t.rejections).toHaveLength(1);
    const afterReject = t.history.slice(t.history.findIndex((h) => /^reprovada por /.test(h.note ?? '')));
    expect(afterReject.map((h) => h.status)).not.toContain('review');
    expect(t.history.filter((h) => /^reprovada por /.test(h.note ?? ''))).toHaveLength(1);
    expect(reviewRequests(b)).toHaveLength(1);
    // A API de tarefas devolve o estado (a tela o lê), e a parada fala a mesma língua.
    expect(((await b.svc.list('p'))!.find((x) => x.id === id) as { contest?: unknown }).contest).toBeTruthy();
    expect(stuckState(t)).toMatchObject({ humanAction: null, selfHeals: true, reason: expect.stringContaining('contestou a reprovação sem editar') });
  });

  it('2) o revisor recebe só a contestação (a resposta item a item), numa conversa curta só de leitura, sem o diff nem o pedido de revisão inteiro', async () => {
    const b = await club(`c2-${engine}`, engine);
    const { id, work } = await rejected(b);
    await contested(b, id, work);
    const [msg] = contestsTo(b);
    expect(msg).toBeDefined();
    expect(msg!.reviewOnly).toBe(true);
    expect(msg!.text).toContain('SEM editar nenhum arquivo');
    expect(msg!.text).toContain('Não é uma rodada nova de revisão');
    expect(msg!.text).toContain('R1 · a.ts:1 — quebra com lista vazia');
    expect(msg!.text).toContain('R2 · b.ts:2 — sem teste');
    expect(msg!.text).toContain('“R1: feito — a prova já existia em .myco/prints/lista-vazia.png (print de 22/11)”');
    expect(msg!.text).toContain('`R1: MANTIDO — ');
    expect(msg!.text).toContain('`R1: RETIRADO — ');
    // Não é o pedido de revisão: nada de diff, critério de aceite, rubrica nem bloco novo de bloqueadores.
    expect(msg!.text).not.toContain('git diff');
    expect(msg!.text).not.toContain('Critério de aceite');
    expect(msg!.text).not.toContain('Rodada anterior');
    expect(msg!.text).not.toContain('[BLOQUEADORES]');
    expect(msg!.text.length).toBeLessThan(3000);
    expect(reviewRequests(b)).toHaveLength(1); // só a 1ª rodada
  });

  it('3a) o revisor retirou todos os 🔴: aprovado pelo fluxo normal (pronto), sem rodada nova nem reprovação nova', async () => {
    const b = await club(`c3a-${engine}`, engine);
    const { id, work } = await rejected(b, true);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'R1: RETIRADO — vi o print em .myco/prints/lista-vazia.png, cobre o caso\nR2: **RETIRADO** — o teste existe em tests/b.test.ts:4');
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.contest).toBeUndefined();
    expect(t.history.at(-1)!.note).toBe('aprovada por Rui');
    expect(t.reviewRounds).toBe(1);
    expect(t.reworkRounds).toBe(1);
    expect(t.rejections).toHaveLength(1);
    expect(t.rejections![0]!.contested).toMatchObject({ items: [{ id: 'R1', decision: 'withdraw', reason: expect.stringContaining('vi o print') }, { id: 'R2', decision: 'withdraw' }] });
    expect(reviewRequests(b)).toHaveLength(1);
    expect(toWork(b, work)).toHaveLength(1); // só o ajuste da reprovação; nada voltou ao executor
  });

  it('3b) o revisor manteve algum 🔴: volta ao executor com o motivo, como ajuste; o que foi retirado só é avisado', async () => {
    const b = await club(`c3b-${engine}`, engine);
    const { id, work } = await rejected(b);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'R1: MANTIDO — o print é de outra tela, não prova a lista vazia; rode tests/a.test.ts\nR2: RETIRADO — achei o teste em tests/b.test.ts:4');
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'doing', reviewRounds: 1, reworkRounds: 1 });
    expect(t.contest).toBeUndefined();
    expect(t.rejections).toHaveLength(1);
    expect(t.rejections![0]!.contested).toMatchObject({
      at: expect.any(String),
      items: [{ id: 'R1', decision: 'keep', reason: expect.stringContaining('o print é de outra tela') }, { id: 'R2', decision: 'withdraw' }],
    });
    const msg = toWork(b, work).at(-1)!.text;
    expect(msg).toContain('[Revisão da tarefa "Tela"]');
    expect(msg).toContain('Rui conferiu a sua contestação da reprovação 1');
    expect(msg).toContain('MANTEVE este 🔴');
    expect(msg).toContain('- [ ] R1 · a.ts:1 — quebra com lista vazia');
    expect(msg).toContain('Como provar: rodar tests/a.test.ts e ficar verde');
    expect(msg).toContain('Por que ele mantém: o print é de outra tela');
    expect(msg).toContain('Ele RETIROU (não precisa fazer): R2 — achei o teste em tests/b.test.ts:4');
    expect(msg).toContain('o segundo impasse no mesmo item vai a quem pediu a tarefa');
    expect(msg).not.toContain('- [ ] R2');
    expect(reviewRequests(b)).toHaveLength(1);
    expect(t.history.filter((h) => /^reprovada por /.test(h.note ?? ''))).toHaveLength(1);
  });

  it('4) o segundo impasse no mesmo item (contesta de novo sem editar): Aguardar para quem pediu, com os dois lados, sem conversa nova nem rodada', async () => {
    const b = await club(`c4-${engine}`, engine);
    const { id, work } = await rejected(b, true);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'R1: MANTIDO — o print é de outra tela, rode tests/a.test.ts\nR2: RETIRADO — achei o teste');
    expect(contestsTo(b)).toHaveLength(1);
    b.h.notified.length = 0;

    b.h.said.set(work, 'R1: não feito — insisto: o print de 22/11 prova a lista vazia, é a mesma tela');
    await b.svc.onTurnDone(work);
    const t = await b.get(id);
    expect(t.status).toBe('waiting');
    expect(t.contest).toBeUndefined();
    expect(t.waitReason).toContain('segundo impasse no mesmo item');
    expect(t.waitReason).toContain('contestou de novo sem editar');
    expect(t.waitReason).toContain('R1: revisor “o print é de outra tela, rode tests/a.test.ts”');
    expect(t.waitReason).toContain('responsável “R1: não feito — insisto: o print de 22/11 prova a lista vazia');
    expect(contestsTo(b)).toHaveLength(1); // sem laço: nenhuma contestação nova
    expect(reviewRequests(b)).toHaveLength(1);
    expect(t).toMatchObject({ reviewRounds: 1, reworkRounds: 1 });
    expect(t.rejections).toHaveLength(1);
    // Quem pediu (Giovana) é avisada na conversa dela, com os dois lados e o que fazer.
    expect(b.h.notified).toHaveLength(1);
    expect(b.h.notified[0]!.staffId).toBe('gio-1');
    expect(b.h.notified[0]!.text).toContain('segundo impasse no mesmo item');
    expect(b.h.notified[0]!.text).toContain('revisor — “o print é de outra tela, rode tests/a.test.ts”; responsável — “R1: não feito — insisto');
    expect(b.h.notified[0]!.text).toContain(`/tasks/${id}/cancel-request`);
    expect(b.h.notified[0]!.text).toContain('o dono');
  });

  it('4b) pedida pelo dono (sem gestor): Aguardar com o motivo, sem aviso a ninguém; o dono decide pelo quadro', async () => {
    const b = await club(`c4b-${engine}`, engine);
    const { id, work } = await rejected(b, false);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'R1: MANTIDO — falta o teste\nR2: MANTIDO — falta o teste');
    b.h.said.set(work, 'R1: feito — está lá\nR2: feito — está lá');
    await b.svc.onTurnDone(work);
    const t = await b.get(id);
    expect(t.status).toBe('waiting');
    expect(t.waitReason).toContain('R1: revisor “falta o teste” | responsável “R1: feito — está lá”');
    expect(t.waitReason).toContain('R2: revisor “falta o teste” | responsável “R2: feito — está lá”');
    expect(b.h.notified).toHaveLength(0);
    expect(stuckState(t)).toMatchObject({ humanAction: 'decide', reason: expect.stringContaining('em Aguardar: segundo impasse no mesmo item') });
  });

  it('5) a contestação não conta no limite de 3 revisões automáticas: com o card no limite, ela ainda corre; nada de "limite atingido"', async () => {
    const b = await club(`c5-${engine}`, engine);
    const { id, work } = await rejected(b);
    // Duas rodadas de revisão já gastas além da 1ª: o próximo pedido de revisão seria barrado pelo limite.
    await b.svc.list('p');
    const file = path.join(b.dir, '.myco', 'tasks.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { tasks?: Array<{ id: string; reviewRounds?: number }> } | Array<{ id: string; reviewRounds?: number }>;
    const list = Array.isArray(raw) ? raw : raw.tasks!;
    list.find((t) => t.id === id)!.reviewRounds = 3;
    await fs.writeFile(file, JSON.stringify(raw));
    b.restart();

    const { t, session } = await contested(b, id, work);
    expect(t.contest).toBeTruthy();
    expect(t.reviewRounds).toBe(3);
    expect(t.history.map((h) => h.note ?? '').some((n) => /limite de \d+ revisões/.test(n))).toBe(false);
    await answer(b, session, 'R1: RETIRADO — ok\nR2: RETIRADO — ok');
    const done = await b.get(id);
    expect(done.status).toBe('done');
    expect(done.reviewRounds).toBe(3);
    expect(done.rejections).toHaveLength(1);
  });

  it('6) reentrega COM edição (a ferramenta de edição, ou o disco) segue o fluxo atual: rodada nova de revisão, sem contestação', async () => {
    const tool = await club(`c6a-${engine}`, engine);
    const a = await rejected(tool);
    await edit(tool, a.work); // o Club vê a edição depois da reprovação
    tool.h.said.set(a.work, 'R1: feito — a.ts:1\nR2: feito — b.ts:2');
    await tool.svc.onTurnDone(a.work);
    const t1 = await tool.get(a.id);
    expect(t1.status).toBe('review');
    expect(t1.contest).toBeUndefined();
    expect(t1.reviewRounds).toBe(2);
    expect(reviewRequests(tool)).toHaveLength(2);
    expect(contestsTo(tool)).toHaveLength(0);

    // Edição por shell, que o Club não vê pela ferramenta: o git a pega (arquivo mexido depois da reprovação).
    const disk = await club(`c6b-${engine}`, engine);
    const d = await rejected(disk);
    await sleep(60);
    await fs.writeFile(path.join(disk.dir, 'a.ts'), 'export const a = 2;\n');
    disk.h.said.set(d.work, 'R1: feito — a.ts:1\nR2: feito — b.ts:2');
    await disk.svc.onTurnDone(d.work);
    const t2 = await disk.get(d.id);
    expect(t2.status).toBe('review');
    expect(t2.contest).toBeUndefined();
    expect(t2.reviewRounds).toBe(2);
    expect(contestsTo(disk)).toHaveLength(0);

    // Edição e depois contestação do que sobrou também é entrega: a edição da rodada manda.
    const mixed = await club(`c6c-${engine}`, engine);
    const m = await rejected(mixed);
    await edit(mixed, m.work);
    mixed.h.said.set(m.work, 'R1: feito — a.ts:1\nR2: não feito — o teste já existia');
    await mixed.svc.onTurnDone(m.work);
    expect((await mixed.get(m.id)).status).toBe('review');
  });

  it('sem prova de ausência (projeto fora do git) a reentrega segue como entrega, como o "sem código"', async () => {
    const b = await club(`semgit-${engine}`, engine, { repo: false });
    const { id, work } = await rejected(b);
    b.h.said.set(work, CONTEST);
    await b.svc.onTurnDone(work);
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.contest).toBeUndefined();
    expect(contestsTo(b)).toHaveLength(0);
  });
});

describe('contestação: o que não muda e as bordas', () => {
  it('a primeira entrega sem código segue a regra "sem código" (não é contestação); nada de reprovação, nada de contestação', async () => {
    const b = await club('semcodigo');
    const t = (await b.svc.create('p', { acceptance: '1. ok', title: 'Análise', description: 'Diga', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await b.svc.start('p', t.id);
    const work = (await b.get(t.id)).sessionId!;
    b.h.said.set(work, 'Respondi.');
    await b.svc.onTurnDone(work);
    const now = await b.get(t.id);
    expect(now.status).toBe('doing');
    expect(now.noCode).toBeTruthy();
    expect(now.contest).toBeUndefined();
    expect(contestsTo(b)).toHaveLength(0);
  });

  it('o revisor responde fora do formato: pede UMA vez de novo e, sem as linhas, o card vai a Aguardar; nada é retirado por omissão', async () => {
    const b = await club('formato');
    const { id, work } = await rejected(b, true);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'Tudo certo, pode seguir.');
    expect(b.h.sentTo.filter((m) => m.session === session)).toHaveLength(1);
    expect(b.h.sentTo.find((m) => m.session === session)!.text).toContain('Faltou a linha de R1, R2.');
    expect((await b.get(id)).status).toBe('doing');
    expect((await b.get(id)).contest?.reasked).toBe(true);
    // Responde só R1: R2 segue faltando, e o re-pedido não se repete.
    await answer(b, session, 'R1: RETIRADO — ok');
    const t = await b.get(id);
    expect(t.status).toBe('waiting');
    expect(t.waitReason).toContain('o revisor não respondeu MANTIDO ou RETIRADO para R2');
    expect(b.h.sentTo.filter((m) => m.session === session)).toHaveLength(1);
    expect(b.h.notified.at(-1)!.text).toContain('a contestação não foi decidida');
  });

  it('duas linhas que se contradizem no mesmo item contam como falta (nada se decide por omissão)', async () => {
    const parsed = parseContestAnswer('R1: MANTIDO — a\nR1: RETIRADO — b\nR2: RETIRADO — c', ['R1', 'R2']);
    expect(parsed.missing).toEqual(['R1']);
    expect(parsed.decisions.get('R2')).toEqual({ keep: false, reason: 'c' });
  });

  it('o revisor não responde em 30 min: Aguardar com o lado do responsável; o tick não mexe antes disso', async () => {
    const b = await club('prazo');
    const { id, work } = await rejected(b, true);
    await contested(b, id, work);
    await b.svc.tick(later(10));
    expect((await b.get(id)).status).toBe('doing'); // dentro do prazo
    await b.svc.tick(later(ESCALATE_AFTER_MS / MIN + 1));
    const t = await b.get(id);
    expect(t.status).toBe('waiting');
    expect(t.contest).toBeUndefined();
    expect(t.waitReason).toContain('contestação sem decisão de Rui (ninguém decidiu em 30 min)');
    expect(t.waitReason).toContain('responsável “R1: feito — a prova já existia');
    expect(b.h.notified.at(-1)).toMatchObject({ staffId: 'gio-1' });
    expect(t.reviewRounds).toBe(1);
  });

  it('a conversa curta não abriu (limite de consumo): fica com a marca e o backoff, o tick abre depois, e a contestação segue', async () => {
    const b = await club('abrir');
    const { id, work } = await rejected(b);
    b.h.failContest = true;
    const { t } = await contested(b, id, work);
    expect(t.contest!.sessionId).toBeUndefined();
    expect(t.contest!.retry).toMatchObject({ attempts: 1 });
    expect(contestsTo(b)).toHaveLength(0);
    await b.svc.tick(later(5));
    const opened = await b.get(id);
    expect(opened.contest!.sessionId).toBeTruthy();
    expect(opened.contest!.retry).toBeUndefined();
    expect(contestsTo(b)).toHaveLength(1);
  });

  it('o Club reinicia com a contestação aberta: a conversa curta é reconhecida e a resposta do revisor decide', async () => {
    const b = await club('reinicio');
    const { id, work } = await rejected(b);
    const { session } = await contested(b, id, work);
    b.restart();
    await answer(b, session, 'R1: RETIRADO — ok\nR2: RETIRADO — ok');
    expect((await b.get(id)).status).toBe('done');
  });

  it('o fim de turno e a varredura chegando juntos decidem uma vez só (um ajuste, não dois)', async () => {
    const b = await club('dupla');
    const { id, work } = await rejected(b);
    const { session } = await contested(b, id, work);
    b.h.said.set(session, 'R1: MANTIDO — falta a prova\nR2: MANTIDO — falta a prova');
    const before = toWork(b, work).length;
    await Promise.all([b.svc.onTurnDone(session), b.svc.onTurnDone(session), b.svc.tick(later(1))]);
    expect(toWork(b, work).length - before).toBe(1);
    expect((await b.get(id)).rejections![0]!.contested!.items).toHaveLength(2);
  });

  it('com a contestação aberta a órfã não retoma a conversa nem entrega: o card espera o revisor', async () => {
    const b = await club('orfa');
    const { id, work } = await rejected(b);
    await contested(b, id, work);
    const before = toWork(b, work).length;
    await b.svc.tick(later(5)); // passa do ORPHAN_MS (2 min), dentro do prazo do revisor
    expect(toWork(b, work)).toHaveLength(before);
    expect((await b.get(id)).status).toBe('doing');
    expect((await b.get(id)).contest).toBeTruthy();
  });

  it('o ajuste da contestação mantida fica guardado com o executor ocupado em outra conversa, e o card volta a "revisão" até ele ir (como a reprovação)', async () => {
    const b = await club('ocupado');
    const { id, work } = await rejected(b);
    const { session } = await contested(b, id, work);
    b.h.working.add('outra-conversa-da-ana'); // a Ana está noutra conversa: o envio espera a vez dela
    const sentBefore = toWork(b, work).length;
    await answer(b, session, 'R1: MANTIDO — falta a prova\nR2: MANTIDO — falta a prova');
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.contest).toBeUndefined();
    expect(t.held).toHaveLength(1);
    expect(t.held![0]!.text).toContain('MANTEVE estes 🔴');
    expect(toWork(b, work)).toHaveLength(sentBefore);
    expect(t.rejections![0]!.contested!.items.every((i) => i.decision === 'keep')).toBe(true);
    expect(t.reviewRounds).toBe(1);
  });

  it('reprovação gravada sem bloco válido (card de antes da t-8934b8): um item só (GERAL), e o revisor responde GERAL', async () => {
    const b = await club('geral');
    const { id, work } = await begin(b);
    const review = await deliver(b, id, work, 'Fiz a tela.');
    await answer(b, review, 'REPROVADO\n🔴 a.ts:1 quebra com lista vazia' + BLOCK);
    // O Club não produz mais reprovação sem bloco (vira falha de protocolo, não rejeição): o card legado a tinha gravada assim, e a contestação segue lendo.
    const file = path.join(b.dir, '.myco', 'tasks.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { tasks?: Array<Record<string, any>> } | Array<Record<string, any>>;
    const legacy = (Array.isArray(raw) ? raw : raw.tasks!).find((t) => t.id === id)!;
    legacy.rejections[0] = { ...legacy.rejections[0], block: 'absent', blockers: [], raw: '🔴 a.ts:1 quebra com lista vazia' };
    await fs.writeFile(file, JSON.stringify(raw));
    b.restart();
    const { t, session } = await contested(b, id, work, 'Já estava feito: a prova está em .myco/prints/x.png');
    expect(t.contest!.items).toEqual([{ id: 'GERAL', where: '(texto do revisor)', problem: expect.stringContaining('a.ts:1 quebra com lista vazia'), answer: 'Já estava feito: a prova está em .myco/prints/x.png' }]);
    await answer(b, session, 'GERAL: RETIRADO — vi o print');
    expect((await b.get(id)).status).toBe('done');
  });

  it('outro revisor marcado no card (não o que reprovou): sem contestação, a reentrega segue como entrega', async () => {
    const b = await club('outro-revisor');
    const { id, work } = await rejected(b);
    const file = path.join(b.dir, '.myco', 'tasks.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { tasks?: Array<{ id: string; reviewerId?: string }> } | Array<{ id: string; reviewerId?: string }>;
    const list = Array.isArray(raw) ? raw : raw.tasks!;
    list.find((t) => t.id === id)!.reviewerId = 'gio-1';
    await fs.writeFile(file, JSON.stringify(raw));
    b.restart();
    b.h.said.set(work, CONTEST);
    await b.svc.onTurnDone(work);
    expect((await b.get(id)).status).toBe('review');
    expect(contestsTo(b)).toHaveLength(0);
  });
});

const callerOf = (staffId: string) => ({ staffId, projectId: 'p', sessionId: `c-${staffId}`, engine: 'claude' as const, sandbox: false });

/** O card em impasse, pedido pela Giovana: a Ana contestou, o Rui manteve R1 e R2 e a Ana contestou de novo sem editar (o segundo impasse). Os dois avisos ficam em `b.h.notified`. */
async function impasse(b: Club) {
  const { id, work } = await rejected(b, true);
  const { session } = await contested(b, id, work);
  await answer(b, session, 'R1: MANTIDO — o print é de outra tela, rode tests/a.test.ts\nR2: MANTIDO — falta o teste');
  b.h.said.set(work, 'R1: feito — insisto, o print prova\nR2: feito — o teste existe');
  await b.svc.onTurnDone(work);
  const t = await b.get(id);
  expect(t.status).toBe('waiting');
  return { id, work };
}

describe('impasse: quem pediu a tarefa decide pela API, sem depender do dono (t-a4664c)', () => {
  it('o card em Aguardar leva o impasse (os dois lados) e o aviso a quem pediu mostra a rota, a ferramenta e o dono como alternativa', async () => {
    const b = await club('i0');
    const { id } = await impasse(b);
    const t = await b.get(id);
    expect(t.impasse).toMatchObject({ round: 1, why: 'repeated', reviewer: { staffId: 'rev-1', name: 'Rui' }, items: [{ id: 'R1', reason: 'o print é de outra tela, rode tests/a.test.ts' }, { id: 'R2' }] });
    const text = b.h.notified.at(-1)!.text;
    expect(text).toContain(`/tasks/${id}/impasse`);
    expect(text).toContain('"decision": "accept"');
    expect(text).toContain('"decision": "return"');
    expect(text).toContain('mcp__myco-tarefa__tarefa_decidir_impasse');
    expect(text).toContain('mcp__myco-tarefa__tarefa_pedir_cancelamento');
    expect(text).toContain(`/tasks/${id}/cancel-request`);
    expect(text).toContain('sem depender do dono');
    expect(text).not.toContain('só o dono dá o card por pronto');
    expect(text).toContain('O dono também pode decidir pelo quadro');
  });

  it('gestor no Codex: o aviso leva só o curl (o MCP é do Claude), com a mesma rota', async () => {
    const b = await club('i0-codex');
    b.people['gio-1'] = profile('gio-1', 'Giovana', { role: 'Orquestradora', engine: 'codex' });
    const { id } = await impasse(b);
    const text = b.h.notified.at(-1)!.text;
    expect(text).toContain(`http://127.0.0.2:4848/api/projects/p/tasks/${id}/impasse`);
    expect(text).not.toContain('mcp__myco-tarefa');
  });

  it('1) "accept": o responsável tem razão, o card segue o approve de sempre (aqui sem worktree: pronto), com quem decidiu, a decisão e o motivo no histórico', async () => {
    const b = await club('i1');
    const { id, work } = await impasse(b);
    const sentBefore = toWork(b, work).length;
    const out = await b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'accept', reason: 'o print de 22/11 prova a lista vazia' });
    expect(out).toMatchObject({ status: 'done', reviewRounds: 1, reworkRounds: 1 });
    expect(out!.impasse).toBeUndefined();
    expect(out!.waitReason ?? null).toBeNull();
    const notes = out!.history.map((h) => h.note ?? '');
    const decision = notes.findIndex((n) => n === 'impasse: Giovana decidiu que o responsável tem razão (R1, R2): o print de 22/11 prova a lista vazia; a aprovação segue');
    expect(decision).toBeGreaterThan(-1);
    expect(notes.indexOf('aprovada por Giovana')).toBeGreaterThan(decision);
    expect(out!.history.at(decision)!.status).toBe('review');
    // Nenhuma reprovação nova nem ajuste ao responsável: a decisão é a aprovação.
    expect(out!.rejections).toHaveLength(1);
    expect(toWork(b, work)).toHaveLength(sentBefore);
  });

  it('1b) o dono, pelo Claudio’s Club (sem token), também decide', async () => {
    const b = await club('i1b');
    const { id } = await impasse(b);
    const out = await b.svc.decideImpasse('p', id, null, true, { decision: 'accept', reason: 'conferi o código' });
    expect(out).toMatchObject({ status: 'done' });
    expect(out!.history.map((h) => h.note ?? '')).toContain('impasse: o usuário decidiu que o responsável tem razão (R1, R2): conferi o código; a aprovação segue');
  });

  it('2) "return": os itens em disputa vão ao responsável como ajuste, o card volta a "fazendo", a rodada conta e o motivo fica no histórico', async () => {
    const b = await club('i2');
    const { id, work } = await impasse(b);
    const sentBefore = toWork(b, work).length;
    const out = await b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'return', reason: 'rode tests/a.test.ts de verdade' });
    expect(out).toMatchObject({ status: 'doing', reviewRounds: 1, reworkRounds: 2 });
    expect(out!.impasse).toBeUndefined();
    expect(out!.history.map((h) => h.note ?? '')).toContain('impasse: Giovana decidiu que o revisor tem razão (R1, R2): rode tests/a.test.ts de verdade; os itens voltam ao responsável');
    const sent = toWork(b, work);
    expect(sent).toHaveLength(sentBefore + 1);
    const msg = sent.at(-1)!.text;
    expect(msg).toContain('[Revisão da tarefa "Tela"]');
    expect(msg).toContain('Giovana (quem pediu a tarefa) decidiu o impasse da reprovação 1 a favor de Rui');
    expect(msg).toContain('- [ ] R1 · a.ts:1 — quebra com lista vazia');
    expect(msg).toContain('- [ ] R2 · b.ts:2 — sem teste');
    expect(msg).toContain('Como provar: rodar tests/a.test.ts e ficar verde');
    expect(msg).toContain('Revisor: o print é de outra tela, rode tests/a.test.ts');
    expect(msg).toContain('rode tests/a.test.ts de verdade');
    // Os itens ficam como mantidos nesta reprovação: contestar de novo sem editar volta ao mesmo impasse, a quem pediu.
    expect(out!.rejections).toHaveLength(1);
    expect(out!.rejections!.at(-1)!.contested!.items.map((i) => [i.id, i.decision])).toEqual([['R1', 'keep'], ['R2', 'keep']]);
    b.h.said.set(work, 'R1: feito — insisto\nR2: feito — insisto');
    await b.svc.onTurnDone(work);
    expect((await b.get(id)).status).toBe('waiting');
    expect((await b.get(id)).impasse).toBeDefined();
    // Com edição, é entrega normal: rodada nova de revisão.
    const c = await club('i2b');
    const x = await impasse(c);
    await c.svc.decideImpasse('p', x.id, callerOf('gio-1'), false, { decision: 'return', reason: 'edite' });
    await edit(c, x.work);
    c.h.said.set(x.work, 'R1: feito — a.ts:1\nR2: feito — b.ts:2');
    await c.svc.onTurnDone(x.work);
    expect(await c.get(x.id)).toMatchObject({ status: 'review', reviewRounds: 2 });
  });

  it('3) o responsável, o revisor e outro funcionário levam 403 e nada muda; card fora do impasse, 409; corpo inválido, 400; id inexistente, null', async () => {
    const b = await club('i3');
    const { id, work } = await rejected(b, true);
    const contesting = await contested(b, id, work);
    const before = JSON.stringify(await b.svc.list('p'));
    // Card em "fazendo" (contestação aberta): quem pediu leva 409.
    await expect(b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'accept', reason: 'x' })).rejects.toBeInstanceOf(TaskConflictError);
    await answer(b, contesting.session, 'R1: MANTIDO — a\nR2: MANTIDO — b');
    b.h.said.set(work, 'R1: feito — x\nR2: feito — y');
    await b.svc.onTurnDone(work);
    const waiting = JSON.stringify(await b.svc.list('p'));
    expect(before).not.toBe(waiting);
    for (const who of ['ana-1', 'rev-1', 'bia-1']) {
      await expect(b.svc.decideImpasse('p', id, callerOf(who), false, { decision: 'accept', reason: 'tento' }), who).rejects.toBeInstanceOf(TaskForbiddenError);
    }
    await expect(b.svc.decideImpasse('p', id, null, false, { decision: 'accept', reason: 'sem token' })).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(b.svc.decideImpasse('p', id, { ...callerOf('gio-1'), projectId: 'outro' }, false, { decision: 'accept', reason: 'token de outro projeto' })).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(JSON.stringify(await b.svc.list('p'))).toBe(waiting);
    for (const body of [{}, { decision: 'accept' }, { decision: 'accept', reason: '  ' }, { decision: 'approve', reason: 'x' }, { decision: 'accept', reason: 'x', extra: 1 }, null]) {
      await expect(b.svc.decideImpasse('p', id, callerOf('gio-1'), false, body), JSON.stringify(body)).rejects.toBeInstanceOf(TaskError);
    }
    expect(JSON.stringify(await b.svc.list('p'))).toBe(waiting);
    expect(await b.svc.decideImpasse('p', 't-000000', callerOf('gio-1'), false, { decision: 'accept', reason: 'x' })).toBeNull();
    // Decidido uma vez, a segunda decisão (o mesmo gestor de novo) é 409.
    await b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'accept', reason: 'conferi' });
    await expect(b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'return', reason: 'de novo' })).rejects.toBeInstanceOf(TaskConflictError);
  });

  it('card pedido pelo dono (sem gestor): nenhum funcionário decide pela rota (403); o dono, pelo quadro, segue como antes', async () => {
    const b = await club('i3b');
    const { id, work } = await rejected(b, false);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'R1: MANTIDO — a\nR2: MANTIDO — b');
    b.h.said.set(work, 'R1: feito — x\nR2: feito — y');
    await b.svc.onTurnDone(work);
    expect((await b.get(id)).impasse).toBeDefined();
    await expect(b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'accept', reason: 'tento' })).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(await b.svc.decideImpasse('p', id, null, true, { decision: 'return', reason: 'edite' })).toMatchObject({ status: 'doing' });
  });

  it('o dono devolve o card pelo quadro: o impasse some junto com o Aguardar', async () => {
    const b = await club('i4');
    const { id } = await impasse(b);
    const moved = await b.svc.update('p', id, { status: 'doing' });
    expect(moved!.status).toBe('doing');
    expect(moved!.impasse).toBeUndefined();
    await expect(b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'accept', reason: 'tarde' })).rejects.toBeInstanceOf(TaskConflictError);
  });

  it('a contestação que o revisor não decidiu (30 min) também vira impasse decidível por quem pediu', async () => {
    const b = await club('i5');
    const { id, work } = await rejected(b, true);
    await contested(b, id, work);
    await b.svc.tick(later(31));
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'waiting', impasse: { why: 'undecided', reviewer: { staffId: 'rev-1' } } });
    expect(t.impasse!.items.map((i) => i.id)).toEqual(['R1', 'R2']);
    expect((await b.svc.decideImpasse('p', id, callerOf('gio-1'), false, { decision: 'accept', reason: 'o responsável provou' }))!.status).toBe('done');
  });

  it('f-ad0206: o R1 mantido na reprovação 1, depois editado e reprovado de novo na rodada 2, abre contestação (o revisor lê a resposta nova), não Aguardar', async () => {
    const b = await club('i6');
    const { id, work } = await rejected(b, true);
    const { session } = await contested(b, id, work);
    await answer(b, session, 'R1: MANTIDO — o print é de outra tela\nR2: RETIRADO — achei o teste');
    // A Ana edita, reentrega (rodada 2) e o Rui reprova de novo com o mesmo R1.
    await edit(b, work);
    const review2 = await deliver(b, id, work, 'R1: feito — corrigi a.ts:1');
    await answer(b, review2, ['REPROVADO', '', '🔴 a.ts:1 ainda quebra', '', block('R1 | a.ts:1 | ainda quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug')].join('\n'));
    expect((await b.get(id)).rejections).toHaveLength(2);
    // Contestação sem edição: a primeira desta reprovação, então o revisor confere; nada de Aguardar.
    const { t } = await contested(b, id, work, 'R1: feito — a prova é a mesma, está em .myco/prints/lista-vazia.png');
    expect(t.status).toBe('doing');
    expect(t.contest).toMatchObject({ round: 2, items: [{ id: 'R1' }] });
    expect(t.impasse).toBeUndefined();
    expect(contestsTo(b)).toHaveLength(2);
  });
});

describe('contestação: funções puras', () => {
  const rej = (extra: Partial<Rejection> = {}): Rejection => ({
    round: 1,
    at: '2026-11-24T10:00:00.000Z',
    deliveryAt: '2026-11-24T09:00:00.000Z',
    reviewer: { staffId: 'rev-1', name: 'Rui', sessionId: 's' },
    block: 'ok',
    blockers: [
      { id: 'R1', where: 'a.ts:1', problem: 'p1', proof: 'x1' },
      { id: 'R2', where: 'b.ts:2', problem: 'p2', proof: 'x2' },
      { id: 'R10', where: 'c.ts:3', problem: 'p10', proof: 'x10' },
    ],
    ...extra,
  });

  it('a linha de cada item sai da resposta do executor (lista, negrito, caixa marcada), com as linhas seguintes e sem confundir R1 com R10', () => {
    const reply = ['Resumo: nada mudou.', '- [x] **R1**: feito — a prova existe', '  em .myco/prints/a.png', '', '2) nada', 'R10: não feito — por quê', 'R2 — feito — b.test.ts:4'].join('\n');
    expect(replyLineFor(reply, 'R1')).toBe('- [x] **R1**: feito — a prova existe em .myco/prints/a.png');
    expect(replyLineFor(reply, 'R10')).toBe('R10: não feito — por quê');
    expect(replyLineFor(reply, 'R2')).toBe('R2 — feito — b.test.ts:4');
    expect(replyLineFor('sem item nenhum', 'R1')).toBe('');
    expect(contestItems(rej(), reply).map((i) => [i.id, !!i.answer])).toEqual([['R1', true], ['R2', true], ['R10', true]]);
  });

  it('a resposta do revisor aceita a marcação comum e ignora id que não foi pedido', () => {
    const text = ['- **R1**: **MANTIDO** — falta a prova', 'r2 retirado: o teste existe', 'R9: MANTIDO — não é daqui', 'R10 : MANTIDOS — não conta (palavra errada)'].join('\n');
    const parsed = parseContestAnswer(text, ['R1', 'R2', 'R10']);
    expect(parsed.decisions.get('R1')).toEqual({ keep: true, reason: 'falta a prova' });
    expect(parsed.decisions.get('R2')).toEqual({ keep: false, reason: 'o teste existe' });
    expect(parsed.missing).toEqual(['R10']);
  });

  it('os ids mantidos de qualquer reprovação do card valem para o segundo impasse', () => {
    const kept = rej({ contested: { at: 'x', items: [{ id: 'R1', where: 'a', problem: 'p', answer: 'a', decision: 'keep' }, { id: 'R2', where: 'b', problem: 'p', answer: 'a', decision: 'withdraw' }] } });
    expect([...keptContestIds([kept, rej({ round: 2 })])]).toEqual(['R1']);
    expect([...keptContestIds(undefined)]).toEqual([]);
  });
});

// Prova inviável (t-a4ffae): o responsável declara `R1: prova inviável — …` ao contestar sem editar; o revisor que MANTÉM esse item leva o card ao impasse já na primeira contestação.
const UNPROVABLE = ['R1: prova inviável — só o dono tem o login do staging; nenhum agente consegue abrir a tela logada', 'R2: não feito — o teste está em tests/b.test.ts:4'].join('\n');

describe('declaresUnprovable', () => {
  it('lê a linha do item (markdown, caixa, hífen) e só ela', () => {
    expect(declaresUnprovable('R1: prova inviável — só o dono', 'R1')).toBe(true);
    expect(declaresUnprovable('- [ ] **R1**: Prova inviavel - login do dono', 'R1')).toBe(true);
    expect(declaresUnprovable('R1: feito — a prova inviável antes agora existe', 'R1')).toBe(false);
    expect(declaresUnprovable('R2: prova inviável — x', 'R1')).toBe(false);
    expect(declaresUnprovable('', 'R1')).toBe(false);
  });

  it('contestItems marca só o item declarado; reprovação antiga (sem base) segue lida', () => {
    const old = { round: 1, at: 'x', deliveryAt: null, reviewer: { staffId: 'r', name: 'Rui', sessionId: 's' }, block: 'ok', blockers: [{ id: 'R1', where: 'a.ts:1', problem: 'p', proof: 'q' }, { id: 'R2', where: 'b.ts:2', problem: 'p', proof: 'q' }] } as Rejection;
    const items = contestItems(old, UNPROVABLE);
    expect(items[0]).toMatchObject({ id: 'R1', inviable: true });
    expect(items[1]!.inviable).toBeUndefined();
  });
});

describe.each<Engine>(['claude', 'codex'])('prova inviável na contestação, revisor no %s', (engine) => {
  it('mantida pelo revisor: impasse na primeira contestação (Aguardar, quem pediu avisada), sem ajuste ao executor nem rodada nova', async () => {
    const b = await club(`u1-${engine}`, engine);
    const { id, work } = await rejected(b, true);
    const { t: opened, session } = await contested(b, id, work, UNPROVABLE);
    expect(opened.contest!.items.map((i) => i.inviable)).toEqual([true, undefined]);
    expect(contestsTo(b)[0]!.text).toContain('a prova só o dono consegue dar');
    b.h.notified.length = 0;

    await answer(b, session, 'R1: MANTIDO — o print do staging é a prova que o critério pede, e o dono pode abrir o deploy\nR2: RETIRADO — achei o teste');
    const t = await b.get(id);
    expect(t.status).toBe('waiting');
    expect(t.contest).toBeUndefined();
    expect(t.impasse).toMatchObject({ why: 'unprovable', round: 1, reviewer: { staffId: 'rev-1', name: 'Rui' }, items: [{ id: 'R1', decision: 'keep', inviable: true }] });
    expect(t.waitReason).toContain('declarou a prova inviável');
    expect(t.rejections).toHaveLength(1);
    expect(t.rejections![0]!.contested!.items.map((i) => i.decision)).toEqual(['keep', 'withdraw']);
    expect(t).toMatchObject({ reviewRounds: 1, reworkRounds: 1 });
    expect(toWork(b, work)).toHaveLength(1); // só o ajuste da reprovação: nada de ajuste novo
    expect(reviewRequests(b)).toHaveLength(1);
    expect(b.h.notified).toHaveLength(1);
    expect(b.h.notified[0]).toMatchObject({ staffId: 'gio-1' });
    expect(b.h.notified[0]!.text).toContain('primeira contestação');
  });

  it('retirada pelo revisor: aprovada como sempre; sem a declaração, manter volta ao executor (não é impasse)', async () => {
    const free = await club(`u2a-${engine}`, engine);
    const a = await rejected(free, true);
    const { session } = await contested(free, a.id, a.work, UNPROVABLE);
    await answer(free, session, 'R1: RETIRADO — só o dono consegue mesmo\nR2: RETIRADO — ok');
    expect(await free.get(a.id)).toMatchObject({ status: 'done' });

    const plain = await club(`u2b-${engine}`, engine);
    const c = await rejected(plain, true);
    const { session: s2 } = await contested(plain, c.id, c.work);
    await answer(plain, s2, 'R1: MANTIDO — rode tests/a.test.ts\nR2: RETIRADO — ok');
    const t = await plain.get(c.id);
    expect(t.status).toBe('doing');
    expect(t.impasse).toBeUndefined();
    expect(toWork(plain, c.work)).toHaveLength(2);
  });
});
