import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { allExternal, classifyExternal, deliveryPrUrl, hasOwnCode, nestedRoots, noMergeReason, prUrlsIn, resetExternalCache } from '../server/externalCode';
import { FlowPolicies } from '../server/flowPolicy';
import { checkpoint, syncedTip, type CodePlace } from '../server/taskCode';
import { TaskConflictError, TaskService, readTasks } from '../server/tasks';
import type { StaffProfile, Task, TaskCode } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-a7822f: o código do card vive em OUTRO repositório (repo git aninhado, ou pasta que o .gitignore do projeto ignora) e a entrega real é a PR de lá. O Club não grava checkpoint de código que
// não é deste repo, não oferece nem tenta a mescla, avisa no card e guarda o link da PR. Git de verdade; só as conversas são falsas.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: card em worktree própria

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-external-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const until = async (fn: () => Promise<unknown>, ms = 240_000) => {
  for (let i = 0; i * 50 < ms; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('a condição não chegou a tempo');
};
const initRepo = (dir: string) => {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
};
const write = async (file: string, text = 'x\n') => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};

describe('repo aninhado (só stat, cache por diretório)', () => {
  it('acha a raiz do repo aninhado (pasta .git ou arquivo .git) e nunca conta a raiz do próprio projeto', async () => {
    const dir = path.join(root, 'nested');
    await write(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n'); // o .git do próprio projeto
    await write(path.join(dir, 'a', '.git', 'HEAD'), 'x');
    await write(path.join(dir, 'a', 'src', 'deep', 'f.ts'));
    await write(path.join(dir, 'b', '.git'), 'gitdir: ../elsewhere\n'); // submódulo ou worktree: o .git é um arquivo
    await write(path.join(dir, 'b', 'g.ts'));
    await write(path.join(dir, 'c', 'h.ts'));
    await write(path.join(dir, 'raiz.ts'));
    expect(await nestedRoots(dir, ['a/src/deep/f.ts', 'b/g.ts', 'c/h.ts', 'raiz.ts'])).toEqual(['a', 'b']);
    expect(await nestedRoots(dir, ['c/h.ts', 'raiz.ts'])).toEqual([]);
  });

  it('o repo aninhado mais externo vale, e a resposta fica guardada por diretório até o prazo', async () => {
    resetExternalCache();
    const dir = path.join(root, 'nested-cache');
    await write(path.join(dir, 'x', '.git', 'HEAD'), 'x');
    await write(path.join(dir, 'x', 'y', '.git', 'HEAD'), 'x');
    await write(path.join(dir, 'x', 'y', 'f.ts'));
    const t0 = Date.now();
    expect(await nestedRoots(dir, ['x/y/f.ts'], t0)).toEqual(['x']);
    await fs.rm(path.join(dir, 'x', '.git'), { recursive: true });
    expect(await nestedRoots(dir, ['x/y/f.ts'], t0 + 1000)).toEqual(['x']); // do guardado: nenhum stat de novo
    expect(await nestedRoots(dir, ['x/y/f.ts'], t0 + 6 * 60_000)).toEqual(['x/y']); // passado o prazo, confere de novo
  });
});

describe('caminho ignorado pelo git do projeto', () => {
  it('o ignorado é externo; o rastreado que casa com o ignore, o novo fora dele e o que está fora de repo não são', async () => {
    resetExternalCache();
    const dir = path.join(root, 'ignored');
    await fs.mkdir(dir, { recursive: true });
    initRepo(dir);
    await write(path.join(dir, '.gitignore'), '_ext/\n*.log\n');
    await write(path.join(dir, '_ext', 'tracked.ts'));
    await write(path.join(dir, 'src', 'app.ts'));
    git(dir, 'add', '-f', '.gitignore', '_ext/tracked.ts', 'src/app.ts');
    git(dir, 'commit', '-qm', 'início');
    await write(path.join(dir, '_ext', 'novo.ts'));
    await write(path.join(dir, 'debug.log'));
    const placed = ['_ext/novo.ts', '_ext/tracked.ts', 'src/app.ts', 'src/novo.ts', 'debug.log'].map((rel) => ({ root: dir, rel }));
    expect(await classifyExternal(placed)).toEqual(['_ext/novo.ts', 'debug.log']);
    // Fora de um repositório o git não responde: nada vira externo (o arquivo segue como do projeto).
    const loose = path.join(root, 'loose');
    await write(path.join(loose, 'a.ts'));
    expect(await classifyExternal([{ root: loose, rel: 'a.ts' }])).toEqual([]);
  });

  it('um git por raiz para o que ainda não se conhece; a edição repetida do mesmo arquivo não chama o git', async () => {
    resetExternalCache();
    const dir = path.join(root, 'ignored-count');
    await fs.mkdir(dir, { recursive: true });
    const calls: string[][] = [];
    const run = async (_cwd: string, paths: string[]) => {
      calls.push(paths);
      return paths.filter((p) => p.startsWith('_ext/'));
    };
    const files = ['_ext/a.ts', '_ext/b.ts', 'src/c.ts'].map((rel) => ({ root: dir, rel }));
    expect(await classifyExternal(files, run)).toEqual(['_ext/a.ts', '_ext/b.ts']);
    expect(calls).toEqual([['_ext/a.ts', '_ext/b.ts', 'src/c.ts']]);
    expect(await classifyExternal(files, run)).toEqual(['_ext/a.ts', '_ext/b.ts']);
    expect(calls).toHaveLength(1); // tudo do guardado
    await classifyExternal([...files, { root: dir, rel: '_ext/d.ts' }], run);
    expect(calls).toEqual([['_ext/a.ts', '_ext/b.ts', 'src/c.ts'], ['_ext/d.ts']]); // só o novo
  });
});

describe('o que conta como código do próprio repo, e o resto das regras puras', () => {
  const code = (files: Array<[string, string]>, commits = 0): Pick<TaskCode, 'files' | 'commits'> => ({
    files: files.map(([p, status]) => ({ path: p, status, add: 0, del: 0 })),
    commits: Array.from({ length: commits }, (_, i) => ({ sha: `c${i}`, subject: 's' })),
  });
  it('imagem solta sem rastreio e arquivo em repo aninhado não contam; commit e arquivo mudado contam', () => {
    expect(hasOwnCode(code([['shot1.png', '?'], ['SHOT2.JPG', '?']]), [])).toBe(false);
    expect(hasOwnCode(code([['ext/', '?'], ['ext/a.ts', '?']]), ['ext'])).toBe(false);
    expect(hasOwnCode(code([['shot.png', 'M']]), [])).toBe(true); // imagem já rastreada que mudou é do repo
    expect(hasOwnCode(code([['src/a.ts', '?']]), [])).toBe(true);
    expect(hasOwnCode(code([], 1), [])).toBe(true);
  });

  it('allExternal só vale com lista e todos externos; noMergeReason só diz "externa" quando é só externo', () => {
    expect(allExternal({ changedFiles: ['a', 'b'], externalFiles: ['a', 'b'] })).toBe(true);
    expect(allExternal({ changedFiles: ['a', 'b'], externalFiles: ['a'] })).toBe(false);
    expect(allExternal({ changedFiles: [], externalFiles: [] })).toBe(false);
    expect(allExternal({})).toBe(false);
    expect(noMergeReason({ external: { only: true, at: 'x' } })).toMatch(/entrega externa/);
    expect(noMergeReason({ external: { only: false, at: 'x' } })).toBeNull();
    expect(noMergeReason({})).toBeNull();
  });

  it('o link da PR: só GitHub, só um (dois diferentes não dizem qual é a da entrega), repetido conta uma vez', () => {
    const a = 'https://github.com/systemsolutionsbr/ai-webapp/pull/261';
    expect(deliveryPrUrl(`PR aberta (merge só pelo dono): ${a}`)).toBe(a);
    expect(deliveryPrUrl(`veja ${a} e de novo ${a}.`)).toBe(a);
    expect(deliveryPrUrl(`${a} e https://github.com/acme/outro/pull/9`)).toBeNull();
    expect(deliveryPrUrl('https://example.com/acme/x/pull/3')).toBeNull();
    expect(deliveryPrUrl('https://github.com/acme/x/issues/3')).toBeNull();
    expect(deliveryPrUrl('sem link')).toBeNull();
    expect(prUrlsIn(`(${a})`)).toEqual([a]);
  });
});

describe('checkpoint com `exclude` (repo aninhado fora do commit)', () => {
  const place = (dir: string): CodePlace => ({ where: 'worktree', path: dir, branch: 'main' });
  async function repo(name: string) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    initRepo(dir);
    await write(path.join(dir, 'base.txt'));
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'início');
    await write(path.join(dir, 'own.txt'), 'do repo\n');
    await fs.mkdir(path.join(dir, 'ext-repo'), { recursive: true });
    initRepo(path.join(dir, 'ext-repo'));
    await write(path.join(dir, 'ext-repo', 'x.ts'));
    git(path.join(dir, 'ext-repo'), 'add', '.');
    git(path.join(dir, 'ext-repo'), 'commit', '-qm', 'outro repo');
    return dir;
  }

  it('com a raiz excluída o commit leva só o arquivo do repo; sem `exclude` o git grava o repo aninhado como gitlink (o de antes)', async () => {
    const dir = await repo('cp-exclude');
    const sha = await checkpoint(place(dir), 'Entrega', { exclude: ['ext-repo'] });
    expect(sha).toBeTruthy();
    expect(git(dir, 'ls-tree', '-r', 'HEAD', '--name-only').split('\n').sort()).toEqual(['base.txt', 'own.txt']);
    expect(git(dir, 'ls-tree', 'HEAD')).not.toMatch(/160000/);
    // A mutação: sem a exclusão, o mesmo cenário commita o gitlink.
    const other = await repo('cp-sem-exclude');
    await checkpoint(place(other), 'Entrega');
    expect(git(other, 'ls-tree', 'HEAD')).toMatch(/160000 commit \w+\s+ext-repo/);
  });

  it('sem nada além do repo aninhado, o checkpoint não cria commit', async () => {
    const dir = await repo('cp-so-externo');
    await fs.rm(path.join(dir, 'own.txt'));
    const head = git(dir, 'rev-parse', 'HEAD');
    expect(await checkpoint(place(dir), 'Entrega', { exclude: ['ext-repo'] })).toBe(head);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// O ciclo do card: edição, entrega, aprovação e mescla (TaskService de verdade, worktree de card de verdade).
// ---------------------------------------------------------------------------------------------------------------------------------

const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [] }) as unknown as StaffProfile;
const PR = 'https://github.com/systemsolutionsbr/ai-webapp/pull/261';

async function proj(name: string, opts: { policy?: 'auto' } = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const test = "node -e \"process.exit(0)\"";
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test } }));
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n_ext/\n');
  initRepo(dir);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui') };
  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  const texts = new Map<string, string>();
  const sent: Array<{ staffId: string; text: string }> = [];
  let n = 0;
  const mk = () =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text) => {
        sent.push({ staffId, text });
        return `s-${++n}`;
      },
      sendTo: async (_p, session) => session,
      branchFor: async (_d, p) => `myco/${p.id}`,
      lastText: (session) => texts.get(session) ?? null,
      notify: async () => {},
      flow: policies,
    });
  const svc = mk();
  if (opts.policy === 'auto') await svc.setFlowPolicy('p', { mode: 'auto' }, true);
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const start = async (title: string) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title, staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    return get(t.id);
  };
  const edit = (card: Task, files: string[], engine: 'claude' | 'codex' = 'claude') =>
    svc.onCodeEdit({ sessionId: card.sessionId!, projectId: 'p', staffId: 'ana-1', engine, cwd: card.codeAt!.path!, files: files.map((f) => path.join(card.codeAt!.path!, f)), request: 'Ajuste' });
  /** O funcionário escreve `files` na worktree, o hook de edição os registra (`edited`) e ele entrega: espera o card ir a Revisão com a entrega gravada. */
  const deliver = async (card: Task, files: Record<string, string>, edited: string[], text?: string) => {
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    for (const [f, body] of Object.entries(files)) await write(path.join(card.codeAt!.path!, f), body);
    await edit(card, edited);
    if (text) texts.set(card.sessionId!, text);
    await svc.onTurnDone(card.sessionId!);
    await until(async () => {
      const c = await get(card.id);
      return c.status === 'review' && c.delivery && (c.external || c.checkpoint);
    });
    return get(card.id);
  };
  const notes = (t: Task) => t.history.map((h) => h.note ?? '');
  return { dir, svc, get, start, edit, deliver, texts, notes, sent };
}
const main = (dir: string) => git(dir, 'rev-parse', 'HEAD');

