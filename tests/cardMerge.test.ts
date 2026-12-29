import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { readBaseline } from '../server/proofBaseline';
import { CI_MERGE_REASON } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import type { StaffProfile, Task } from '../shared/model';
import { BLOCK } from './support/reviewText';
import { removeTemp } from './support/tmp';

// t-250de1 (etapa 2): a junção do card em worktree própria, com git e `npm test` de verdade (só as conversas são falsas). Dois cards no mesmo arquivo, o conflito que volta ao responsável, o principal
// sujo que espera e junta sozinho, o que o dono deixou sujo fora do card, só os commits do card, a aprovação do revisor e os testes vermelhos no worktree do card.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: ligado (a bateria dos outros assuntos o desliga, ver tests/support/cardOff.ts)

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-cardmerge-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home'); // `npm test` entra na fila de validação pesada: uma só deste arquivo
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [] }) as unknown as StaffProfile;
const until = async (fn: () => Promise<unknown>, ms = 240_000) => {
  for (let i = 0; i * 50 < ms; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('a condição não chegou a tempo');
};

/** O arquivo de 10 linhas em que os cards mexem: l1 … l10. */
const LINES = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);
const body = (edits: Record<number, string> = {}) => `${LINES.map((l, i) => edits[i + 1] ?? l).join('\n')}\n`;

async function proj(name: string, opts: { policy?: 'auto'; vitest?: boolean; ci?: boolean; markCi?: boolean; citing?: number } = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const test = "node -e \"process.exit(require('fs').readFileSync('ok.txt','utf8').trim()==='sim'?0:1)\"";
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test } }));
  await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  if (opts.vitest) {
    // Projeto com vitest: o `vitest` do projeto (versionado, para a worktree do card tê-lo) passa sem fazer nada; o teste lê o comando que a junção rodou em `Task.tests`.
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.0' } }));
    await fs.mkdir(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    // `mode`: no Linux o binário falso precisa do bit de execução (o git o guarda no commit), senão o `npx` não o roda.
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\n', { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest.cmd'), '@node "%~dp0vitest" %*\r\n');
    await fs.writeFile(path.join(dir, 'src.ts'), 'export const x = 1;\n');
  }
  if (opts.citing) {
    // `citing` testes diretos de `src.ts` e um tsc falso (versionado como o vitest): vermelho se existe `tsc-fail.txt` na pasta.
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    for (let i = 0; i < opts.citing; i++) await fs.writeFile(path.join(dir, 'tests', `t${String(i).padStart(2, '0')}.test.ts`), "import '../src';\n");
    await fs.writeFile(path.join(dir, 'tsconfig.json'), '{}\n');
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'tsc'), "#!/usr/bin/env node\nprocess.exit(require('fs').existsSync('tsc-fail.txt') ? 1 : 0);\n", { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'tsc.cmd'), '@node "%~dp0tsc" %*\r\n');
  }
  if (opts.ci) {
    await fs.mkdir(path.join(dir, '.github', 'workflows'), { recursive: true });
    await fs.writeFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  }
  await fs.writeFile(path.join(dir, 'app.txt'), body());
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');

  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'bia-1': person('bia-1', 'Bia'), 'rev-1': person('rev-1', 'Rui') };
  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  const texts = new Map<string, string>();
  const adjusts: Array<{ staffId: string; text: string }> = [];
  let n = 0;
  const mk = () =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => `s-${++n}`,
      sendTo: async (_p, session, staffId, text) => {
        adjusts.push({ staffId, text });
        return session;
      },
      branchFor: async (_d, p) => `myco/${p.id}`,
      lastText: (session) => texts.get(session) ?? null,
      notify: async () => {},
      flow: policies,
      // O modo CI do projeto (ver server/ciMode.ts): a mescla não roda teste na máquina, e a entrega só o tema.
      githubCi: async () => !!opts.markCi,
    });
  const svc = mk();
  if (opts.policy === 'auto') await svc.setFlowPolicy('p', { mode: 'auto' }, true);
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  /** O card começa (a worktree nasce do HEAD do principal de agora). */
  const start = async (staffId: string, title: string) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title, staffId, reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    return get(t.id);
  };
  /** O funcionário escreve `files` na worktree do card (gravação direta, como um script: nada passa por `changedFiles`) e entrega: o checkpoint commita, e o card vai a Revisão. */
  const deliver = async (card: Task, files: Record<string, string>, since?: Task) => {
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(card.codeAt!.path!, f), text);
    const had = since?.checkpoint?.sha;
    await svc.onTurnDone((await get(card.id)).sessionId!);
    await until(async () => {
      const c = await get(card.id);
      return c.status === 'review' && c.checkpoint?.sha && c.checkpoint.sha !== had;
    });
    return get(card.id);
  };
  /** O Aprovar entrega do dono: a resposta é imediata (a junção segue em segundo plano), então o teste espera a junção terminar e devolve o card como ficou. */
  const approveByOwner = async (id: string) => {
    await svc.update('p', id, { status: 'done' }, true);
    await svc.mergesSettled();
    return get(id);
  };
  const sweep = async (at: Date, service: TaskService = svc) => {
    (service as unknown as { mergeSoon(p: string, now: Date): void }).mergeSoon('p', at);
    await service.mergesSettled();
  };
  const notes = (t: Task) => t.history.map((h) => h.note ?? '');
  return { dir, svc, mk, texts, adjusts, get, start, deliver, sweep, notes, approveByOwner };
}

