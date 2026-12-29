import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureCardWorktree } from '../server/cardWorktree';
import { ensureWorktree } from '../server/staff/worktree';
import { checkpoint, checkpointOutcome, dropReviewRef, listReviewRefs, reviewRefHolds, reviewRefOf, snapshotDelivery, type CodePlace } from '../server/taskCode';
import { ownAlerts, parseNoDelivery, parseVerdict, stuckState, TaskService } from '../server/tasks';
import type { StaffProfile, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-ad0859 (caso t-804828): o revisor de um card com worktree recebe uma referência verificável que contém EXATAMENTE a entrega (um commit de snapshot, lido de qualquer pasta do projeto, com o diff embutido) e
// o caminho onde ler; o revisor que mesmo assim não acha o código diz SEM ENTREGA, e isso é falha do Club (aviso a quem pediu, pedido refeito), nunca reprovação do responsável. Git e worktree de verdade.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-revsnap-'));
});
afterAll(() => removeTemp(root));

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text);
const names = (out: string) => out.split(/\r?\n/).filter(Boolean).sort();

/** Projeto git com a.ts, b.ts, c.ts e other.ts commitados na main (e `.claude/` ignorado, onde ficam as worktrees). */
async function repo(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  await write(dir, '.gitignore', '.claude/\n');
  for (const f of ['a.ts', 'b.ts', 'c.ts', 'other.ts']) await write(dir, f, `export const ${f[0]} = 1;\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}

/** O lugar do código de cada tipo de worktree: a do funcionário (legado, `myco/<ficha>`) e a do card (`myco-card/<tarefa>`). */
const KINDS = [
  { kind: 'do funcionário', make: async (dir: string, _id: string) => ({ ...(await ensureWorktree(dir, 'ana-1')), codeAt: { where: 'worktree' as const, branch: 'myco/ana-1' } }) },
  {
    kind: 'do card',
    make: async (dir: string, id: string) => {
      const cw = await ensureCardWorktree(dir, id);
      return { path: cw.path, branch: cw.branch, codeAt: { where: 'worktree' as const, branch: cw.branch, path: cw.path, card: true as const } };
    },
  },
];

/** O trabalho de uma entrega que o git não commitou (o caso t-804828): a.ts e b.ts STAGED, c.ts alterado sem stage, n.ts novo; e other.ts alterado, que NÃO é da tarefa. */
async function dirtyWork(wt: string) {
  await write(wt, 'a.ts', 'export const a = 2;\n');
  await write(wt, 'b.ts', 'export const b = 2;\n');
  git(wt, 'add', 'a.ts', 'b.ts');
  await write(wt, 'c.ts', 'export const c = 2;\n');
  await write(wt, 'n.ts', 'export const n = 1;\n');
  await write(wt, 'other.ts', 'export const o = 2;\n');
}

describe.each(KINDS)('snapshot da entrega: worktree $kind', ({ make }) => {
  it('trabalho staged, sem stage e novo, sem commit: o snapshot tem exatamente os arquivos da tarefa, e o ref é lido da pasta principal', async () => {
    const dir = await repo(`snap-${Math.random().toString(36).slice(2, 8)}`);
    const wt = await make(dir, 't-snap01');
    await dirtyWork(wt.path);
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch };
    const headBefore = git(wt.path, 'rev-parse', 'HEAD');
    const statusBefore = git(wt.path, 'status', '--porcelain');

    const { snapshot, outside } = await snapshotDelivery(place, 't-snap01', ['a.ts', 'b.ts', 'c.ts', 'n.ts'], 'Filtro de datas', 'main');
    expect(snapshot).not.toBeNull();
    expect(snapshot!.ref).toBe('refs/myco/review/t-snap01');
    expect([...snapshot!.files].sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'n.ts']);
    expect(outside).toEqual(['other.ts']);

    // Da PASTA PRINCIPAL (que não tem o código): o ref resolve para o commit, e o diff dele é só dos quatro arquivos.
    expect(git(dir, 'rev-parse', reviewRefOf('t-snap01'))).toBe(snapshot!.sha);
    expect(names(git(dir, 'diff', '--name-only', snapshot!.from, snapshot!.sha))).toEqual(['a.ts', 'b.ts', 'c.ts', 'n.ts']);
    expect(git(dir, 'show', `${snapshot!.sha}:n.ts`)).toContain('export const n = 1;');
    expect(git(dir, 'show', `${snapshot!.sha}:other.ts`)).toContain('export const o = 1;'); // o de outra tarefa fica como estava no HEAD
    expect(snapshot!.diff).toContain('+export const a = 2;');
    expect(snapshot!.diff).not.toContain('other.ts');
    expect(await reviewRefHolds(dir, 't-snap01', snapshot!.sha)).toBe(true);
    expect(git(dir, 'rev-parse', `${snapshot!.sha}^`)).toBe(headBefore); // o pai do snapshot é o HEAD lido uma vez

    // Nada da worktree do funcionário mudou: HEAD, stage e árvore como estavam (a1 e b ainda staged, o resto como estava), nenhum arquivo temporário do índice.
    expect(git(wt.path, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(git(wt.path, 'status', '--porcelain')).toBe(statusBefore);
    const gitDir = git(wt.path, 'rev-parse', '--absolute-git-dir');
    expect((await fs.readdir(gitDir)).filter((f) => f.startsWith('myco-review-'))).toEqual([]);
    expect(await listReviewRefs(dir)).toEqual(['t-snap01']);
  });

  it('nada da tarefa sujo (já commitado): sem snapshot; o sujo fora da lista ainda vem em `outside`', async () => {
    const dir = await repo(`snapclean-${Math.random().toString(36).slice(2, 8)}`);
    const wt = await make(dir, 't-snap02');
    await write(wt.path, 'other.ts', 'export const o = 3;\n');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch };
    expect(await snapshotDelivery(place, 't-snap02', ['a.ts'], 'x', 'main')).toEqual({ snapshot: null, outside: ['other.ts'] });
    expect(await listReviewRefs(dir)).toEqual([]);
  });

  it('o commit que o git recusa (hook) NÃO devolve o HEAD de outra entrega: sem checkpoint e com o motivo', async () => {
    const dir = await repo(`hook-${Math.random().toString(36).slice(2, 8)}`);
    const wt = await make(dir, 't-snap03');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch };
    const head = git(wt.path, 'rev-parse', 'HEAD');
    // Executável: no Linux o git ignora hook sem o bit de execução (no Windows ele roda de qualquer jeito).
    await fs.writeFile(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "bloqueado pelo hook do teste" >&2\nexit 1\n', { mode: 0o755 });
    await dirtyWork(wt.path);

    const out = await checkpointOutcome(place, 'Filtro de datas');
    expect(out.sha).toBeNull();
    expect(out.failed).toContain('bloqueado pelo hook do teste');
    expect(await checkpoint(place, 'Filtro de datas')).toBeNull();
    expect(git(wt.path, 'rev-parse', 'HEAD')).toBe(head); // nada foi commitado
    expect(git(wt.path, 'status', '--porcelain')).toContain('M  a.ts'); // e o trabalho segue staged (o `add -A` do checkpoint ficou), como no caso real

    // O snapshot, que não roda hook, pega o trabalho mesmo assim.
    const { snapshot } = await snapshotDelivery(place, 't-snap03', ['a.ts', 'b.ts', 'c.ts', 'n.ts'], 'Filtro de datas', 'main');
    expect(snapshot?.files.length).toBe(4);

    // Sem o hook, o commit sai e o checkpoint é o commit NOVO (não o HEAD de antes).
    await fs.rm(path.join(dir, '.git', 'hooks', 'pre-commit'));
    const ok = await checkpointOutcome(place, 'Filtro de datas');
    expect(ok.failed).toBeUndefined();
    expect(ok.sha).toBe(git(wt.path, 'rev-parse', 'HEAD'));
    expect(ok.sha).not.toBe(head);
  });
});

describe('snapshot: duas tarefas na mesma worktree do funcionário', () => {
  it('a referência de cada uma leva só os arquivos dela; o da outra vem como sujo fora da lista', async () => {
    const dir = await repo(`duas-${Math.random().toString(36).slice(2, 8)}`);
    const wt = await ensureWorktree(dir, 'ana-1');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch };
    await write(wt.path, 'a.ts', 'export const a = 2;\n'); // da tarefa 1
    await write(wt.path, 'b.ts', 'export const b = 2;\n'); // da tarefa 2, na mesma worktree

    const one = await snapshotDelivery(place, 't-um', ['a.ts'], 'Um', 'main');
    const two = await snapshotDelivery(place, 't-dois', ['b.ts'], 'Dois', 'main');
    expect(one.snapshot!.files).toEqual(['a.ts']);
    expect(one.outside).toEqual(['b.ts']);
    expect(two.snapshot!.files).toEqual(['b.ts']);
    expect(two.outside).toEqual(['a.ts']);
    expect(names(git(dir, 'diff', '--name-only', one.snapshot!.from, reviewRefOf('t-um')))).toEqual(['a.ts']);
    expect(names(git(dir, 'diff', '--name-only', two.snapshot!.from, reviewRefOf('t-dois')))).toEqual(['b.ts']);
    expect((await listReviewRefs(dir)).sort()).toEqual(['t-dois', 't-um']);
  });

  it('o mesmo arquivo nas duas tarefas: o hunk dela e o da outra não se separam, e o pedido avisa (ver requestReview)', async () => {
    const dir = await repo(`mesmo-${Math.random().toString(36).slice(2, 8)}`);
    const wt = await ensureWorktree(dir, 'ana-1');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch };
    await write(wt.path, 'a.ts', 'export const a = 2;\nexport const a2 = 3;\n');
    const { snapshot } = await snapshotDelivery(place, 't-um', ['a.ts'], 'Um', 'main');
    // O git não separa hunks de duas tarefas no mesmo arquivo: vai o arquivo todo (o aviso de arquivo compartilhado é o `shared` do pedido, testado abaixo).
    expect(snapshot!.diff).toContain('+export const a2 = 3;');
  });
});

describe('snapshot: ref e ciclo de vida', () => {
  it('id de tarefa que não é nome de ref é recusado; apagar o ref não deixa rastro; o push de branch não leva `refs/myco`', async () => {
    const dir = await repo(`ref-${Math.random().toString(36).slice(2, 8)}`);
    const wt = await ensureWorktree(dir, 'ana-1');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch };
    await write(wt.path, 'a.ts', 'export const a = 2;\n');
    expect(await snapshotDelivery(place, '../x', ['a.ts'], 'x', 'main')).toEqual({ snapshot: null, outside: [] });
    expect(await snapshotDelivery(place, 't-ref', ['a.ts'], 'x', 'main')).toMatchObject({ snapshot: { ref: 'refs/myco/review/t-ref' } });

    // Um push como o do Club (refspec explícito, ver gitMcp e release) só leva o branch: o remoto não ganha `refs/myco`.
    const remote = path.join(root, `remote-${Math.random().toString(36).slice(2, 8)}.git`);
    git(root, 'init', '-q', '--bare', remote);
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', 'origin', 'main:refs/heads/main');
    git(wt.path, 'push', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', 'origin', `HEAD:refs/heads/${wt.branch.replace('/', '-')}`);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).not.toContain('refs/myco');

    // Apagar "só se ainda for este commit": um snapshot refeito no meio (card reaberto) é outro commit e fica.
    const old = git(dir, 'rev-parse', reviewRefOf('t-ref'));
    await write(wt.path, 'a.ts', 'export const a = 3;\n');
    await snapshotDelivery(place, 't-ref', ['a.ts'], 'x', 'main');
    expect(git(dir, 'rev-parse', reviewRefOf('t-ref'))).not.toBe(old);
    await dropReviewRef(dir, 't-ref', old);
    expect(await listReviewRefs(dir)).toEqual(['t-ref']);
    await dropReviewRef(dir, 't-ref', git(dir, 'rev-parse', reviewRefOf('t-ref')));
    expect(await listReviewRefs(dir)).toEqual([]);
    await dropReviewRef(dir, 't-ref'); // de novo: sem erro
  });
});

describe('SEM ENTREGA na primeira linha', () => {
  it('só a primeira linha vale, em maiúsculas; o veredito vence', () => {
    expect(parseNoDelivery('SEM ENTREGA: o caminho não abre')).toEqual({ said: 'o caminho não abre' });
    expect(parseNoDelivery('**SEM ENTREGA:** o ref não existe\ntentei git -C')).toEqual({ said: 'o ref não existe tentei git -C' });
    expect(parseNoDelivery('\n\n`SEM ENTREGA:`')).toEqual({ said: 'sem detalhe' });
    // Só a forma exata, com os dois-pontos: outra frase que COMEÇA com "SEM ENTREGA" não é o sinal.
    expect(parseNoDelivery('SEM ENTREGA DE TESTES: a tarefa não trouxe testes')).toBeNull();
    expect(parseNoDelivery('SEM ENTREGA — o ref não existe')).toBeNull();
    expect(parseNoDelivery('SEM ENTREGA')).toBeNull();
    expect(parseNoDelivery('sem entrega: minúsculas não valem')).toBeNull();
    expect(parseNoDelivery('REPROVADO\n\nSEM ENTREGA: no meio')).toBeNull();
    expect(parseNoDelivery('Achei: SEM ENTREGA')).toBeNull();
    expect(parseNoDelivery('SEM ENTREGAS: outra coisa')).toBeNull();
    expect(parseNoDelivery(null)).toBeNull();
    expect(parseVerdict('SEM ENTREGA: x')).toBeNull(); // não é veredito
  });
});

// ---- o pedido de revisão e o SEM ENTREGA, pelo serviço ----

interface Sent {
  staffId: string;
  text: string;
  place?: { path: string; branch: string };
}

async function board(name: string, opts: { worktree: boolean }) {
  const dir = await repo(name);
  const people: Record<string, StaffProfile> = {
    'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: opts.worktree, servers: [] } as unknown as StaffProfile,
    'rev-1': { id: 'rev-1', name: 'Rui', role: 'Revisor', autonomy: 'acceptEdits', worktree: false, servers: [] } as unknown as StaffProfile,
    'ger-1': { id: 'ger-1', name: 'Gil', role: 'Gestor', autonomy: 'acceptEdits', worktree: false, servers: [] } as unknown as StaffProfile,
  };
  const sent: Sent[] = [];
  const told: Array<{ to: string; text: string }> = [];
  const texts = new Map<string, string>();
  /** `failSend`: a abertura da conversa de revisão falha (reinício, limite de consumo). */
  const flags = { failSend: false };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, _force, _override, _reviewOnly, place) => {
      if (flags.failSend) throw new Error('a conversa está fechando');
      sent.push({ staffId, text, ...(place && { place }) });
      return `s-${sent.length}`;
    },
    sendTo: async (_p, session) => session,
    branchFor: async () => null,
    isWorking: () => false,
    isSessionWorking: () => false,
    lastText: (session) => texts.get(session) ?? null,
    notify: async (_p, to, text) => {
      told.push({ to, text });
    },
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
  });
  const file = path.join(dir, '.myco', 'tasks.json');
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    Object.assign(all.find((x) => x.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  const card = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  /** Tarefa da Ana em "revisão", entregue (sem checkpoint), com o código na worktree do tipo pedido e os arquivos que a edição registrou. */
  const delivered = async (title: string, kind: (typeof KINDS)[number], changedFiles: string[], extra: Record<string, unknown> = {}) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title, description: `Pedido de ${title}`, staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    const wt = await kind.make(dir, t.id);
    await patch(t.id, { status: 'review', requestedBy: 'ger-1', changedFiles, codeAt: wt.codeAt, delivery: { at: '2026-01-01T00:00:00.000Z', summary: 'feito' }, ...extra });
    return { id: t.id, wt };
  };
  return { dir, svc, sent, told, texts, flags, patch, card, delivered };
}

describe.each(KINDS)('pedido de revisão: worktree $kind', (kind) => {
  it('entrega sem commit: o pedido cita o snapshot (sha, ref), o caminho, o diff embutido e o sujo fora da lista; a revisão só LÊ a pasta', async () => {
    const b = await board(`req-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', kind, ['a.ts', 'b.ts', 'c.ts', 'n.ts']);
    await dirtyWork(wt.path);

    await b.svc.requestReview('p', id, 'rev-1');
    const sha = git(b.dir, 'rev-parse', reviewRefOf(id));
    const asked = b.sent.at(-1)!;
    expect(asked.staffId).toBe('rev-1');
    expect(asked.text).toContain(sha);
    expect(asked.text).toContain(`refs/myco/review/${id}`);
    expect(asked.text).toContain(wt.path); // o caminho onde ler
    expect(asked.text).toContain('+export const a = 2;'); // o diff embutido
    expect(asked.text).toContain('+export const n = 1;'); // arquivo novo sem rastreio também
    expect(asked.text).not.toContain('+export const o = 2;'); // o de outra tarefa não entra no diff
    expect(asked.text).toContain('Arquivos sujos fora da lista: other.ts');
    expect(asked.text).toContain('SEM ENTREGA');
    expect(asked.place).toEqual({ path: wt.path, branch: wt.branch }); // a pasta chega à conversa de revisão para ser lida (`--add-dir`)
    expect((await b.card(id)).review).toMatchObject({ snapshot: { sha, ref: `refs/myco/review/${id}`, outside: ['other.ts'] } });
    expect([...(await b.card(id)).review!.snapshot!.files].sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'n.ts']);
  });

  it('com checkpoint bom e worktree limpa: só a referência de sempre, sem snapshot nem diff embutido (o pedido não incha)', async () => {
    const b = await board(`clean-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', kind, ['a.ts']);
    await write(wt.path, 'a.ts', 'export const a = 2;\n');
    git(wt.path, 'add', 'a.ts');
    git(wt.path, 'commit', '-qm', 'Filtro de datas', '--no-verify');
    await b.patch(id, { checkpoint: { sha: git(wt.path, 'rev-parse', 'HEAD'), at: '2026-01-01T00:00:00.000Z' } });

    await b.svc.requestReview('p', id, 'rev-1');
    const text = b.sent.at(-1)!.text;
    expect(text).toContain(wt.path);
    expect(text).not.toContain('refs/myco/review');
    expect(text).not.toContain('+export const a = 2;');
    expect(text).not.toContain('Arquivos sujos fora da lista');
    expect((await b.card(id)).review?.snapshot).toBeUndefined();
    expect(await listReviewRefs(b.dir)).toEqual([]);
  });

  it('checkpoint bom mas a worktree voltou a ficar suja: snapshot, e o arquivo sujo fora da lista é dito', async () => {
    const b = await board(`suja-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', kind, ['a.ts']);
    await write(wt.path, 'a.ts', 'export const a = 2;\n');
    git(wt.path, 'add', 'a.ts');
    git(wt.path, 'commit', '-qm', 'Filtro de datas', '--no-verify');
    await b.patch(id, { checkpoint: { sha: git(wt.path, 'rev-parse', 'HEAD'), at: '2026-01-01T00:00:00.000Z' } });
    await write(wt.path, 'a.ts', 'export const a = 3;\n'); // mexida depois do commit
    await write(wt.path, 'sobra-de-script.ts', 'export const s = 1;\n'); // edição por shell, fora da lista

    await b.svc.requestReview('p', id, 'rev-1');
    const text = b.sent.at(-1)!.text;
    expect(text).toContain(`refs/myco/review/${id}`);
    expect(text).toContain('+export const a = 3;');
    expect(text).toContain('Arquivos sujos fora da lista: sobra-de-script.ts');
  });
});

