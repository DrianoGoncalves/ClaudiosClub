import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUpdate, classifyMergeTree, MAX_CONFLICT_FILES, previewMerge, readUpdateStatus, SelfUpdater } from '../server/selfUpdate';
import { removeTempSync } from './support/tmp';

// Espião do execFile: deixa o git de verdade rodar e guarda os comandos, para ver se a simulação (merge-tree) rodou ou não.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, execFile: vi.fn(real.execFile) };
});
const gitRuns = () => vi.mocked(execFile).mock.calls.map((c) => (c[1] as unknown[]).join(' '));

// Um "GitHub" de mentira (repositório bare), o clone em que o Claudio’s Club roda e outro clone que publica
// as versões (tags).

// Dezenas de chamadas ao git por teste (e o beforeEach clona dois repositórios): sob carga passam dos 5 s padrão, e um teste que estoura o prazo
// segue rodando depois do afterEach e recria a pasta já apagada (sobravam árvores inteiras no TEMP).
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string;
let app: string;
let dev: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString().trim();

function commit(cwd: string, file: string, text: string, msg: string) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
}

const noInstall = async () => ({ ok: true, out: '', err: '' });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-'));
  const remote = path.join(dir, 'remote.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  dev = path.join(dir, 'dev');
  git(dir, 'clone', '-q', remote, dev);
  git(dev, 'checkout', '-q', '-b', 'main');
  commit(dev, 'README.md', 'v1\n', 'primeira');
  git(dev, 'push', '-q', '-u', 'origin', 'main');
  app = path.join(dir, 'app');
  git(dir, 'clone', '-q', remote, app);
});

afterEach(() => removeTempSync(dir));

/** Publica uma versão: tag anotada com as notas, enviada ao remoto. */
function release(tag: string, notes = `versão ${tag}`) {
  git(dev, 'tag', '-a', tag, '-m', notes);
  git(dev, 'push', '-q', 'origin', tag);
}

// Em 03/12/2026 o aviso mandou rodar `git merge v1.6.3` numa branch com 176 commits próprios: conflito em 29 arquivos, e o Club não subia. Agora o
// servidor simula a mescla antes (git merge-tree --write-tree --name-only --no-messages -z) e o aviso diz o que vai acontecer.
describe('a mescla simulada (classifyMergeTree)', () => {
  const oid = 'a1'.repeat(20);

  it('código 0: limpa', () => {
    expect(classifyMergeTree(0, `${oid}\0`)).toEqual({ conflicts: 0, files: [] });
    expect(classifyMergeTree(0, oid)).toEqual({ conflicts: 0, files: [] });
  });

  it('código 1: conflito, com os arquivos (sem repetir, com espaço no nome)', () => {
    expect(classifyMergeTree(1, `${oid}\0server/index.ts\0scripts/start.html\0a b.md\0server/index.ts\0`)).toEqual({
      conflicts: 3,
      files: ['server/index.ts', 'scripts/start.html', 'a b.md'],
    });
  });

  it(`muitos arquivos: o total inteiro, e só os ${MAX_CONFLICT_FILES} primeiros pelo nome`, () => {
    const files = Array.from({ length: 45 }, (_, i) => `f${i}.ts`);
    const r = classifyMergeTree(1, [oid, ...files, ''].join('\0'));
    expect(r?.conflicts).toBe(45);
    expect(r?.files).toEqual(files.slice(0, MAX_CONFLICT_FILES));
  });

  it('repositório em SHA-256 (OID de 64)', () => {
    expect(classifyMergeTree(1, `${'b'.repeat(64)}\0x.ts\0`)).toEqual({ conflicts: 1, files: ['x.ts'] });
  });

  it('git antigo (antes do 2.38 não conhece --write-tree: uso, código 129), prazo estourado ou saída estranha: não deu para simular', () => {
    expect(classifyMergeTree(129, '')).toBeNull();
    expect(classifyMergeTree(null, '')).toBeNull();
    expect(classifyMergeTree(1, 'usage: git merge-tree [--write-tree] [<options>] <branch1> <branch2>')).toBeNull();
    expect(classifyMergeTree(128, `${oid}\0`)).toBeNull();
    // Conflito sem nenhum arquivo listado não é algo que dê para explicar: fica o aviso de sempre.
    expect(classifyMergeTree(1, `${oid}\0`)).toBeNull();
  });
});