const mainClean = (dir: string) => git(dir, 'status', '--porcelain', '--', '.', ':(exclude).myco');

describe('dois cards em paralelo', () => {
  it('o mesmo arquivo em trechos diferentes: os dois juntam sem conflito, um commit de merge por card', async () => {
    const p = await proj('paralelo');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'app.txt': body({ 1: 'do A' }) });
    const rb = await p.deliver(b, { 'app.txt': body({ 10: 'do B' }) });

    expect((await p.approveByOwner(ra.id))?.status).toBe('done');
    expect((await p.approveByOwner(rb.id))?.status).toBe('done');

    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe(body({ 1: 'do A', 10: 'do B' }));
    expect(git(p.dir, 'rev-list', '--first-parent', '--merges', '--count', 'HEAD')).toBe('2');
    expect(mainClean(p.dir)).toBe('');
    const done = await p.get(rb.id);
    expect(done.merged).toMatchObject({ branch: rb.codeAt!.branch, base: 'main' });
    await until(async () => !existsSync(ra.codeAt!.path!) && !existsSync(rb.codeAt!.path!));
    expect(git(p.dir, 'branch', '--list', 'myco-card/*')).toBe('');
  });

  it('o mesmo trecho: o segundo volta ao responsável com os arquivos, o principal não é tocado e o conflito fica no worktree dele para resolver', async () => {
    const p = await proj('conflito');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'app.txt': body({ 5: 'versão do A' }) });
    const rb = await p.deliver(b, { 'app.txt': body({ 5: 'versão do B' }) });
    await p.approveByOwner(ra.id);
    const head = git(p.dir, 'rev-parse', 'HEAD');

    const out = await p.approveByOwner(rb.id);
    expect(out?.status).toBe('doing'); // voltou ao responsável
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head); // nada entrou no principal
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe(body({ 5: 'versão do A' }));
    expect(mainClean(p.dir)).toBe('');
    const sent = p.adjusts.at(-1)!;
    expect(sent.staffId).toBe('bia-1');
    expect(sent.text).toContain('`app.txt`');
    expect(sent.text).toContain('worktree');
    expect(p.notes(await p.get(rb.id)).some((x) => x.includes('conflito com o principal em app.txt') && x.includes('devolvida ao responsável'))).toBe(true);
    // O conflito está no worktree do card (marcadores), à espera de quem resolve.
    const marked = await fs.readFile(path.join(rb.codeAt!.path!, 'app.txt'), 'utf8');
    expect(marked).toContain('<<<<<<<');
    expect(git(rb.codeAt!.path!, 'diff', '--name-only', '--diff-filter=U')).toBe('app.txt');
  });

  it('entregar SEM resolver não commita os marcadores: o checkpoint recusa e o card diz por quê', async () => {
    const p = await proj('conflito-sem-resolver');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'app.txt': body({ 5: 'versão do A' }) });
    const rb = await p.deliver(b, { 'app.txt': body({ 5: 'versão do B' }) });
    await p.approveByOwner(ra.id);
    await p.approveByOwner(rb.id); // conflito: volta ao responsável
    const bounced = await p.get(rb.id);
    expect(bounced.status).toBe('doing');
    const worktree = rb.codeAt!.path!;
    const had = git(worktree, 'rev-parse', 'HEAD');

    await sleep(1100);
    await p.svc.onTurnDone(bounced.sessionId!);
    await until(async () => (await p.get(rb.id)).history.some((h) => (h.note ?? '').startsWith('entrega sem commit: conflito não resolvido')));
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(had); // nenhum commit novo
    expect(git(worktree, 'show', 'HEAD:app.txt')).not.toContain('<<<<<<<');
    expect(git(worktree, 'diff', '--name-only', '--diff-filter=U')).toBe('app.txt'); // o conflito segue aberto, à espera de quem resolve
  });

  // t-9da820: o mesmo defeito da worktree do funcionário existia aqui (`markDelivery` é o mesmo): rodada 2 sem commit herdava o checkpoint da rodada 1, e `mergeCard` juntava o commit velho.
  it('rodada 2 com o commit recusado (hook): o checkpoint da rodada 1 cai, a junção recusa e o card não vai a pronto', async () => {
    const p = await proj('rodada2-sem-commit');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'app.txt': body({ 1: 'do A, rodada 1' }) });
    await until(async () => (await p.get(ra.id)).review?.sessionId);
    const review = (await p.get(ra.id)).review!.sessionId;
    p.texts.set(review, 'REPROVADO\n\n🔴 R1 · app.txt:1 — falta tratar o caso vazio\n  Como provar: ler app.txt' + BLOCK);
    await p.svc.onTurnDone(review);
    await until(async () => (await p.get(ra.id)).status === 'doing');

    const hook = path.join(p.dir, '.git', 'hooks', 'pre-commit');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, '#!/bin/sh\necho "bloqueado pelo hook do teste" >&2\nexit 1\n');
    try {
      await sleep(1100);
      await fs.writeFile(path.join(ra.codeAt!.path!, 'app.txt'), body({ 1: 'do A, rodada 2 (sem commit)' }));
      await p.svc.onTurnDone((await p.get(ra.id)).sessionId!);
      await until(async () => {
        const t = await p.get(ra.id);
        return t.status === 'review' && t.history.some((h) => /deixou de valer/.test(h.note ?? ''));
      });
    } finally {
      await fs.rm(hook, { force: true });
    }
    const second = await p.get(ra.id);
    const before = git(p.dir, 'rev-parse', 'HEAD');
    expect(second.checkpoint ?? null).toBeNull();
    expect(second.checkpoints).toEqual([ra.checkpoint!.sha]);

    await expect(p.svc.merge('p', ra.id, true, true)).rejects.toMatchObject({ code: 'no-delivery' });
    await p.approveByOwner(ra.id).catch(() => null);
    expect((await p.get(ra.id)).status).toBe('review'); // a aprovação do dono foi recusada: o card segue na revisão, não vai a pronto
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe(body()); // nem o commit velho nem o trabalho novo entraram
    expect(mainClean(p.dir)).toBe('');
  });

  it('o responsável resolve no próprio worktree e entrega de novo: junta com o que ele decidiu, sem forçar nada', async () => {
    const p = await proj('conflito-resolvido');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'app.txt': body({ 5: 'versão do A' }) });
    const rb = await p.deliver(b, { 'app.txt': body({ 5: 'versão do B' }) });
    await p.approveByOwner(ra.id);
    await p.approveByOwner(rb.id); // conflito: volta ao responsável
    const worktree = rb.codeAt!.path!;

    const resolved = body({ 5: 'versão do B sobre a do A' });
    await fs.writeFile(path.join(worktree, 'app.txt'), resolved);
    git(worktree, 'add', 'app.txt');
    git(worktree, 'commit', '-qm', 'resolve o conflito');
    const again = await p.deliver(await p.get(rb.id), {}, rb); // entrega de novo: o checkpoint é o commit do merge resolvido
    expect(again.checkpoint!.sha).toBe(git(worktree, 'rev-parse', 'HEAD'));

    expect((await p.approveByOwner(rb.id))?.status).toBe('done');
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe(resolved);
    expect(mainClean(p.dir)).toBe('');
  });
});

