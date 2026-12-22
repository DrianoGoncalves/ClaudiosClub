import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { generateProofs } from '../server/deliveryProofs';
import { ProjectPauses } from '../server/projectPause';
import { PROOF_MAX_TRIES } from '../server/retryPolicy';
import { TaskService } from '../server/tasks';
import type { DeliveryProofs, StaffProfile, TestRun } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-5472f5 (complemento de 05/12): "Parar agora" segura também os testes do projeto. Nenhuma prova nova começa (a da entrega e a repetição de `proofWait`) e a revisão automática não abre; o card espera com o
// motivo "projeto parado", sem gastar tentativa, e retoma sozinho ao Retomar ou ao passar para "Pausar". "Pausar" não segura nada disso. (Os testes da mescla: `autoMerge.test.ts`, "projeto pausado".)

const gen = vi.hoisted(() => ({ queue: [] as Array<{ proofs: DeliveryProofs; testRun: TestRun | null }> }));
vi.mock('../server/deliveryProofs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../server/deliveryProofs')>();
  return { ...mod, generateProofs: vi.fn(async () => gen.queue.shift() ?? { proofs: ranOk(), testRun: null }) };
});
const proofRuns = () => (generateProofs as unknown as Mock).mock.calls.length;

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-stoptests-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
beforeEach(() => {
  gen.queue.length = 0;
  (generateProofs as unknown as Mock).mockClear();
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const TSC = 'npm run typecheck';
const RELATED = 'npx vitest related src/feature.ts --run --passWithNoTests --maxWorkers=2';
const proofAt = () => new Date(Date.now() + 60_000).toISOString();
function ranOk(): DeliveryProofs {
  return {
    at: proofAt(),
    typecheck: { status: 'ran', command: TSC, exitCode: 0, ms: 10 },
    tests: { status: 'ran', command: RELATED, exitCode: 0, ms: 10, counts: { passed: 5, failed: 0, total: 5 } },
  };
}
/** O tsc não rodou por causa passageira (tempo esgotado: conta tentativa); os testes passaram. */
const timedOut = (): DeliveryProofs => ({
  at: proofAt(),
  typecheck: { status: 'unavailable', command: TSC, reason: 'o tsc passou do tempo', transient: 'timeout' },
  tests: { status: 'ran', command: RELATED, exitCode: 0, ms: 10, counts: { passed: 5, failed: 0, total: 5 } },
});
const proof = (proofs: DeliveryProofs) => gen.queue.push({ proofs, testRun: null });
const HOUR = 3_600_000;
const later = (ms: number) => new Date(Date.now() + ms);
const STOP = { mode: 'stop' } as const;

async function until(fn: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('não chegou a tempo');
}

/** Ana executa, Rui revisa, Gio pediu. Sem git: as provas vêm do `gen`. */
async function club(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } }));
  await fs.writeFile(path.join(dir, 'src', 'feature.ts'), 'export const feature = 1;\n');
  const profile = (id: string, extra: Partial<StaffProfile> = {}) => ({ id, name: id, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, reportsTo: [], engine: 'claude', ...extra }) as StaffProfile;
  const people: Record<string, StaffProfile> = {
    'gio-1': profile('gio-1', { name: 'Gio', role: 'Orquestrador' }),
    'ana-1': profile('ana-1', { name: 'Ana', reportsTo: ['gio-1'] }),
    'rui-1': profile('rui-1', { name: 'Rui', role: 'Revisor' }),
  };
  const sent: string[] = [];
  const pauses = new ProjectPauses(path.join(root, `${name}-pausas.json`), () => {});
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, _staff, text) => (sent.push(text), `s-${sent.length}`),
    sendTo: async (_p, session) => session,
    branchFor: async () => null,
    isWorking: () => false,
    isSessionWorking: () => false,
    lastText: () => 'Pronto.',
    notify: async () => {},
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
    runTests: async (_cwd, command) => ({ command, ok: true, output: '', ms: 1, at: new Date().toISOString(), exitCode: 0 }),
    pauses,
  });
  const file = path.join(dir, '.myco', 'tasks.json');
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    Object.assign(all.find((x) => x.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  const get = async (id: string) => (await svc.list('p'))!.find((x) => x.id === id)!;
  /** Entrega o card (o turno de Ana termina). `withProofs`: pedido por um gestor e com arquivo alterado (as provas rodam); sem isso, só a revisão automática do revisor. */
  const begin = async (withProofs = true) => {
    const t = (await svc.create('p', { title: 'Corrigir o X', description: 'Pedido', acceptance: 'O X funciona.', staffId: 'ana-1', reviewerId: 'rui-1' }, withProofs ? 'gio-1' : undefined))!;
    await svc.start('p', t.id); // s-1 (antes de pausar: com o projeto pausado o "Começar" de fora só entra na fila)
    await patch(t.id, { changedFiles: withProofs ? ['src/feature.ts'] : [] });
    return t.id;
  };
  const finish = async (id: string) => {
    await svc.onTurnDone('s-1');
    await svc.proofsSettled();
    return get(id);
  };
  const deliver = async (withProofs = true) => finish(await begin(withProofs));
  const reviews = () => sent.filter((s) => s.startsWith('[Revisão da tarefa'));
  const tick = async (at: Date) => {
    await svc.tick(at);
    await svc.proofsSettled();
  };
  return { svc, pauses, sent, patch, get, begin, finish, deliver, reviews, tick };
}

describe('Parar agora segura as provas e a revisão automática; Pausar não', () => {
  it('entrega em Parar agora: as provas NÃO rodam, o card espera "projeto parado" sem gastar tentativa e a revisão não abre; ao passar para Pausar, roda e a revisão abre', async () => {
    const c = await club('entrega-stop');
    const id = await c.begin();
    await c.svc.setPaused('p', true, true, STOP);
    const t = await c.finish(id);
    expect(proofRuns()).toBe(0);
    expect(t.status).toBe('review');
    expect(t.proofWait).toMatchObject({ kind: 'queue', tries: 0, deliveryAt: t.delivery!.at, reason: expect.stringContaining('projeto parado') });
    expect(t.history.some((h) => h.note?.startsWith('aguardando provas: projeto parado'))).toBe(true);
    expect(c.reviews()).toEqual([]);

    // Os ticks seguintes, mesmo horas depois, não disparam nada (nem a repetição das provas, nem a revisão da "entrega perdida").
    await c.tick(later(HOUR));
    await c.tick(later(5 * HOUR));
    expect(proofRuns()).toBe(0);
    expect(c.reviews()).toEqual([]);
    expect((await c.get(t.id)).proofWait).toMatchObject({ kind: 'queue', tries: 0 });

    // Pausar por cima afrouxa: a rodada do projeto roda sozinha, as provas rodam e o pedido de revisão sai.
    proof(ranOk());
    await c.svc.setPaused('p', true, true);
    await until(async () => c.reviews().length === 1);
    await c.svc.proofsSettled();
    expect(proofRuns()).toBe(1);
    const after = await c.get(t.id);
    expect(after.proofWait).toBeUndefined();
    expect(after.review?.staffId).toBe('rui-1');
    expect(await c.pauses.isPaused('p')).toBe(true); // segue pausado: só o card em voo andou
  });

  it('em Pausar a mesma entrega roda as provas e pede a revisão na hora (o controle)', async () => {
    const c = await club('entrega-pausar');
    const id = await c.begin();
    await c.svc.setPaused('p', true, true);
    proof(ranOk());
    const t = await c.finish(id);
    expect(proofRuns()).toBe(1);
    expect(t.proofWait).toBeUndefined();
    expect(c.reviews()).toHaveLength(1);
  });

  it('proofWait já gravado: em Parar agora o tick não repete as provas e a contagem de tentativas fica; Pausar repete, e a contagem segue de onde estava', async () => {
    const c = await club('contagem');
    proof(timedOut());
    const t = await c.deliver();
    expect(t.proofWait).toMatchObject({ kind: 'timeout', tries: 1 });
    const before = t.proofWait!;
    expect(before.tries).toBeLessThan(PROOF_MAX_TRIES);
    expect(proofRuns()).toBe(1);

    await c.svc.setPaused('p', true, true, STOP);
    await c.tick(later(2 * HOUR));
    await c.tick(later(9 * HOUR));
    expect(proofRuns()).toBe(1); // nenhuma prova nova
    const held = (await c.get(t.id)).proofWait!;
    expect(held).toMatchObject({ since: before.since, tries: before.tries, kind: 'timeout' });
    expect(held.retry).toEqual(before.retry); // a espera por stop não mexe no backoff nem na contagem
    expect(c.reviews()).toEqual([]);

    // Pausar: as provas voltam a rodar e, ainda indisponíveis por tempo, SOMAM a tentativa de onde estava (1 -> 2), sem a espera do stop ter gasto nada.
    proof(timedOut());
    await c.svc.setPaused('p', true, true);
    await c.tick(later(10 * HOUR));
    expect(proofRuns()).toBe(2);
    expect((await c.get(t.id)).proofWait).toMatchObject({ tries: before.tries + 1 });

    // Retomar de vez: rodadas, a revisão sai.
    proof(ranOk());
    await c.svc.setPaused('p', false, true);
    await c.tick(later(20 * HOUR));
    expect((await c.get(t.id)).proofWait).toBeUndefined();
    expect(c.reviews()).toHaveLength(1);
  });

  it('a revisão automática (entrega sem provas) não abre em Parar agora, ganha a nota "projeto parado" uma vez e abre ao retomar', async () => {
    const c = await club('revisao-stop');
    const id = await c.begin(false);
    await c.svc.setPaused('p', true, true, STOP);
    const t = await c.finish(id);
    expect(t.status).toBe('review');
    expect(c.reviews()).toEqual([]);
    expect(t.history.filter((h) => h.note?.startsWith('revisão automática não aberta: projeto parado'))).toHaveLength(1);
    await c.tick(later(HOUR));
    await c.tick(later(2 * HOUR));
    expect(c.reviews()).toEqual([]);

    await c.svc.setPaused('p', false, true);
    await until(async () => c.reviews().length === 1);
    expect((await c.get(t.id)).review?.staffId).toBe('rui-1');
  });

  it('a revisão automática abre em Pausar (o controle)', async () => {
    const c = await club('revisao-pausar');
    const id = await c.begin(false);
    await c.svc.setPaused('p', true, true);
    const t = await c.finish(id);
    expect(c.reviews()).toHaveLength(1);
    expect((await c.get(t.id)).review?.staffId).toBe('rui-1');
  });
});
