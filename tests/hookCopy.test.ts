import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyGuardHooks } from '../server/staff/hookCopy';
import { GUARD_HOOK_FILES } from '../server/staff/launch';
import { removeTemp } from './support/tmp';

// A cópia dos hooks de guarda leva junto o que cada um importa (t-6ad550): lista de build antigo e conteúdo do checkout não podem divergir.
const HOOKS = fileURLToPath(new URL('../scripts/hooks', import.meta.url));

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-hookcopy-'));
});
afterAll(() => removeTemp(root));

let made = 0;
const newDir = async (files: Record<string, string> = {}) => {
  const dir = path.join(root, `d${made++}`);
  await fs.mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
  return dir;
};
const warnings = () => {
  const got: string[] = [];
  return { got, warn: (message: string) => got.push(message) };
};

// O club-guard roda a partir da cópia da conversa (MYCO_HOME vazio: o registro de origens é só o da porta 4848).
const clubGuardDenies = (dir: string, url = 'http://claudio.localhost:4848/') => {
  const out = execFileSync(process.execPath, [path.join(dir, 'club-guard.mjs'), 'pre'], {
    input: JSON.stringify({ tool_input: { url } }),
    env: { ...process.env, MYCO_PORT: '4848', MYCO_HOME: root },
  }).toString();
  return out !== '' && JSON.parse(out).hookSpecificOutput?.permissionDecision === 'deny';
};

describe('copyGuardHooks: a conversa leva o que os hooks de guarda importam', () => {
  it('lista antiga (só o club-guard) traz o club-origins.mjs que ele importa', async () => {
    const dest = await newDir();
    const w = warnings();
    const copied = await copyGuardHooks(HOOKS, dest, ['club-guard.mjs'], w.warn);
    expect(copied).toContain('club-origins.mjs');
    expect(existsSync(path.join(dest, 'club-origins.mjs'))).toBe(true);
    expect(w.got).toEqual([]);
  });

  it('todo import relativo dos hooks de guarda chega à pasta da conversa, sem aviso', async () => {
    const dest = await newDir();
    const w = warnings();
    const copied = await copyGuardHooks(HOOKS, dest, GUARD_HOOK_FILES, w.warn);
    expect(w.got).toEqual([]);
    expect(copied).toEqual(expect.arrayContaining(['club-origins.mjs', 'heavy-lock.mjs', 'git-guard-lib.mjs', 'memory-cap.mjs']));
    for (const file of GUARD_HOOK_FILES) {
      const text = await fs.readFile(path.join(HOOKS, file), 'utf8');
      for (const m of text.matchAll(/['"]\.\/([^'"]+)['"]/g)) {
        const name = m[1] ?? '';
        expect(existsSync(path.join(dest, name)), `${file} importa ${name}`).toBe(true);
      }
    }
  });

  it('nenhum hook de guarda importa de forma dinâmica (o fechamento só vê import estático)', async () => {
    for (const file of GUARD_HOOK_FILES) {
      const text = await fs.readFile(path.join(HOOKS, file), 'utf8');
      expect(text, file).not.toMatch(/import\s*\(\s*['"]\.\//);
    }
  });

  it('segue as formas de import: só efeito, nomeado, export ... from e export * from, em mais de uma linha', async () => {
    const src = await newDir({
      'entrada.mjs': "import './a.mjs';\nimport { b } from \"./b.mjs\";\nimport c\n  from './c.mjs';\nexport { d } from './d.mjs';\nexport * from './e.mjs';\n",
      'a.mjs': 'export const a = 1;\n',
      'b.mjs': 'export const b = 1;\n',
      'c.mjs': 'export const c = 1;\n',
      'd.mjs': 'export const d = 1;\n',
      'e.mjs': 'export const e = 1;\n',
    });
    const dest = await newDir();
    const w = warnings();
    const copied = await copyGuardHooks(src, dest, ['entrada.mjs'], w.warn);
    expect([...copied].sort()).toEqual(['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'e.mjs', 'entrada.mjs']);
    expect(w.got).toEqual([]);
  });

  it('import que sai da pasta de origem (../ ou subpasta) vira aviso e fica de fora', async () => {
    const src = await newDir({
      'entrada.mjs': "import '../fora.mjs';\nimport './sub/x.mjs';\n",
    });
    const dest = await newDir();
    const w = warnings();
    const copied = await copyGuardHooks(src, dest, ['entrada.mjs'], w.warn);
    expect(copied).toEqual(['entrada.mjs']);
    expect(w.got).toHaveLength(2);
    expect(w.got[0]).toContain('o hook entrada.mjs importa ../fora.mjs');
    expect(w.got[1]).toContain('o hook entrada.mjs importa ./sub/x.mjs');
  });

  it('import que falta na origem: aviso com o nome do hook e do arquivo, e a cópia segue', async () => {
    const src = await newDir({
      'entrada.mjs': "import './nao-existe.mjs';\nimport './ok.mjs';\n",
      'ok.mjs': 'export const ok = 1;\n',
    });
    const dest = await newDir();
    const w = warnings();
    const copied = await copyGuardHooks(src, dest, ['entrada.mjs'], w.warn);
    expect(w.got).toHaveLength(1);
    expect(w.got[0]).toContain('o hook entrada.mjs importa nao-existe.mjs');
    expect([...copied].sort()).toEqual(['entrada.mjs', 'ok.mjs']);
    expect(existsSync(path.join(dest, 'nao-existe.mjs'))).toBe(false);
  });

  it('entrada que não existe derruba a cópia, como antes', async () => {
    const dest = await newDir();
    await expect(copyGuardHooks(HOOKS, dest, ['nao-existe.mjs'], () => {})).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('club-guard copiado continua barrando a tela do Club', () => {
  it('com a lista antiga (só o club-guard) e com a lista atual', async () => {
    const old = await newDir();
    await copyGuardHooks(HOOKS, old, ['club-guard.mjs'], () => {});
    expect(clubGuardDenies(old)).toBe(true);

    const current = await newDir();
    await copyGuardHooks(HOOKS, current, GUARD_HOOK_FILES, () => {});
    expect(clubGuardDenies(current)).toBe(true);
  });

  it('não barra um site comum (controle)', async () => {
    const dest = await newDir();
    await copyGuardHooks(HOOKS, dest, GUARD_HOOK_FILES, () => {});
    expect(clubGuardDenies(dest, 'https://example.com/')).toBe(false);
  });
});