describe('o principal sujo', () => {
  it('o que o dono deixou sujo FORA dos arquivos do card não é tocado: edição, arquivo novo e o que está no índice', async () => {
    const p = await proj('sujo-fora');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await fs.writeFile(path.join(p.dir, 'app.txt'), body({ 3: 'edição do dono' })); // arquivo versionado alterado
    await fs.writeFile(path.join(p.dir, 'rascunho.txt'), 'novo do dono\n'); // arquivo novo, sem rastreio
    await fs.writeFile(path.join(p.dir, 'indice.txt'), 'no índice\n');
    git(p.dir, 'add', 'indice.txt'); // no índice, sem commit

    const out = await p.approveByOwner(ra.id);
    expect(out?.status).toBe('done');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe(body({ 3: 'edição do dono' }));
    expect(await fs.readFile(path.join(p.dir, 'rascunho.txt'), 'utf8')).toBe('novo do dono\n');
    expect(await fs.readFile(path.join(p.dir, 'indice.txt'), 'utf8')).toBe('no índice\n');
    const status = git(p.dir, 'status', '--porcelain', '--', '.', ':(exclude).myco');
    expect(status).toMatch(/M app\.txt/); // (o git() do teste apara a saída: sem o espaço da frente)
    expect(status).toContain('?? rascunho.txt');
    expect(status).toContain('A  indice.txt');
    // E nada do dono foi parar no commit da junção.
    const joined = git(p.dir, 'diff', '--name-only', 'HEAD^1', 'HEAD'); // o commit de merge, contra o principal de antes
    expect(joined).toContain('a.txt');
    expect(joined).not.toMatch(/app\.txt|rascunho|indice/);
  });

  it('sujo no arquivo do card: o card FICA em Revisão com o motivo (sem erro), espera sem teto e junta sozinho quando o dono limpa', async () => {
    const p = await proj('sujo-no-card');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'do dono, sem commit\n'); // o mesmo arquivo, novo e sem rastreio, no principal

    const out = await p.approveByOwner(ra.id);
    expect(out?.status).toBe('review');
    expect(out?.merged).toBeFalsy();
    expect(out?.autoMerge).toMatchObject({ byOwner: true, wait: { why: 'main-dirty' } });
    expect(out?.autoMerge?.wait?.detail).toContain('a.txt');
    expect(p.notes(out!).some((x) => x.startsWith('junção em espera:') && x.includes('a.txt'))).toBe(true);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do dono, sem commit\n');

    // Mais tentativas que o teto das falhas passageiras (5): continua esperando, sem parar nem contar.
    for (let i = 1; i <= 7; i++) await p.sweep(new Date(Date.now() + i * 60_000));
    const waiting = await p.get(ra.id);
    expect(waiting.status).toBe('review');
    expect(waiting.autoMerge?.stopped).toBeUndefined();
    expect(waiting.autoMerge?.retry).toBeUndefined();
    expect(waiting.history.filter((h) => (h.note ?? '').startsWith('junção em espera:'))).toHaveLength(1); // a nota sai uma vez por motivo

    // O dono limpa: a próxima varredura junta sozinha.
    await fs.rm(path.join(p.dir, 'a.txt'));
    await p.sweep(new Date(Date.now() + 10 * 60_000));
    const done = await p.get(ra.id);
    expect(done.status).toBe('done');
    expect(done.autoMerge).toBeUndefined();
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  // t-ad6eef: o clique do dono respondia só depois da mescla (30 min de testes na vez do projeto, na frente); agora grava a aprovação e responde, e a junção segue em segundo plano.
  it('"Aprovar entrega" do dono responde na hora, sem esperar a vez do projeto: o card volta em Revisão com o pedido gravado e a junção termina depois', async () => {
    const p = await proj('aprovar-sem-esperar');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    // Outra mescla ocupa a vez do projeto (os testes de uma mescla de 30 min).
    let unblock!: () => void;
    const busy = (p.svc as unknown as { inProjectQueue<T>(dir: string, fn: () => Promise<T>): Promise<T> }).inProjectQueue(p.dir, () => new Promise<void>((resolve) => (unblock = resolve)));
    try {
      const out = await Promise.race([p.svc.update('p', ra.id, { status: 'done' }, true), sleep(15_000).then(() => 'travou' as const)]);
      expect(out, 'o clique ficou esperando a fila do projeto').not.toBe('travou');
      expect(out).toMatchObject({ status: 'review', autoMerge: { byOwner: true } });
      expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false); // nada entrou ainda
    } finally {
      unblock();
      await busy;
    }
    await p.svc.mergesSettled();
    expect(await p.get(ra.id)).toMatchObject({ status: 'done', merged: { base: 'main' } });
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('"Aprovar entrega" do dono com a devolução de uma mescla anterior guardada: o clique a descarta (nota), o card segue em Revisão com a junção pedida e nada volta ao responsável (t-52cda9)', async () => {
    const p = await proj('aprova-descarta-devolucao');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    const at = new Date(Date.now() - 60_000).toISOString();
    const bounce = { id: 'h-merge', at, text: 'a mescla automática falhou: testes vermelhos', reason: 'espera Ana terminar a outra tarefa', auto: true as const, mergeBounce: true as const };
    const message = { id: 'h-msg', at, text: 'mensagem do dono', reason: 'espera Ana terminar a outra tarefa' };
    await (p.svc as unknown as { change(pid: string, id: string, fn: (t: Task) => Task): Promise<Task | null> }).change('p', ra.id, (t) => ({ ...t, held: [bounce, message] }));
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'do dono, sem commit\n'); // a junção espera (principal sujo no arquivo do card): o card fica em Revisão

    const out = await p.svc.update('p', ra.id, { status: 'done' }, true);
    expect(out?.status).toBe('review');
    expect(out?.autoMerge).toMatchObject({ byOwner: true });
    expect(out?.held?.map((m) => m.id)).toEqual(['h-msg']); // só a devolução da mescla sai; a mensagem comum fica
    expect(p.notes(out!)).toContain('devolução da mescla anterior descartada: o dono aprovou de novo');

    await p.svc.mergesSettled(); // a junção em segundo plano (principal sujo no arquivo do card) já registrou a espera
    // O funcionário fica livre: a devolução já não existe para ser entregue, e o card continua aprovado em Revisão.
    await p.svc.kickStaff('p', 'ana-1');
    expect(p.adjusts.some((x) => x.text.includes('testes vermelhos'))).toBe(false);
    expect((await p.get(ra.id)).status).toBe('review');
  });

  it('o reinício no meio da espera: um serviço novo continua de onde parou e junta quando limpo', async () => {
    const p = await proj('sujo-reinicio');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'do dono\n');
    expect((await p.approveByOwner(ra.id))?.status).toBe('review');

    const restarted = p.mk(); // o processo caiu e voltou: só o que está gravado vale
    await fs.rm(path.join(p.dir, 'a.txt'));
    await p.sweep(new Date(Date.now() + 60_000), restarted);
    expect((await p.get(ra.id)).status).toBe('done');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });
});