describe('card só com arquivo em pasta ignorada (o caso do painel.bigton)', () => {
  it('a entrega não grava checkpoint nem commit, os prints soltos ficam fora do branch, o card diz "entrega externa" e guarda a PR', async () => {
    const p = await proj('so-ignorado');
    const card = await p.start('Código em outro repo');
    const wt = card.codeAt!.path!;
    const base = git(wt, 'rev-parse', 'HEAD');
    const out = await p.deliver(card, { '_ext/app/x.ts': 'export {};\n', 'print1.png': 'png', 'print2.png': 'png' }, ['_ext/app/x.ts'], `Entregue. PR aberta (merge só pelo dono): ${PR}`);
    expect(out.changedFiles).toEqual(['_ext/app/x.ts']); // continua na lista: os guardas de "sem edição" dependem dela
    expect(out.externalFiles).toEqual(['_ext/app/x.ts']);
    expect(out.external).toMatchObject({ only: true });
    expect(out.checkpoint).toBeUndefined();
    expect(out.checkpoints).toBeUndefined();
    expect(out.pr).toBe(PR);
    expect(p.notes(out).some((x) => x.startsWith('entrega externa'))).toBe(true);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(base); // nenhum commit no branch do card
    expect(git(wt, 'status', '--porcelain')).toContain('print1.png'); // e os prints seguem soltos, não commitados
  });

  it('a revisão segue com a prova "indisponível" estrutural: nada segura a aprovação (sem proofWait)', async () => {
    const p = await proj('so-ignorado-provas');
    const card = await p.start('Provas');
    await p.deliver(card, { '_ext/x.ts': 'x\n' }, ['_ext/x.ts']);
    await until(async () => (await p.get(card.id)).review?.sessionId);
    const out = await p.get(card.id);
    expect(out.status).toBe('review');
    expect(out.proofWait).toBeUndefined();
    expect(out.proofs?.typecheck).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('entrega externa') });
    expect(out.proofs?.typecheck.transient).toBeUndefined();
    expect(out.proofs?.tests.transient).toBeUndefined();
    expect(out.review?.sessionId).toBeTruthy(); // a revisão foi pedida
    const ask = p.sent.find((s) => s.staffId === 'rev-1' && s.text.includes('[Revisão da tarefa'));
    expect(ask?.text).toContain('ENTREGA EXTERNA');
    expect(ask?.text).toContain('_ext/x.ts');
  });

  it('o dono conclui: vai a pronto sem mesclar nada (o principal não anda), o botão de mesclar recusa com o motivo e o código diz que não dá', async () => {
    const p = await proj('so-ignorado-pronto');
    const card = await p.start('Concluir');
    const head = main(p.dir);
    const out = await p.deliver(card, { '_ext/x.ts': 'x\n', 'print.png': 'png' }, ['_ext/x.ts']);
    await expect(p.svc.merge('p', card.id, false, true)).rejects.toBeInstanceOf(TaskConflictError);
    await expect(p.svc.merge('p', card.id, false, true)).rejects.toThrow(/entrega externa/);
    expect(await p.svc.code('p', card.id)).toMatchObject({ canMerge: false, whyNot: expect.stringContaining('entrega externa') });
    const done = await p.svc.update('p', card.id, { status: 'done' }, true);
    expect(done?.status).toBe('done');
    expect(done?.merged).toBeFalsy();
    expect(main(p.dir)).toBe(head);
    expect(out.autoMerge).toBeUndefined();
    await until(async () => !existsSync(card.codeAt!.path!));
  });

  it('a mescla automática não é oferecida: o revisor aprova e o card vai a pronto sem `autoMerge`, sem tocar o principal', async () => {
    const p = await proj('so-ignorado-auto', { policy: 'auto' });
    const card = await p.start('Auto');
    const head = main(p.dir);
    await p.deliver(card, { '_ext/x.ts': 'x\n', 'print.png': 'png' }, ['_ext/x.ts']);
    await until(async () => (await p.get(card.id)).review?.sessionId);
    const review = (await p.get(card.id)).review!.sessionId;
    p.texts.set(review, 'APROVADO\n\nConferido pela PR.');
    await p.svc.onTurnDone(review);
    await p.svc.mergesSettled();
    const out = await p.get(card.id);
    expect(out.autoMerge).toBeUndefined();
    expect(out.status).toBe('done');
    expect(out.merged).toBeFalsy();
    expect(main(p.dir)).toBe(head);
  });

  it('marca de mescla automática que sobrou num card externo é descartada na varredura, sem mesclar', async () => {
    const p = await proj('so-ignorado-marca');
    const card = await p.start('Marca');
    const head = main(p.dir);
    const out = await p.deliver(card, { '_ext/x.ts': 'x\n' }, ['_ext/x.ts']);
    const file = path.join(p.dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Task[];
    Object.assign(all.find((t) => t.id === card.id)!, { autoMerge: { verdict: { sessionId: 'r', deliveryAt: out.delivery!.at }, sha: head, by: 'rev-1', since: new Date().toISOString() } });
    await fs.writeFile(file, JSON.stringify(all));
    (p.svc as unknown as { mergeSoon(id: string, now: Date): void }).mergeSoon('p', new Date(Date.now() + 60_000));
    await p.svc.mergesSettled();
    const after = await p.get(card.id);
    expect(after.autoMerge).toBeUndefined();
    expect(p.notes(after).some((x) => x.startsWith('mescla automática descartada: entrega externa'))).toBe(true);
    expect(after.status).toBe('review');
    expect(main(p.dir)).toBe(head);
  });
});

