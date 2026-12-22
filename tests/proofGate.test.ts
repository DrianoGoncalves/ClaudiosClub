import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_REVIEW_ROUNDS, type DeliveryProofs, type StaffProfile, type TestRun } from '../shared/model';
import { generateProofs, type generateProofs as GenerateProofs } from '../server/deliveryProofs';
import { PROOF_MAX_TRIES } from '../server/retryPolicy';
import { TaskConflictError, TaskService, stuckState } from '../server/tasks';
import { themeCommand } from '../server/testScope';
import { removeTemp } from './support/tmp';

// t-ad6eef: a entrega só vai ao revisor com as provas (tsc e testes relacionados) rodadas. Prova que não rodou por causa passageira (fila da máquina, tempo, comando) deixa o card em Revisão na etapa
// "aguardando provas" (`Task.proofWait`) e o tick as refaz; a aprovação nesse estado é recusada (409); falha NOVA que toca a tarefa, ou provas que não terminam em PROOF_MAX_TRIES, devolvem ao responsável.

const gen = vi.hoisted(() => ({ queue: [] as Array<{ proofs: DeliveryProofs; testRun: TestRun | null }> }));
// As provas saem do que o teste enfileira (o que o `generateProofs` real devolveria); fila vazia, o real roda.
vi.mock('../server/deliveryProofs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../server/deliveryProofs')>();
  const real: typeof GenerateProofs = mod.generateProofs;
  return { ...mod, generateProofs: vi.fn(async (...args: Parameters<typeof GenerateProofs>) => (gen.queue.length ? gen.queue.shift()! : real(...args))) };
});

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-proofgate-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
beforeEach(() => {
  gen.queue.length = 0; // o que um teste enfileirou e não gastou não vaza para o seguinte
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const write = async (dir: string, file: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), text);
};
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();

const TSC = 'npm run typecheck';
const RELATED = 'npx vitest related src/feature.ts --run --passWithNoTests --maxWorkers=2';
const now = () => new Date().toISOString();
/** A hora das provas: depois da entrega (as de antes dela não valem para o pedido de revisão, ver reshProofs), e o teste monta as provas antes de entregar. */
const proofAt = () => new Date(Date.now() + 60_000).toISOString();
const ranOk = (): DeliveryProofs => ({
  at: proofAt(),
  typecheck: { status: 'ran', command: TSC, exitCode: 0, ms: 10 },
  tests: { status: 'ran', command: RELATED, exitCode: 0, ms: 10, counts: { passed: 5, failed: 0, total: 5 } },
});
/** O tsc não rodou por causa passageira; os testes passaram. */
const hung = (kind: 'queue' | 'timeout' | 'error', reason = 'a fila de validação da máquina não andou dentro do orçamento das provas (12 min)'): DeliveryProofs => ({
  at: proofAt(),
  typecheck: { status: 'unavailable', command: TSC, reason, transient: kind },
  tests: { status: 'ran', command: RELATED, exitCode: 0, ms: 10, counts: { passed: 5, failed: 0, total: 5 } },
});
/** Os testes falharam: uma falha só, com o peso dado (`new` + `touches` = nova e da tarefa). */
const failed = (baseline: 'new' | 'unknown', touches?: string): DeliveryProofs => ({
  at: proofAt(),
  typecheck: { status: 'ran', command: TSC, exitCode: 0, ms: 10 },
  tests: {
    status: 'ran',
    command: RELATED,
    exitCode: 1,
    ms: 10,
    counts: { passed: 5, failed: 1, total: 6 },
    failuresTotal: 1,
    failures: [{ id: 'tests/feature.test.ts > soma', file: 'tests/feature.test.ts', baseline, ...(touches && { touches }) }],
  },
});
const proof = (proofs: DeliveryProofs) => gen.queue.push({ proofs, testRun: null });
const later = (ms: number) => new Date(Date.now() + ms);
const HOUR = 3_600_000;