describe('só o que é do card', () => {
  it('juntar o card A não leva o commit do card B, que segue em revisão', async () => {
    const p = await proj('so-do-card');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    const rb = await p.deliver(b, { 'b.txt': 'do B\n' });

    await p.approveByOwner(ra.id);

    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(p.dir, 'b.txt'))).toBe(false);
    expect(git(p.dir, 'branch', '--contains', rb.checkpoint!.sha)).not.toContain('main');
    expect(git(p.dir, 'log', '--format=%s', 'main')).not.toContain(rb.title);
    expect((await p.get(rb.id)).status).toBe('review');
    expect(existsSync(rb.codeAt!.path!)).toBe(true); // a worktree do B segue de pé
    expect(git(p.dir, 'branch', '--list', rb.codeAt!.branch!)).toContain(rb.codeAt!.branch!);
  });
});

// t-edf1bf: card de documentação. A cópia do card edita `docs/uso` e `client/public/manual.html` como qualquer código; o principal não é tocado até a aprovação e a junção leva os arquivos.
describe('documentação na cópia do card', () => {
  it('edita docs/uso e o manual na própria cópia: o principal fica limpo até aprovar e a junção leva os arquivos, sem tocar o doc que o dono deixou sujo', async () => {
    const p = await proj('docs-na-copia');
    const at = (...f: string[]) => path.join(p.dir, ...f);
    await fs.mkdir(at('docs', 'uso'), { recursive: true });
    await fs.mkdir(at('client', 'public'), { recursive: true });
    await fs.writeFile(at('docs', 'uso', '02-funcionarios.md'), '# Funcionários\n');
    await fs.writeFile(at('docs', 'uso', '04-tarefas.md'), '# Tarefas\n');
    await fs.writeFile(at('client', 'public', 'manual.html'), '<h1>Manual</h1>\n');
    git(p.dir, 'add', '.');
    git(p.dir, 'commit', '-qm', 'docs');

    const a = await p.start('ana-1', 'Manual: avisos');
    expect(a.codeAt).toMatchObject({ where: 'worktree', card: true });
    const ra = await p.deliver(a, {
      'docs/uso/02-funcionarios.md': '# Funcionários\nlinha do card\n',
      'docs/uso/10-novo.md': '# Novo\n',
      'client/public/manual.html': '<h1>Manual</h1>\n<p>do card</p>\n',
    });
    // A edição foi na cópia: o principal segue limpo e sem nenhum dos arquivos até a aprovação.
    expect(mainClean(p.dir)).toBe('');
    expect(await fs.readFile(at('docs', 'uso', '02-funcionarios.md'), 'utf8')).toBe('# Funcionários\n');
    expect(existsSync(at('docs', 'uso', '10-novo.md'))).toBe(false);
    expect(git(ra.codeAt!.path!, 'diff', '--name-only', 'main', 'HEAD').split(/\r?\n/).sort()).toEqual(['client/public/manual.html', 'docs/uso/02-funcionarios.md', 'docs/uso/10-novo.md']);

    // O dono deixa sujo OUTRO doc (o caso real: docs de um card em revisão): não trava a junção.
    await fs.writeFile(at('docs', 'uso', '04-tarefas.md'), '# Tarefas\nrascunho do dono\n');
    const out = await p.approveByOwner(ra.id);
    expect(out?.status).toBe('done');

    expect(await fs.readFile(at('docs', 'uso', '02-funcionarios.md'), 'utf8')).toBe('# Funcionários\nlinha do card\n');
    expect(await fs.readFile(at('docs', 'uso', '10-novo.md'), 'utf8')).toBe('# Novo\n');
    expect(await fs.readFile(at('client', 'public', 'manual.html'), 'utf8')).toBe('<h1>Manual</h1>\n<p>do card</p>\n');
    expect(await fs.readFile(at('docs', 'uso', '04-tarefas.md'), 'utf8')).toBe('# Tarefas\nrascunho do dono\n');
    const status = git(p.dir, 'status', '--porcelain', '--', '.', ':(exclude).myco');
    expect(status).toMatch(/M docs\/uso\/04-tarefas\.md/); // (o git() do teste apara a saída: sem o espaço da frente)
    expect(status).not.toMatch(/02-funcionarios|10-novo|manual\.html/);
    const joined = git(p.dir, 'diff', '--name-only', 'HEAD^1', 'HEAD'); // o commit de merge, contra o principal de antes
    expect(joined).toMatch(/docs\/uso\/02-funcionarios\.md/);
    expect(joined).toMatch(/docs\/uso\/10-novo\.md/);
    expect(joined).toMatch(/client\/public\/manual\.html/);
    expect(joined).not.toMatch(/04-tarefas/);
  });
});