describe('pedido de revisão: duas tarefas da mesma pessoa na mesma worktree', () => {
  it('cada pedido cita só os arquivos da tarefa dele; o da outra vem como sujo fora da lista', async () => {
    const b = await board(`pedidos-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const um = await b.delivered('Tela A', KINDS[0]!, ['a.ts']);
    const dois = await b.delivered('Tela B', KINDS[0]!, ['b.ts']);
    await write(um.wt.path, 'a.ts', 'export const a = 2;\n');
    await write(um.wt.path, 'b.ts', 'export const b = 2;\n');

    await b.svc.requestReview('p', um.id, 'rev-1');
    const first = b.sent.at(-1)!.text;
    await b.svc.requestReview('p', dois.id, 'rev-1');
    const second = b.sent.at(-1)!.text;
    expect(first).toContain('+export const a = 2;');
    expect(first).not.toContain('+export const b = 2;');
    expect(first).toContain('Arquivos sujos fora da lista: b.ts');
    expect(second).toContain('+export const b = 2;');
    expect(second).not.toContain('+export const a = 2;');
    expect(second).toContain('Arquivos sujos fora da lista: a.ts');
    expect(names(git(b.dir, 'diff', '--name-only', 'main', reviewRefOf(um.id)))).toEqual(['a.ts']);
    expect(names(git(b.dir, 'diff', '--name-only', 'main', reviewRefOf(dois.id)))).toEqual(['b.ts']);
  });

  it('sem worktree (o código está no projeto): sem snapshot, sem a exceção SEM ENTREGA, e nenhuma pasta extra', async () => {
    const b = await board(`projeto-${Math.random().toString(36).slice(2, 8)}`, { worktree: false });
    const t = (await b.svc.create('p', { acceptance: '1. ok', title: 'No projeto', description: 'x', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await b.patch(t.id, { status: 'review', changedFiles: ['a.ts'], codeAt: { where: 'project', branch: 'main' }, delivery: { at: '2026-01-01T00:00:00.000Z', summary: 'feito' } });
    await write(b.dir, 'a.ts', 'export const a = 2;\n');
    await b.svc.requestReview('p', t.id, 'rev-1');
    const asked = b.sent.at(-1)!;
    expect(asked.text).not.toContain('SEM ENTREGA');
    expect(asked.text).not.toContain('refs/myco/review');
    expect(asked.place).toBeUndefined();
    expect(await listReviewRefs(b.dir)).toEqual([]);
  });
});

describe.each(KINDS)('revisor que não acha a entrega: worktree $kind', (kind) => {
  it('SEM ENTREGA não é reprovação: aviso de falha do Club a quem pediu, referência refeita e pedido repetido UMA vez; na 2ª vez a tarefa fica parada para quem pediu', async () => {
    const b = await board(`miss-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', kind, ['a.ts', 'b.ts']);
    await dirtyWork(wt.path);
    await b.svc.requestReview('p', id, 'rev-1', false, { delivery: { at: '2026-01-01T00:00:00.000Z' } });
    expect(b.sent).toHaveLength(1);
    const firstSha = git(b.dir, 'rev-parse', reviewRefOf(id));
    // O ref some do repositório antes do revisor responder (o caso "a referência não existe").
    git(b.dir, 'update-ref', '-d', reviewRefOf(id));

    b.texts.set('s-1', 'SEM ENTREGA: o caminho da worktree não abre e o commit citado não existe');
    await b.svc.onTurnDone('s-1');

    const after = await b.card(id);
    expect(after.status).toBe('review');
    expect(after.reviewMiss).toMatchObject({ times: 1, refOk: false, said: expect.stringContaining('o caminho da worktree não abre') });
    expect(after.rejections ?? []).toEqual([]); // não é reprovação
    expect(after.reworkRounds ?? 0).toBe(0);
    expect(after.reviewRounds ?? 0).toBe(0); // nem rodada de revisão
    expect(after.contest).toBeUndefined();
    expect(after.history.some((h) => /reprovada/.test(h.note ?? ''))).toBe(false);
    // O aviso vai a quem pediu, dizendo que a falha é do Club.
    expect(b.told).toHaveLength(1);
    expect(b.told[0]).toMatchObject({ to: 'ger-1' });
    expect(b.told[0]!.text).toContain('Falha do Claudio’s Club, não do responsável');
    expect(b.told[0]!.text).toContain('já não existe');
    // O pedido foi repetido ao mesmo revisor, com a referência REFEITA (o ref existe de novo) e a conversa nova.
    expect(b.sent).toHaveLength(2);
    expect(b.sent[1]).toMatchObject({ staffId: 'rev-1' });
    expect(after.review?.sessionId).toBe('s-2');
    expect(git(b.dir, 'rev-parse', reviewRefOf(id))).toMatch(/^[0-9a-f]{40}$/);
    expect(b.sent[1]!.text).toContain(git(b.dir, 'rev-parse', reviewRefOf(id)));
    expect(firstSha).toMatch(/^[0-9a-f]{40}$/);
    expect(stuckState(after)).toBeNull(); // 1ª vez: o Club resolve sozinho

    // 2ª vez nesta entrega: sem terceiro pedido; a tarefa vira parada de quem pediu, com o motivo "falha do Club".
    b.texts.set('s-2', 'SEM ENTREGA: de novo não achei');
    await b.svc.onTurnDone('s-2');
    const stuck = await b.card(id);
    expect(stuck.reviewMiss).toMatchObject({ times: 2, refOk: true });
    expect(stuck.rejections ?? []).toEqual([]);
    expect(b.sent).toHaveLength(2);
    expect(stuckState(stuck)).toMatchObject({ reason: expect.stringContaining('falha do Club, não do responsável'), humanAction: 'review', selfHeals: false });
    expect(ownAlerts([stuck]).map((a) => a.task.id)).toEqual([id]);
    expect(b.told).toHaveLength(2);
    expect(b.told[1]!.text).toContain('A tarefa fica em Revisão');
  });

  it('o veredito de verdade segue como sempre: REPROVADO reprova (não vira SEM ENTREGA)', async () => {
    const b = await board(`veredito-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', kind, ['a.ts']);
    await write(wt.path, 'a.ts', 'export const a = 2;\n');
    await b.svc.requestReview('p', id, 'rev-1', true, { assign: true, delivery: { at: '2026-01-01T00:00:00.000Z' } });
    // REPROVADO com o bloco de bloqueadores (o formato que a base exige: sem ele a reprovação é falha de protocolo, ver `recoverReview`).
    b.texts.set('s-1', 'REPROVADO\n\n🔴 a.ts:1 — SEM ENTREGA do que foi pedido\n\n[BLOQUEADORES]\nR1 | a.ts:1 | falta o que foi pedido | rodar tests/a.test.ts e ficar verde | bug\n[/BLOQUEADORES]');
    await b.svc.onTurnDone('s-1');
    const after = await b.card(id);
    expect(after.reviewMiss).toBeUndefined();
    expect(after.review?.verdict).toBe('rejected');
  });
});

describe('SEM ENTREGA: o pedido repetido que não sai não deixa o card sem ninguém olhar', () => {
  it('a retentativa falha: a marca fica GRAVADA (retryPending), a caixa acusa depois de REVIEW_WAIT_MS e o tick a refaz quando a conversa abre', async () => {
    const b = await board(`retomavel-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', KINDS[0]!, ['a.ts']);
    await write(wt.path, 'a.ts', 'export const a = 2;\n');
    await b.svc.requestReview('p', id, 'rev-1', false, { delivery: { at: '2026-01-01T00:00:00.000Z' } });
    expect(b.sent).toHaveLength(1);

    b.flags.failSend = true; // a conversa do pedido repetido não abre (reinício, limite de consumo)
    b.texts.set('s-1', 'SEM ENTREGA: não achei');
    await b.svc.onTurnDone('s-1');
    const stuck = await b.card(id);
    expect(b.sent).toHaveLength(1); // nada saiu
    expect(stuck.reviewMiss).toMatchObject({ times: 1, retryPending: true });
    expect(stuck.history.filter((h) => /não deu para repetir o pedido de revisão/.test(h.note ?? ''))).toHaveLength(1);
    // Cobrado: no começo é o Club que resolve; passado o prazo, é do dono (ação "revisão"), com o motivo.
    expect(stuckState(stuck, Date.parse(stuck.reviewMiss!.at) + 1000)).toMatchObject({ selfHeals: true, humanAction: null });
    expect(stuckState(stuck, Date.parse(stuck.reviewMiss!.at) + 31 * 60_000)).toMatchObject({ selfHeals: false, humanAction: 'review', reason: expect.stringContaining('falha do Club, não do responsável') });

    // O tick tenta de novo: com a falha seguindo, a nota não se repete; com a conversa abrindo, o pedido sai e a marca some.
    await b.svc.tick(new Date());
    expect((await b.card(id)).history.filter((h) => /não deu para repetir o pedido de revisão/.test(h.note ?? ''))).toHaveLength(1);
    b.flags.failSend = false;
    await b.svc.tick(new Date());
    const healed = await b.card(id);
    expect(b.sent).toHaveLength(2);
    expect(healed.review?.sessionId).toBe('s-2');
    expect(healed.reviewMiss?.retryPending).toBeUndefined();
    expect(healed.reviewMiss?.times).toBe(1);
    expect(healed.rejections ?? []).toEqual([]);
    expect(healed.reviewRounds ?? 0).toBe(0);
  });

  it('o aviso diz o que acontece com a tarefa pelo estado dela: sem revisor marcado ou fora de Revisão, não promete "fica em Revisão" nem repete o pedido', async () => {
    const semRevisor = await board(`sem-revisor-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const a = await semRevisor.delivered('Sem revisor', KINDS[0]!, ['a.ts']);
    await write(a.wt.path, 'a.ts', 'export const a = 2;\n');
    await semRevisor.svc.requestReview('p', a.id, 'rev-1', false, { delivery: { at: '2026-01-01T00:00:00.000Z' } });
    await semRevisor.patch(a.id, { reviewerId: null }); // o dono tirou o revisor depois do pedido
    semRevisor.texts.set('s-1', 'SEM ENTREGA: não achei');
    await semRevisor.svc.onTurnDone('s-1');
    expect(semRevisor.sent).toHaveLength(1);
    expect(semRevisor.told[0]!.text).toContain('não tem este revisor marcado');
    expect(semRevisor.told[0]!.text).not.toContain('fica em Revisão');
    expect((await semRevisor.card(a.id)).reviewMiss?.retryPending).toBeUndefined();

    const fora = await board(`fora-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const c = await fora.delivered('Fora de revisão', KINDS[0]!, ['a.ts']);
    await write(c.wt.path, 'a.ts', 'export const a = 2;\n');
    await fora.svc.requestReview('p', c.id, 'rev-1', false, { delivery: { at: '2026-01-01T00:00:00.000Z' } });
    await fora.patch(c.id, { status: 'doing' }); // a tarefa voltou ao responsável
    fora.texts.set('s-1', 'SEM ENTREGA: não achei');
    await fora.svc.onTurnDone('s-1');
    expect(fora.sent).toHaveLength(1);
    expect(fora.told[0]!.text).toContain('já não está em Revisão (está em doing)');
    expect(fora.told[0]!.text).not.toContain('fica em Revisão');
  });

  it('"SEM ENTREGA DE TESTES" na primeira linha não é o sinal: a revisão segue sem veredito, como sempre (e não vira falha do Club)', async () => {
    const b = await board(`texto-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const { id, wt } = await b.delivered('Filtro de datas', KINDS[0]!, ['a.ts']);
    await write(wt.path, 'a.ts', 'export const a = 2;\n');
    await b.svc.requestReview('p', id, 'rev-1', false, { delivery: { at: '2026-01-01T00:00:00.000Z' } });
    b.texts.set('s-1', 'SEM ENTREGA DE TESTES: o card não traz testes');
    await b.svc.onTurnDone('s-1');
    const after = await b.card(id);
    expect(after.reviewMiss).toBeUndefined();
    expect(b.told).toEqual([]);
    expect(b.sent).toHaveLength(1);
  });
});

describe('varredura dos snapshots', () => {
  it('quem fecha (pronta, cancelada) ou sai do quadro perde o ref NA GRAVAÇÃO, sem esperar o tick', async () => {
    const b = await board(`grava-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const a = await b.delivered('Vai ficar pronta', KINDS[0]!, ['a.ts']);
    const c = await b.delivered('Vai ser cancelada', KINDS[0]!, ['b.ts']);
    const d = await b.delivered('Continua aberta', KINDS[0]!, ['c.ts']);
    await write(a.wt.path, 'a.ts', 'export const a = 2;\n');
    await write(a.wt.path, 'b.ts', 'export const b = 2;\n');
    await write(a.wt.path, 'c.ts', 'export const c = 2;\n');
    for (const t of [a, c, d]) await b.svc.requestReview('p', t.id, 'rev-1');
    expect((await listReviewRefs(b.dir)).sort()).toEqual([a.id, c.id, d.id].sort());

    const change = (id: string, status: string) => (b.svc as unknown as { change: (p: string, id: string, fn: (t: Task) => Task) => Promise<unknown> }).change('p', id, (t) => ({ ...t, status: status as Task['status'] }));
    await change(a.id, 'done');
    await change(c.id, 'cancelled');
    await vi.waitFor(async () => expect(await listReviewRefs(b.dir)).toEqual([d.id]), { timeout: 15_000 });
  });

  it('o tick apaga o ref de tarefa pronta, cancelada ou que saiu do quadro (arquivada) e mantém o da aberta', async () => {
    const b = await board(`varre-${Math.random().toString(36).slice(2, 8)}`, { worktree: true });
    const aberta = await b.delivered('Aberta', KINDS[0]!, ['a.ts']);
    const pronta = await b.delivered('Pronta', KINDS[0]!, ['b.ts']);
    const cancelada = await b.delivered('Cancelada', KINDS[0]!, ['c.ts']);
    await write(aberta.wt.path, 'a.ts', 'export const a = 2;\n');
    await write(aberta.wt.path, 'b.ts', 'export const b = 2;\n');
    await write(aberta.wt.path, 'c.ts', 'export const c = 2;\n');
    for (const t of [aberta, pronta, cancelada]) await b.svc.requestReview('p', t.id, 'rev-1');
    // Um ref de tarefa que já nem está no quadro (arquivada).
    git(b.dir, 'update-ref', reviewRefOf('t-arquivada'), git(b.dir, 'rev-parse', 'HEAD'));
    expect((await listReviewRefs(b.dir)).sort()).toEqual([aberta.id, pronta.id, cancelada.id, 't-arquivada'].sort());

    await b.patch(pronta.id, { status: 'done' });
    await b.patch(cancelada.id, { status: 'cancelled' });
    await b.svc.tick(new Date('2026-01-02T00:00:00.000Z'));
    expect(await listReviewRefs(b.dir)).toEqual([aberta.id]);
  });
});