/** Ana executa, Rui revisa, Gio pediu. O projeto não tem git (o card não tem worktree): as provas vêm do `gen`. */
async function club(name: string, over: Partial<ConstructorParameters<typeof TaskService>[0]> = {}) {
  const dir = path.join(root, name);
  await write(dir, 'package.json', JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } }));
  await write(dir, 'src/feature.ts', 'export const feature = 1;\n');
  await write(dir, 'tests/feature.test.ts', "import { feature } from '../src/feature';\n");
  const profile = (id: string, extra: Partial<StaffProfile> = {}) => ({ id, name: id, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, reportsTo: [], engine: 'claude', ...extra }) as StaffProfile;
  const people: Record<string, StaffProfile> = {
    'gio-1': profile('gio-1', { name: 'Gio', role: 'Orquestrador' }),
    'ana-1': profile('ana-1', { name: 'Ana', reportsTo: ['gio-1'] }),
    'rui-1': profile('rui-1', { name: 'Rui', role: 'Revisor' }),
  };
  const sent: string[] = [];
  const sentTo: string[] = [];
  const told: string[] = [];
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, _staff, text) => (sent.push(text), `s-${sent.length}`),
    sendTo: async (_p, session, _staff, text) => (sentTo.push(text), session),
    branchFor: async () => null,
    isWorking: () => false,
    isSessionWorking: () => false,
    lastText: () => 'Pronto.',
    notify: async (_p, _staff, text) => void told.push(text),
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
    runTests: async (_cwd, command) => ({ command, ok: true, output: '', ms: 1, at: now(), exitCode: 0 }),
    ...over,
  });
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const file = path.join(dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    Object.assign(all.find((x) => x.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  const get = async (id: string) => (await svc.list('p'))!.find((x) => x.id === id)!;
  /** Entrega o card (o turno de Ana termina). `extra`: campos gravados no card antes da entrega. */
  const deliver = async (extra: Record<string, unknown> = {}) => {
    const t = (await svc.create('p', { title: 'Corrigir o X', description: 'Pedido', acceptance: 'O X funciona.', staffId: 'ana-1', reviewerId: 'rui-1' }, 'gio-1'))!;
    await svc.start('p', t.id); // s-1
    await patch(t.id, { changedFiles: ['src/feature.ts'], ...extra });
    await svc.onTurnDone('s-1');
    return get(t.id);
  };
  const reviews = () => sent.filter((s) => s.startsWith('[Revisão da tarefa'));
  /** Um tick na hora `at` e a espera das provas repetidas em segundo plano. */
  const tick = async (at: Date) => {
    await svc.tick(at);
    await svc.proofsSettled();
  };
  return { dir, svc, sent, sentTo, told, patch, get, deliver, reviews, tick };
}

describe('1. prova indisponível por causa passageira: "aguardando provas"', () => {
  it('a entrega fica em Revisão com a etapa gravada, sem pedido de revisão nem aviso; o tick refaz as provas e, rodadas, o pedido sai', async () => {
    const c = await club('espera');
    proof(hung('queue'));
    const t = await c.deliver();
    expect(t.status).toBe('review');
    expect(t.proofWait).toMatchObject({ kind: 'queue', tries: 0, deliveryAt: t.delivery!.at, reason: expect.stringContaining('fila de validação da máquina não andou') });
    expect(t.proofs?.typecheck).toMatchObject({ status: 'unavailable', transient: 'queue' });
    expect(t.history.some((h) => h.note?.startsWith('aguardando provas:'))).toBe(true);
    expect(c.reviews()).toEqual([]); // o pedido de revisão NÃO saiu
    expect(c.told).toEqual([]); // nem o aviso ao gestor (sai com as provas)
    // Passadas horas não é "ninguém revisou" (ação do dono): o Club repete as provas sozinho.
    expect(stuckState(t, Date.now() + 3 * HOUR)).toMatchObject({ selfHeals: true, humanAction: null, reason: expect.stringContaining('aguardando as provas da entrega') });

    // A espera na fila não tem atraso (t-d90edd): o tick põe a prova de volta na fila já, e enquanto ela segue sem a vez o pedido não sai e não conta tentativa.
    proof(hung('queue'));
    await c.tick(new Date());
    expect(c.reviews()).toEqual([]);
    expect((await c.get(t.id)).proofWait).toMatchObject({ kind: 'queue', tries: 0 });

    // A fila andou: o tick refaz as provas, e com elas rodadas o pedido de revisão sai (e o aviso ao gestor).
    proof(ranOk());
    await c.tick(later(HOUR));
    const after = await c.get(t.id);
    expect(after.proofWait).toBeUndefined();
    expect(after.proofs?.typecheck.status).toBe('ran');
    expect(c.reviews()).toHaveLength(1);
    expect(c.reviews()[0]).toContain('Tipos (tsc)');
    expect(c.told.join('\n')).toContain('Testes relacionados aos arquivos alterados');
    expect(after.review?.staffId).toBe('rui-1');
    expect(after.reviewRounds).toBe(1);
  }, 60_000);

  it('a fila que segue sem andar espera sem teto de tentativas (só tempo e erro contam)', async () => {
    const c = await club('fila-sem-teto');
    proof(hung('queue'));
    const t = await c.deliver();
    for (let i = 1; i <= PROOF_MAX_TRIES + 2; i++) {
      proof(hung('queue'));
      await c.tick(later(i * HOUR));
    }
    const after = await c.get(t.id);
    expect(after.status).toBe('review');
    expect(after.proofWait).toMatchObject({ kind: 'queue', tries: 0 });
    expect(c.reviews()).toEqual([]);
    expect(c.sentTo).toEqual([]);
  }, 60_000);

  it('prova indisponível por limitação do projeto (sem `transient`) NÃO segura o card: a revisão sai, dizendo que a prova não vale como passada', async () => {
    const c = await club('estrutural');
    proof({ at: proofAt(), typecheck: { status: 'unavailable', reason: '80 arquivos alterados: lista grande demais' }, tests: { status: 'na', reason: 'o projeto não tem comando de testes' } });
    const t = await c.deliver();
    expect(t.proofWait).toBeUndefined();
    expect(c.reviews()).toHaveLength(1);
    expect(c.reviews()[0]).toContain('limitação do projeto, não falha da entrega, e NÃO vale como prova passada');
    expect(c.reviews()[0]).not.toContain('não consome rodada');
  }, 60_000);

  it(`no teto (${PROOF_MAX_TRIES} tentativas por tempo esgotado ou erro) devolve ao responsável como falha, somando uma rodada: não vai à revisão com a prova "indisponível"`, async () => {
    const c = await club('teto');
    proof(hung('timeout', 'tempo esgotado: cortado aos 10 min; não diz nada sobre o código'));
    const t = await c.deliver();
    expect(t.proofWait).toMatchObject({ kind: 'timeout', tries: 1 });
    for (let i = 2; i < PROOF_MAX_TRIES; i++) {
      proof(hung('timeout', 'tempo esgotado: cortado aos 10 min; não diz nada sobre o código'));
      await c.tick(later(i * HOUR));
      expect((await c.get(t.id)).proofWait).toMatchObject({ tries: i });
      expect((await c.get(t.id)).status).toBe('review');
    }
    proof(hung('error', 'o comando não rodou: spawn EBUSY'));
    await c.tick(later(PROOF_MAX_TRIES * HOUR));
    const after = await c.get(t.id);
    expect(after.status).toBe('doing');
    expect(after.proofWait).toBeUndefined();
    expect(after.reviewRounds).toBe(1);
    expect(c.sentTo.at(-1)).toContain(`não terminaram em ${PROOF_MAX_TRIES} tentativas: tsc: o comando não rodou: spawn EBUSY`);
    expect(c.sentTo.at(-1)).toContain('A revisão NÃO foi pedida');
    expect(c.reviews()).toEqual([]);
  }, 90_000);

  it('no limite de rodadas de revisão o teto não devolve mais: o `capWait` leva a decisão a quem pediu, sem pedir a revisão', async () => {
    const c = await club('teto-no-limite');
    proof(hung('timeout'));
    const t = await c.deliver({ reviewRounds: AUTO_REVIEW_ROUNDS });
    expect(t.proofWait).toBeDefined();
    for (let i = 1; i <= PROOF_MAX_TRIES; i++) {
      proof(hung('timeout'));
      await c.tick(later(i * HOUR));
    }
    const after = await c.get(t.id);
    expect(after.status).toBe('review');
    expect(after.proofWait).toBeUndefined();
    expect(after.capWait).toBeDefined();
    expect(c.reviews()).toEqual([]);
    expect(c.sentTo).toEqual([]); // não voltou ao responsável: o limite existe para o laço acabar
  }, 90_000);

  it('com mais provas vencidas que as vagas de repetição (2), a mais antiga roda primeiro, mesmo sendo a última do quadro (sem fome)', async () => {
    const c = await club('fome');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      proof(hung('queue'));
      const t = (await c.svc.create('p', { title: `Tarefa ${i}`, description: 'Pedido', acceptance: 'O X funciona.', staffId: 'ana-1', reviewerId: 'rui-1' }, 'gio-1'))!;
      await c.svc.start('p', t.id);
      const session = `s-${c.sent.length}`;
      await c.patch(t.id, { changedFiles: ['src/feature.ts'] });
      await c.svc.onTurnDone(session);
      ids.push(t.id);
    }
    const [x, y, z] = ids as [string, string, string]; // z: a mais antiga, por último no quadro
    expect((await c.svc.list('p'))!.at(-1)!.id).toBe(z);
    const setNextAt = async (id: string, nextAt: string) => {
      const w = (await c.get(id)).proofWait!;
      await c.patch(id, { proofWait: { ...w, retry: { ...w.retry, nextAt } } });
    };
    await setNextAt(x, new Date(Date.now() - 60_000).toISOString());
    await setNextAt(y, new Date(Date.now() - 2 * 60_000).toISOString());
    await setNextAt(z, new Date(Date.now() - 24 * HOUR).toISOString());

    // Duas vagas: as provas de z e de y rodam (a mais antiga e a seguinte); x, a mais nova, espera a próxima rodada.
    proof(ranOk());
    proof(ranOk());
    await c.tick(later(HOUR));
    expect((await c.get(z)).proofWait).toBeUndefined();
    expect((await c.get(y)).proofWait).toBeUndefined();
    expect((await c.get(x)).proofWait).toBeDefined();
  }, 60_000);
});

describe('1b. rodada de testes cortada por tempo: a repetição leva um lote menor, nunca o mesmo (t-0c685a)', () => {
  // O corte vem do `runTests` (`limitMs`), então o texto não fixa os 10 min: o projeto pode ter `timeoutSec` (ver `generateProofs`).
  const testsOf = (n: number) => Array.from({ length: n }, (_, i) => `tests/t${String(i).padStart(2, '0')}.test.ts`);
  const cut = (n: number): DeliveryProofs => ({
    at: proofAt(),
    typecheck: { status: 'ran', command: TSC, exitCode: 0, ms: 10 },
    tests: { status: 'unavailable', command: themeCommand(testsOf(n)), reason: 'tempo esgotado: cortado aos 25 min; não diz nada sobre o código', transient: 'timeout' },
  });
  const lastLot = () => vi.mocked(generateProofs).mock.calls.at(-1)![0].lot;

  it('cortou N testes: a espera guarda a metade para a próxima rodada; a fila não muda o lote; o tsc cortado não encolhe os testes', async () => {
    const c = await club('lote-desce');
    proof(cut(15));
    const t = await c.deliver();
    expect(lastLot()).toBeUndefined(); // a primeira rodada: o lote do plano
    expect(t.proofWait).toMatchObject({ kind: 'timeout', tries: 1, lot: 8 });

    proof(cut(8));
    await c.tick(later(HOUR));
    expect(lastLot()).toBe(8); // a repetição NÃO roda o mesmo lote
    expect((await c.get(t.id)).proofWait).toMatchObject({ tries: 2, lot: 4 });

    proof(hung('queue'));
    await c.tick(later(2 * HOUR));
    expect(lastLot()).toBe(4);
    expect((await c.get(t.id)).proofWait).toMatchObject({ kind: 'queue', tries: 2, lot: 4 }); // a fila não cortou lote nenhum

    proof(ranOk());
    await c.tick(later(3 * HOUR));
    expect(lastLot()).toBe(4);
    const after = await c.get(t.id);
    expect(after.proofWait).toBeUndefined();
    expect(c.reviews()).toHaveLength(1); // com as provas rodadas, o pedido de revisão sai
  }, 90_000);

  it('só o tempo dos TESTES encolhe o lote: o tsc cortado repete a rodada como era', async () => {
    const c = await club('lote-tsc');
    proof(hung('timeout', 'tempo esgotado: cortado aos 5 min; não diz nada sobre o código'));
    const t = await c.deliver();
    expect(t.proofWait?.lot).toBeUndefined();
    proof(ranOk());
    await c.tick(later(HOUR));
    expect(lastLot()).toBeUndefined();
    expect((await c.get(t.id)).proofWait).toBeUndefined();
  }, 60_000);
});

describe('2. aprovação com as provas pendentes: 409 com o motivo', () => {
  it('o dono (levar a pronto), o pedido manual de revisão e a aprovação do revisor/limite são recusados, e o card segue em Revisão', async () => {
    const c = await club('aprovar');
    proof(hung('queue'));
    const t = await c.deliver();
    const refused = /aguardando as provas \(tsc e testes relacionados\): tsc: a fila de validação da máquina não andou/;

    const owner = await c.svc.update('p', t.id, { status: 'done' }, true).catch((e: unknown) => e);
    expect(owner).toBeInstanceOf(TaskConflictError);
    expect((owner as Error).message).toMatch(refused);
    expect((owner as Error).message).toMatch(/próxima tentativa às \d\d:\d\d/);

    const manual = await c.svc.requestReview('p', t.id, 'rui-1').catch((e: unknown) => e);
    expect(manual).toBeInstanceOf(TaskConflictError);
    expect((manual as Error).message).toMatch(refused);
    expect(c.reviews()).toEqual([]); // nenhuma conversa de revisão abriu

    // O veredito APROVADO de uma revisão (a guarda interna de `approve`, que o turno do revisor e o limite de revisões usam).
    await c.patch(t.id, { review: { staffId: 'rui-1', sessionId: 'r-9', at: now(), doneAt: now(), verdict: 'approved' } });
    const verdict = { sessionId: 'r-9', deliveryAt: t.delivery!.at };
    const internal = c.svc as unknown as { approve(p: string, id: string, who: string, v: typeof verdict): Promise<boolean>; refusedApproval(p: string, id: string, who: string, e: unknown): Promise<void> };
    const rejected = await internal.approve('p', t.id, 'Rui', verdict).catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(TaskConflictError);
    await internal.refusedApproval('p', t.id, 'Rui', rejected); // o turno do revisor: vira nota, o card não se move
    await internal.refusedApproval('p', t.id, 'Rui', rejected); // e a nota não se repete a cada tick
    const after = await c.get(t.id);
    expect(after.status).toBe('review');
    expect(after.history.filter((h) => h.note?.startsWith('aprovação de Rui recusada: a entrega está aguardando as provas'))).toHaveLength(1);
    await expect(internal.refusedApproval('p', t.id, 'Rui', new Error('outro erro'))).rejects.toThrow('outro erro'); // só o 409 é engolido
  }, 60_000);

  it('o dono ainda finaliza o card cujo commit da entrega já está no principal (mesclado por fora), mesmo com as provas pendentes', async () => {
    const c = await club('ja-no-principal');
    git(c.dir, 'init', '-q');
    git(c.dir, 'add', '-A');
    git(c.dir, 'commit', '-q', '-m', 'base');
    const sha = git(c.dir, 'rev-parse', '--short', 'HEAD');
    proof(hung('queue'));
    const t = await c.deliver();
    expect(t.proofWait).toBeDefined();
    // Sem o commit no principal: recusado (a mutação: sem a exceção, os dois casos seriam iguais).
    expect(await c.svc.update('p', t.id, { status: 'done' }, true).catch((e: unknown) => e)).toBeInstanceOf(TaskConflictError);
    await c.patch(t.id, { checkpoint: { sha, at: now() } });
    const done = await c.svc.update('p', t.id, { status: 'done' }, true);
    expect(done?.status).toBe('done');
  }, 60_000);
});

describe('3. falha nova dos arquivos da tarefa devolve ao responsável sem passar pelo revisor', () => {
  it('prova que falhou por falha NOVA que toca a tarefa: volta para "fazendo" com a lista, soma uma rodada e o pedido de revisão não sai', async () => {
    const c = await club('falha-nova');
    proof(failed('new', 'src/feature.ts'));
    const t = await c.deliver();
    expect(t.status).toBe('doing');
    expect(t.reviewRounds).toBe(1);
    expect(t.proofWait).toBeUndefined();
    expect(t.proofs?.tests.failures?.[0]).toMatchObject({ baseline: 'new', touches: 'src/feature.ts' });
    expect(c.reviews()).toEqual([]);
    const msg = c.sentTo.at(-1)!;
    expect(msg).toContain('falha NOVA nos arquivos da tarefa');
    expect(msg).toContain('a revisão NÃO foi pedida');
    expect(msg).toContain('tests/feature.test.ts > soma');
    expect(t.history.some((h) => h.note?.includes('falha nova nos arquivos da tarefa (1); devolvida ao responsável sem revisão'))).toBe(true);
  }, 60_000);

  it('falha sem base para comparar, ou nova fora dos arquivos da tarefa, vai ao revisor (só a nova que toca a tarefa devolve)', async () => {
    const c = await club('falha-sem-base');
    proof(failed('unknown', 'src/feature.ts'));
    const t = await c.deliver();
    expect(t.status).toBe('review');
    expect(c.reviews()).toHaveLength(1);
    expect(c.sentTo).toEqual([]);

    const d = await club('falha-fora');
    proof(failed('new'));
    const u = await d.deliver();
    expect(u.status).toBe('review');
    expect(d.reviews()).toHaveLength(1);
  }, 90_000);

  it('no limite de rodadas de revisão não devolve mais: o `autoReview` leva a decisão a quem pediu', async () => {
    const c = await club('falha-no-limite');
    proof(failed('new', 'src/feature.ts'));
    const t = await c.deliver({ reviewRounds: AUTO_REVIEW_ROUNDS });
    expect(t.status).toBe('review');
    expect(t.capWait).toBeDefined();
    expect(c.sentTo).toEqual([]);
    expect(c.reviews()).toEqual([]);
  }, 60_000);
});

describe('4. a prova na fila pergunta se a entrega ainda vale', () => {
  it('enquanto o card segue nesta entrega e o servidor não fecha, a prova quer a vez; card devolvido (quadro relido após 30 s) ou servidor fechando, não', async () => {
    let closing = false;
    let asked: { stillWanted?: () => Promise<boolean> } | undefined;
    const c = await club('quer-a-vez', {
      closing: () => closing,
      runTests: async (_cwd, command, _t, _q, _w, _s, _g, o) => {
        asked = o;
        return { command, ok: true, output: '', ms: 1, at: now(), exitCode: 0 };
      },
    });
    const t = await c.deliver();
    const wanted = asked!.stillWanted!;
    expect(await wanted()).toBe(true);
    // O quadro é relido só depois de 30 s: o card devolvido conta a partir daí.
    const real = Date.now;
    let offset = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + offset);
    try {
      await c.patch(t.id, { status: 'doing' });
      expect(await wanted()).toBe(true); // ainda dentro do prazo: a resposta de antes vale
      offset = 31_000;
      expect(await wanted()).toBe(false);
    } finally {
      clock.mockRestore();
    }
    closing = true;
    expect(await wanted()).toBe(false);
  });
});