describe('a aprovação do revisor (conclusão por IA)', () => {
  it('junta sozinha e vai a Finalizado; com o arquivo do card sujo no principal espera mais que o teto de 5 e junta quando limpo', async () => {
    const p = await proj('revisor', { policy: 'auto' });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await until(async () => (await p.get(ra.id)).review?.sessionId);
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'do dono\n');
    p.texts.set((await p.get(ra.id)).review!.sessionId, 'APROVADO\n\nTudo conferido.');
    await p.svc.onTurnDone((await p.get(ra.id)).review!.sessionId);
    await p.svc.mergesSettled();

    for (let i = 1; i <= 7; i++) await p.sweep(new Date(Date.now() + i * 60_000));
    const waiting = await p.get(ra.id);
    expect(waiting.status).toBe('review');
    expect(waiting.autoMerge?.stopped).toBeUndefined();
    expect(waiting.autoMerge?.wait).toMatchObject({ why: 'main-dirty' });
    expect(waiting.autoMerge?.wait?.detail).toContain('a.txt');

    await fs.rm(path.join(p.dir, 'a.txt'));
    await p.sweep(new Date(Date.now() + 20 * 60_000));
    const done = await p.get(ra.id);
    expect(done.status).toBe('done');
    expect(done.merged).toBeTruthy();
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    await until(async () => !existsSync(ra.codeAt!.path!));
  });
});