describe('atualizar o Claudio’s Club pela versão publicada no GitHub', () => {
  it('sem versão publicada, não há o que atualizar', async () => {
    commit(dev, 'a.txt', 'a\n', 'no main, sem versão');
    git(dev, 'push', '-q');
    const s = await readUpdateStatus(app);
    expect(s).toMatchObject({ supported: true, latest: null, behind: 0, diverged: false, dirty: false, error: null });
    await expect(applyUpdate(app, noInstall)).rejects.toThrow(/mais nova/);
  });

  it('o que foi mesclado no main não chega antes da versão', async () => {
    release('v0.1.0');
    git(app, 'fetch', '-q', '--tags');
    git(app, 'merge', '-q', '--ff-only', 'v0.1.0');
    commit(dev, 'a.txt', 'a\n', 'só no main');
    git(dev, 'push', '-q');
    expect(await readUpdateStatus(app)).toMatchObject({ current: 'v0.1.0', latest: 'v0.1.0', behind: 0 });
  });

  it('avança até a versão mais nova, com as notas, e para nela', async () => {
    release('v0.1.0');
    commit(dev, 'a.txt', 'a\n', 'novidade um');
    commit(dev, 'b.txt', 'b\n', 'novidade dois');
    git(dev, 'push', '-q');
    release('v0.2.0', 'Versão 0.2\n\nDuas novidades.');
    commit(dev, 'c.txt', 'c\n', 'depois da versão');
    git(dev, 'push', '-q');

    const s = await readUpdateStatus(app);
    expect(s.latest).toBe('v0.2.0');
    expect(s.behind).toBe(2);
    expect(s.notes).toBe('Versão 0.2\n\nDuas novidades.');
    expect(s.commits.map((c) => c.subject)).toEqual(['novidade dois', 'novidade um']);

    const r = await applyUpdate(app, noInstall);
    expect(r).toMatchObject({ to: 'v0.2.0', installed: false });
    expect(fs.existsSync(path.join(app, 'b.txt'))).toBe(true);
    expect(fs.existsSync(path.join(app, 'c.txt'))).toBe(false);
    expect(await readUpdateStatus(app, { fetch: false })).toMatchObject({ current: 'v0.2.0', behind: 0 });
  });

  it('o avanço usa refs/tags/: um branch local com o nome da tag não o desvia', async () => {
    release('v0.1.0');
    commit(dev, 'a.txt', 'a\n', 'novidade');
    git(dev, 'push', '-q');
    release('v0.2.0');
    git(app, 'fetch', '-q', '--tags');
    git(app, 'branch', 'v0.2.0', 'HEAD'); // o nome fica ambíguo: tag e branch
    vi.mocked(execFile).mockClear();
    const r = await applyUpdate(app, noInstall);
    expect(r.to).toBe('v0.2.0');
    expect(git(app, 'rev-parse', 'HEAD')).toBe(git(app, 'rev-parse', 'refs/tags/v0.2.0^{commit}'));
    expect(gitRuns().some((c) => c.includes('merge --ff-only --quiet refs/tags/v0.2.0'))).toBe(true);
  });

  it('a versão mais nova é pela ordem das versões, não pela data', async () => {
    release('v0.9.0');
    commit(dev, 'a.txt', 'a\n', 'nova');
    git(dev, 'push', '-q');
    release('v0.10.0');
    expect((await readUpdateStatus(app)).latest).toBe('v0.10.0');
  });

  it('tag v* fora do branch padrão do remoto é ignorada, mesmo sendo a mais nova', async () => {
    release('v0.1.0');
    // Uma tag criada fora da main (um workflow, um branch qualquer): mais nova pela ordem das versões, mas o commit dela não está na main.
    git(dev, 'checkout', '-q', '-b', 'forjado');
    commit(dev, 'evil.txt', 'x\n', 'fora da main');
    release('v9.9.9');
    git(dev, 'push', '-q', 'origin', 'forjado');
    const s = await readUpdateStatus(app);
    expect(git(app, 'tag', '--list', 'v9.9.9')).toBe('v9.9.9'); // o controle: ela chegou ao clone
    expect(s.latest).toBe('v0.1.0');
    expect(s.error).toBeNull();
    await expect(applyUpdate(app, noInstall)).rejects.toThrow(/mais nova/);
    expect(fs.existsSync(path.join(app, 'evil.txt'))).toBe(false);
  });

  it('só há tag fora do branch padrão: nenhuma versão é oferecida', async () => {
    git(dev, 'checkout', '-q', '-b', 'forjado');
    commit(dev, 'evil.txt', 'x\n', 'fora da main');
    release('v9.9.9');
    expect(await readUpdateStatus(app)).toMatchObject({ latest: null, behind: 0, error: null });
  });

  it('sem saber o branch padrão do remoto, nada é oferecido e o erro diz por quê', async () => {
    release('v0.1.0');
    git(app, 'config', 'remote.origin.followRemoteHEAD', 'never'); // o git 2.48+ recria o origin/HEAD no fetch
    git(app, 'remote', 'set-head', 'origin', '--delete');
    const s = await readUpdateStatus(app);
    expect(s.latest).toBeNull();
    expect(s.error).toMatch(/branch padrão/);
  });

  it('roda o npm install quando o package-lock muda', async () => {
    commit(dev, 'package-lock.json', '{}\n', 'dependências');
    git(dev, 'push', '-q');
    release('v0.2.0');
    let ran = false;
    const r = await applyUpdate(app, async () => ((ran = true), { ok: true, out: '', err: '' }));
    expect(r.installed).toBe(true);
    expect(ran).toBe(true);
  });

  it('não atualiza com arquivo mudado à mão nem com commit local', async () => {
    commit(dev, 'a.txt', 'a\n', 'novidade');
    git(dev, 'push', '-q');
    release('v0.2.0');

    fs.writeFileSync(path.join(app, 'README.md'), 'mexido\n');
    await expect(applyUpdate(app, noInstall)).rejects.toThrow(/mudados à mão/);
    git(app, 'checkout', '-q', '--', 'README.md');

    commit(app, 'meu.txt', 'meu\n', 'meu commit');
    expect((await readUpdateStatus(app)).diverged).toBe(true);
    await expect(applyUpdate(app, noInstall)).rejects.toThrow(/commits que a v0.2.0 não tem/);
  });

  it('commit local que não esbarra na versão: a mescla simulada é limpa, a pasta fica como estava, e a atualização segue recusada como antes', async () => {
    commit(dev, 'a.txt', 'a\n', 'novidade');
    git(dev, 'push', '-q');
    release('v0.2.0');
    commit(app, 'meu.txt', 'meu\n', 'meu commit');
    const s = await readUpdateStatus(app);
    expect(s).toMatchObject({ diverged: true, merge: { conflicts: 0, files: [] } });
    expect(git(app, 'status', '--porcelain')).toBe('');
    expect(fs.existsSync(path.join(app, '.git', 'MERGE_HEAD'))).toBe(false);
    await expect(applyUpdate(app, noInstall)).rejects.toThrow(/commits que a v0.2.0 não tem: atualize pelo terminal/);
  });

  it('commit local que mexe no mesmo trecho que a versão: a simulação conta os arquivos com conflito, sem começar mescla nenhuma', async () => {
    commit(dev, 'README.md', 'da versão\n', 'muda o README');
    commit(dev, 'b.txt', 'b da versão\n', 'b');
    git(dev, 'push', '-q');
    release('v0.2.0');
    commit(app, 'README.md', 'meu\n', 'meu README');
    commit(app, 'b.txt', 'meu b\n', 'meu b');
    const s = await readUpdateStatus(app);
    expect(s.diverged).toBe(true);
    expect(s.merge).toEqual({ conflicts: 2, files: ['README.md', 'b.txt'] });
    expect(fs.existsSync(path.join(app, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(fs.readFileSync(path.join(app, 'README.md'), 'utf8')).toBe('meu\n');
    await expect(applyUpdate(app, noInstall)).rejects.toThrow(/conflito em 2 arquivo\(s\): mescle numa pasta separada \(git worktree add\)/);
  });

  it('em dia ou só atrás (sem commit próprio): nem simula, e o merge-tree nem roda', async () => {
    commit(dev, 'a.txt', 'a\n', 'novidade');
    git(dev, 'push', '-q');
    release('v0.2.0');
    vi.mocked(execFile).mockClear();
    expect(await readUpdateStatus(app)).toMatchObject({ diverged: false, merge: null });
    expect(gitRuns().some((r) => r.includes('merge-tree'))).toBe(false);
  });

  it('controle do espião: com commit próprio que a versão não tem, a simulação roda', async () => {
    commit(dev, 'a.txt', 'a\n', 'novidade');
    git(dev, 'push', '-q');
    release('v0.2.0');
    commit(app, 'meu.txt', 'meu\n', 'meu commit');
    vi.mocked(execFile).mockClear();
    expect((await readUpdateStatus(app)).merge).toEqual({ conflicts: 0, files: [] });
    expect(gitRuns().some((r) => r.includes('merge-tree'))).toBe(true);
  });

  it('a tag que vai ao git é só uma vX.Y.Z da lista (qualquer outra coisa nem chega ao git)', async () => {
    commit(app, 'meu.txt', 'meu\n', 'meu commit');
    release('v0.2.0');
    git(app, 'fetch', '-q', '--tags');
    vi.mocked(execFile).mockClear();
    for (const tag of ['--output=/tmp/x', 'v0.2.0-rc1', 'refs/heads/main', 'v1.0', 'v0.2.0 HEAD']) {
      expect(await previewMerge(app, tag)).toBeNull();
    }
    expect(gitRuns()).toEqual([]);
    expect(await previewMerge(app, 'v0.2.0')).toEqual({ conflicts: 0, files: [] });
    expect(gitRuns().some((r) => r.includes('merge-tree') && r.endsWith('refs/tags/v0.2.0'))).toBe(true);
  });

  it('pasta sem git não tem o que buscar', async () => {
    expect((await readUpdateStatus(dir)).supported).toBe(false);
  });

  it('recém-subido, sem status guardado: a leitura da tela responde com a parte local, sem esperar a busca no remoto', async () => {
    const u = new SelfUpdater(app);
    const local = await u.check();
    expect(local).toMatchObject({ supported: true, checkedAt: null });
    // Nada foi guardado: a busca de verdade (a do `start` ou o "procurar agora") é que grava o status.
    const fresh = await u.check(true);
    expect(fresh.checkedAt).not.toBeNull();
    expect(await u.check()).toMatchObject({ checkedAt: fresh.checkedAt });
  });

  it('o quadro vê a mudança à mão sem nova busca no remoto (mesmo checkedAt)', async () => {
    const u = new SelfUpdater(app);
    const first = await u.check(true);
    expect(first.dirty).toBe(false);

    fs.writeFileSync(path.join(app, 'README.md'), 'mexido\n');
    expect(await u.check()).toMatchObject({ dirty: true, checkedAt: first.checkedAt });

    git(app, 'checkout', '-q', '--', 'README.md');
    expect(await u.check()).toMatchObject({ dirty: false, checkedAt: first.checkedAt });
  });
});