describe('card só com repo git aninhado (não ignorado)', () => {
  it('sem commit e sem gitlink no branch do card; a worktree segue "suja" só do repo de fora', async () => {
    const p = await proj('so-aninhado');
    const card = await p.start('Repo de fora');
    const wt = card.codeAt!.path!;
    const base = git(wt, 'rev-parse', 'HEAD');
    await fs.mkdir(path.join(wt, 'ai-webapp'), { recursive: true });
    initRepo(path.join(wt, 'ai-webapp'));
    const out = await p.deliver(card, { 'ai-webapp/src/x.ts': 'x\n', 'print.png': 'png' }, ['ai-webapp/src/x.ts']);
    expect(out.externalFiles).toEqual(['ai-webapp/src/x.ts']);
    expect(out.external).toMatchObject({ only: true });
    expect(out.checkpoint).toBeUndefined();
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(wt, 'ls-tree', 'HEAD')).not.toMatch(/ai-webapp/);
  });
});

describe('card misto', () => {
  it('a parte do repo é commitada e mesclada; a externa (pasta ignorada e repo aninhado) fica fora do commit e da mescla, e o card avisa', async () => {
    const p = await proj('misto');
    const card = await p.start('Misto');
    const wt = card.codeAt!.path!;
    await fs.mkdir(path.join(wt, 'ai-webapp'), { recursive: true });
    initRepo(path.join(wt, 'ai-webapp'));
    const out = await p.deliver(card, { 'own.txt': 'do repo\n', '_ext/x.ts': 'x\n', 'ai-webapp/y.ts': 'y\n' }, ['own.txt', '_ext/x.ts', 'ai-webapp/y.ts'], `PR: ${PR}`);
    expect(out.changedFiles).toEqual(['own.txt', '_ext/x.ts', 'ai-webapp/y.ts']);
    expect(out.externalFiles).toEqual(['_ext/x.ts', 'ai-webapp/y.ts']);
    expect(out.external).toMatchObject({ only: false });
    expect(out.checkpoint?.sha).toBeTruthy();
    expect(out.pr).toBe(PR);
    expect(p.notes(out).some((x) => x.startsWith('entrega com parte externa'))).toBe(true);
    expect(git(wt, 'ls-tree', '-r', 'HEAD', '--name-only').split('\n')).toContain('own.txt');
    expect(git(wt, 'ls-tree', 'HEAD')).not.toMatch(/160000|ai-webapp|_ext/);
    expect(noMergeReason(out)).toBeNull(); // só o card inteiro externo fica sem mescla
    // A conferência da retomada da mescla automática (`syncedTip`) e a da junção (`mergeCard`) passam por `syncedSince`: o repo aninhado sem rastreio não conta como "worktree mudou".
    const place: CodePlace = { where: 'worktree', path: wt, branch: card.codeAt!.branch, card: true };
    expect(await syncedTip(p.dir, place, out.checkpoint!.sha)).toBe(git(wt, 'rev-parse', 'HEAD'));
    expect(git(wt, 'status', '--porcelain')).toContain('ai-webapp/'); // e ele segue lá, sujo, como de fora
    await until(async () => (await p.get(card.id)).review?.sessionId);
    expect(p.sent.find((s) => s.staffId === 'rev-1' && s.text.includes('[Revisão da tarefa'))?.text).toContain('ENTREGA COM PARTE EXTERNA');

    await p.svc.update('p', card.id, { status: 'done' }, true);
    await p.svc.mergesSettled();
    const merged = await p.get(card.id);
    expect(merged.status).toBe('done');
    expect(merged.merged).toBeTruthy();
    expect(await fs.readFile(path.join(p.dir, 'own.txt'), 'utf8')).toBe('do repo\n');
    expect(existsSync(path.join(p.dir, 'ai-webapp'))).toBe(false);
    expect(existsSync(path.join(p.dir, '_ext'))).toBe(false);
    expect(git(p.dir, 'status', '--porcelain', '--', '.', ':(exclude).myco')).toBe('');
  });
});