// SPEC "Desempenho" 9: a junção testa só o que o card traz (`scopedTestCommand`), na fila pesada; a rodada escopada não é a suíte, então não vira baseline dela (`suite:<sha>`).
describe('testes escopados na junção do card', () => {
  const suites = async (dir: string) => Object.keys(await readBaseline(dir)).filter((k) => k.startsWith('suite:'));

  it('com vitest e um arquivo de código no card: só os testes ligados a ele, com 2 processos, e nada de baseline da suíte', async () => {
    const p = await proj('escopado', { vitest: true });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'src.ts': 'export const x = 2;\n' });

    expect((await p.approveByOwner(ra.id))?.status).toBe('done');
    expect((await p.get(ra.id)).tests).toMatchObject({ ok: true, command: 'npx vitest related src.ts --run --passWithNoTests --maxWorkers=2' });
    expect(await suites(p.dir)).toEqual([]);
  });

  it('o card só mexe em texto (sem código e sem teste citando o arquivo): o `related` escopado, nunca a suíte inteira, e nada de baseline da suíte', async () => {
    const p = await proj('texto', { vitest: true });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'app.txt': body({ 1: 'do A' }) });

    expect((await p.approveByOwner(ra.id))?.status).toBe('done');
    expect((await p.get(ra.id)).tests).toMatchObject({ ok: true, command: 'npx vitest related app.txt --run --passWithNoTests --maxWorkers=2' });
    expect(await suites(p.dir)).toEqual([]);
  });

  it('no modo CI do projeto (server/ciMode.ts): junta sem rodar teste na máquina e a nota diz que ficaram para o CI do lote', async () => {
    const p = await proj('para-o-ci', { vitest: true, ci: true, markCi: true });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'src.ts': 'export const x = 2;\n' });
    const before = (await p.get(ra.id)).tests ?? null;

    const done = await p.approveByOwner(ra.id);
    expect(done?.status).toBe('done');
    expect((await p.get(ra.id)).tests ?? null).toEqual(before);
    expect(done!.history.some((h) => h.note === `mesclado em main (${done!.merged!.sha}); testes: ${CI_MERGE_REASON}`)).toBe(true);
    expect(await fs.readFile(path.join(p.dir, 'src.ts'), 'utf8')).toBe('export const x = 2;\n');
  });

  // t-f616e9: modo local (sem a marca) com workflows e acima do teto de testes diretos (o card mexe no núcleo, citado por muitos testes): nunca a suíte inteira.
  it('modo local acima do teto: tsc e os 15 testes diretos mais ligados, nunca `npm test`, e a nota diz que o resto fica para o CI do PR', async () => {
    const p = await proj('acima-do-teto', { vitest: true, ci: true, citing: 20 });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'src.ts': 'export const x = 2;\n' });

    const done = await p.approveByOwner(ra.id);
    expect(done?.status).toBe('done');
    const tests = (await p.get(ra.id)).tests!;
    expect(tests).toMatchObject({ ok: true });
    expect(tests.command).toMatch(/^npx vitest run tests\/t00\.test\.ts /);
    expect(tests.command.match(/tests\/\S+\.test\.ts/g)).toHaveLength(15);
    expect(tests.command).not.toContain('npm test');
    expect(done!.history.some((h) => h.note?.startsWith(`mesclado em main (${done!.merged!.sha}); testes: 20 testes diretos, acima do teto de 15: rodei o tsc e os 15 mais ligados aos arquivos mudados; os outros 5 ficam para o CI do PR`))).toBe(true);
    expect(await fs.readFile(path.join(p.dir, 'src.ts'), 'utf8')).toBe('export const x = 2;\n');
  });

  it('modo local acima do teto: o tsc vermelho barra a mescla (nada entra no principal) e volta ao responsável', async () => {
    const p = await proj('acima-do-teto-tsc', { vitest: true, ci: true, citing: 20 });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'src.ts': 'export const x = 2;\n', 'tsc-fail.txt': 'x\n' });
    const head = git(p.dir, 'rev-parse', 'HEAD');

    const out = await p.approveByOwner(ra.id);
    expect(out?.status).toBe('doing');
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(p.adjusts.at(-1)!.text).toContain('testes ficaram vermelhos');
    expect(mainClean(p.dir)).toBe('');
  });
});

describe('testes no worktree do card', () => {
  it('vermelhos com o principal dentro: nada entra no principal e o card volta ao responsável', async () => {
    const p = await proj('vermelho');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'ok.txt': 'nao' }); // quebra o `npm test` do projeto
    const head = git(p.dir, 'rev-parse', 'HEAD');

    const out = await p.approveByOwner(ra.id);
    expect(out?.status).toBe('doing');
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(p.dir, 'ok.txt'), 'utf8')).toBe('sim');
    expect(p.adjusts.at(-1)!.text).toContain('testes ficaram vermelhos');
    expect(mainClean(p.dir)).toBe('');
  });
});

// t-8f2a96: a junção que o Club tentou e não terminou (reinício, `main-dirty` tardio, tempo-limite) deixa na ponta do card o merge de sincronização que ELE criou (`Merge <base> em <branch>`); a nova tentativa
// aceita essa ponta. O que o funcionário commitou depois da entrega (ou um merge com a mesma cara e mudança escondida) continua barrado com "entregue de novo".
describe('a ponta do card com o merge de sincronização do Club', () => {
  /** O principal anda (commit do dono em `main.txt`) e o Club traz o principal para o card, como a linha `git merge` de `mergeCard`; devolve o sha da ponta. */
  const syncLikeTheClub = async (p: Awaited<ReturnType<typeof proj>>, card: Task) => {
    await fs.writeFile(path.join(p.dir, 'main.txt'), 'do principal\n');
    git(p.dir, 'add', 'main.txt');
    git(p.dir, 'commit', '-qm', 'commit do dono');
    git(card.codeAt!.path!, 'merge', '--no-edit', '-m', `Merge main em ${card.codeAt!.branch}`, git(p.dir, 'rev-parse', 'HEAD'));
    return git(card.codeAt!.path!, 'rev-parse', 'HEAD');
  };
  const approveByReviewer = async (p: Awaited<ReturnType<typeof proj>>, card: Task) => {
    await until(async () => (await p.get(card.id)).review?.sessionId);
    const review = (await p.get(card.id)).review!.sessionId;
    p.texts.set(review, 'APROVADO\n\nTudo conferido.');
    await p.svc.onTurnDone(review);
    await p.svc.mergesSettled();
  };

  it('tentativa cortada depois do merge de sincronização: a nova tentativa mescla (a conclusão por IA) e vai a Finalizado', async () => {
    const p = await proj('sync-do-club', { policy: 'auto' });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    const delivered = ra.checkpoint!.sha;
    const tip = await syncLikeTheClub(p, ra);
    expect(tip).not.toBe(delivered);

    await approveByReviewer(p, ra);
    await p.sweep(new Date(Date.now() + 60_000));

    const done = await p.get(ra.id);
    expect(done.status).toBe('done');
    expect(done.merged).toBeTruthy();
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(await fs.readFile(path.join(p.dir, 'main.txt'), 'utf8')).toBe('do principal\n');
    expect(mainClean(p.dir)).toBe('');
  });

  it('o "Aprovar entrega" do dono também passa com a ponta sincronizada', async () => {
    const p = await proj('sync-do-dono');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await syncLikeTheClub(p, ra);
    expect((await p.approveByOwner(ra.id))?.status).toBe('done');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('commit do funcionário DEPOIS da entrega continua barrado: "entregue de novo", e nada entra no principal', async () => {
    const p = await proj('sync-mais-commit', { policy: 'auto' });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await syncLikeTheClub(p, ra);
    await fs.writeFile(path.join(ra.codeAt!.path!, 'extra.txt'), 'depois da entrega\n');
    git(ra.codeAt!.path!, 'add', 'extra.txt');
    git(ra.codeAt!.path!, 'commit', '-qm', 'mexi depois da entrega');
    const head = git(p.dir, 'rev-parse', 'HEAD');

    await approveByReviewer(p, ra);
    await p.sweep(new Date(Date.now() + 60_000));

    const stopped = await p.get(ra.id);
    expect(stopped.status).toBe('review');
    expect(stopped.autoMerge?.stopped?.detail).toContain('entregue de novo');
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(path.join(p.dir, 'extra.txt'))).toBe(false);
  });

  it('merge com o assunto do Club mas mudança escondida (ou com o segundo pai fora do principal) também é barrado', async () => {
    const p = await proj('sync-falso');
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    const wt = ra.codeAt!.path!;
    await fs.writeFile(path.join(p.dir, 'main.txt'), 'do principal\n');
    git(p.dir, 'add', 'main.txt');
    git(p.dir, 'commit', '-qm', 'commit do dono');
    git(wt, 'merge', '--no-commit', '--no-ff', git(p.dir, 'rev-parse', 'HEAD'));
    await fs.writeFile(path.join(wt, 'escondido.txt'), 'não revisado\n'); // vai no merge, fora do que o git juntaria sozinho
    git(wt, 'add', 'escondido.txt');
    git(wt, 'commit', '-qm', `Merge main em ${ra.codeAt!.branch}`);
    const head = git(p.dir, 'rev-parse', 'HEAD');

    expect((await p.approveByOwner(ra.id)).autoMerge?.stopped?.detail).toMatch(/entregue de novo/); // a mescla para em segundo plano: o motivo fica no card, não no 409 do clique
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(path.join(p.dir, 'escondido.txt'))).toBe(false);

    // Segundo pai que o principal não tem (commit de outro branch): não é "o principal para dentro do card".
    git(wt, 'reset', '-q', '--hard', ra.checkpoint!.sha);
    git(wt, 'checkout', '-q', '-b', 'lateral');
    await fs.writeFile(path.join(wt, 'lateral.txt'), 'x\n');
    git(wt, 'add', 'lateral.txt');
    git(wt, 'commit', '-qm', 'lateral');
    git(wt, 'checkout', '-q', ra.codeAt!.branch!);
    git(wt, 'merge', '--no-edit', '-m', `Merge main em ${ra.codeAt!.branch}`, 'lateral');
    expect((await p.approveByOwner(ra.id)).autoMerge?.stopped?.detail).toMatch(/entregue de novo/); // a mescla para em segundo plano: o motivo fica no card, não no 409 do clique
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
  });
});