describe('card normal (sem arquivo externo): o de sempre', () => {
  it('o checkpoint commita tudo o que está sujo (prints inclusive), o card não ganha campo novo e a mescla segue o fluxo', async () => {
    const p = await proj('normal');
    const card = await p.start('Normal');
    const wt = card.codeAt!.path!;
    const out = await p.deliver(card, { 'own.txt': 'do repo\n', 'print.png': 'png' }, ['own.txt']);
    expect(out.externalFiles).toBeUndefined();
    expect(out.external).toBeUndefined();
    expect(out.checkpoint?.sha).toBeTruthy();
    expect(git(wt, 'ls-tree', '-r', 'HEAD', '--name-only').split('\n').sort()).toEqual(['.gitignore', 'app.txt', 'own.txt', 'package.json', 'print.png']);
    expect(await p.svc.code('p', card.id)).toMatchObject({ canMerge: true });
    await p.svc.update('p', card.id, { status: 'done' }, true);
    await p.svc.mergesSettled();
    const merged = await p.get(card.id);
    expect(merged).toMatchObject({ status: 'done' });
    expect(merged.merged).toBeTruthy();
    expect(await fs.readFile(path.join(p.dir, 'own.txt'), 'utf8')).toBe('do repo\n');
    expect(merged.pr ?? null).toBeNull(); // sem link na entrega, nada preenchido
  });

  it('a PR citada na entrega de um card normal não vira o link do card (pode ser de outro trabalho)', async () => {
    const p = await proj('pr-card-normal');
    const card = await p.start('Cita PR alheia');
    const out = await p.deliver(card, { 'own.txt': 'x\n' }, ['own.txt'], `Isto repete o que a ${PR} fez.`);
    expect(out.pr ?? null).toBeNull();
  });

  it('a PR já escrita no card não é trocada pela citada na entrega', async () => {
    const p = await proj('pr-existente');
    const card = await p.start('Com PR');
    await p.svc.update('p', card.id, { pr: 'https://github.com/dono/repo/pull/7' }, true);
    const out = await p.deliver(card, { 'own.txt': 'x\n' }, ['own.txt'], `PR: ${PR}`);
    expect(out.pr).toBe('https://github.com/dono/repo/pull/7');
  });
});

describe.each(['claude', 'codex'] as const)('paridade de motor: %s', (engine) => {
  it('a edição do hook do motor marca o arquivo externo no card (mesmo caminho do `onCodeEdit`)', async () => {
    const p = await proj(`paridade-${engine}`);
    const card = await p.start('Paridade');
    await write(path.join(card.codeAt!.path!, '_ext', 'a.ts'));
    await write(path.join(card.codeAt!.path!, 'src', 'b.ts'));
    await p.edit(card, ['_ext/a.ts', 'src/b.ts'], engine);
    const out = await p.get(card.id);
    expect(out.changedFiles).toEqual(['_ext/a.ts', 'src/b.ts']);
    expect(out.externalFiles).toEqual(['_ext/a.ts']);
  });
});