// t-a51e14: aprovação do revisor com a pasta do card sumida, e a mescla explícita do dono com conflito.
describe('aprovação sem a pasta do card e mescla do dono com conflito', () => {
  const approveByReviewer = async (p: Awaited<ReturnType<typeof proj>>, card: Task) => {
    await until(async () => (await p.get(card.id)).review?.sessionId);
    const review = (await p.get(card.id)).review!.sessionId;
    p.texts.set(review, 'APROVADO\n\nTudo conferido.');
    await p.svc.onTurnDone(review);
    await p.svc.mergesSettled();
  };
  const patchCard = async (dir: string, id: string, fields: Record<string, unknown>) => {
    const file = path.join(dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    Object.assign(all.find((t) => t.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };

  it.each([
    ['conclusão por IA', 'auto' as const],
    ['sem política escolhida', undefined],
  ])('pasta do card apagada antes do veredito (%s): o card fica em Revisão, não vai a Finalizado, e o motivo está no card', async (_label, policy) => {
    const p = await proj(`pasta-sumiu-${policy ?? 'padrao'}`, policy ? { policy } : {});
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await fs.rm(ra.codeAt!.path!, { recursive: true, force: true });
    const head = git(p.dir, 'rev-parse', 'HEAD');

    await approveByReviewer(p, ra);

    const out = await p.get(ra.id);
    expect(out.status).toBe('review');
    expect(out.merged).toBeUndefined();
    expect(out.autoMerge?.stopped?.detail).toContain('a worktree do card não existe mais');
    expect(p.notes(out).filter((x) => x.includes('a worktree do card não existe mais'))).toHaveLength(1);
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    // A varredura do tick não reaplica o veredito nem repete a nota.
    await p.svc.tick(new Date(Date.now() + 120_000), 'p');
    await p.svc.mergesSettled();
    const again = await p.get(ra.id);
    expect(again.status).toBe('review');
    expect(p.notes(again).filter((x) => x.includes('a worktree do card não existe mais'))).toHaveLength(1);
  });

  it('card de worktree sem responsável (staffId vazio) com a pasta sumida também não vai a Finalizado', async () => {
    const p = await proj('pasta-sumiu-sem-dono', { policy: 'auto' });
    const a = await p.start('ana-1', 'A');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    await patchCard(p.dir, ra.id, { staffId: null });
    await fs.rm(ra.codeAt!.path!, { recursive: true, force: true });
    await approveByReviewer(p, ra);
    const out = await p.get(ra.id);
    expect(out.status).toBe('review');
    expect(out.merged).toBeUndefined();
  });

  it('mescla explícita do dono (rota merge) com conflito: volta ao responsável com os arquivos, o principal não é tocado e o conflito fica no worktree', async () => {
    const p = await proj('merge-dono-conflito');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'app.txt': body({ 5: 'versão do A' }) });
    const rb = await p.deliver(b, { 'app.txt': body({ 5: 'versão do B' }) });
    await p.approveByOwner(ra.id);
    const head = git(p.dir, 'rev-parse', 'HEAD');

    const out = await p.svc.merge('p', rb.id, false, true);

    expect(out?.status).toBe('doing');
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(mainClean(p.dir)).toBe('');
    const sent = p.adjusts.at(-1)!;
    expect(sent.staffId).toBe('bia-1');
    expect(sent.text).toContain('`app.txt`');
    expect(sent.text).toContain('worktree');
    expect(p.notes(await p.get(rb.id)).some((x) => x.includes('mescla do dono falhou') && x.includes('app.txt') && x.includes('devolvida ao responsável'))).toBe(true);
    expect(git(rb.codeAt!.path!, 'diff', '--name-only', '--diff-filter=U')).toBe('app.txt');
  });
});