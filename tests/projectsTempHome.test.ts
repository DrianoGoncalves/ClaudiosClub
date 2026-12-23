import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { homeInTemp } from '../server/mycoHome';

// A descoberta de projetos exclui a pasta temporária, salvo quando a casa de dados (MYCO_HOME) está nela (a prova de tela).
// `HOME_IN_TEMP` é calculado na carga do módulo: o teste recarrega o módulo com o MYCO_HOME de cada caso.

const made: string[] = [];
const tmpDir = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  made.push(dir);
  return dir;
};
const homeBefore = process.env.MYCO_HOME;

afterEach(() => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  vi.resetModules();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Os caminhos que a descoberta devolve, com um projeto dentro de `root` (temporária) e o MYCO_HOME dado. */
async function discoverWith(myHome: string | undefined, root: string, opts?: { includeTemp?: boolean }) {
  if (myHome === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = myHome;
  vi.resetModules();
  const { discoverProjects } = await import('../server/adapters/claude/projects');
  const project = path.join(root, 'projeto');
  fs.mkdirSync(project, { recursive: true });
  const loc = { home: path.join(root, 'claude'), configFile: path.join(root, 'claude.json') };
  fs.writeFileSync(loc.configFile, JSON.stringify({ projects: { [project]: {} } }));
  return { project: path.resolve(project), found: (await discoverProjects(loc, opts)).map((r) => r.path) };
}

describe('projeto na pasta temporária', () => {
  it('aparece quando a casa de dados (MYCO_HOME) está dentro da temporária (prova de tela)', async () => {
    const root = tmpDir('myco-prova-teste-');
    const { project, found } = await discoverWith(path.join(root, 'home'), root);
    expect(found).toContain(project);
  });

  it('fica de fora quando não há MYCO_HOME (padrão ~/.myco, fora da temporária)', async () => {
    const root = tmpDir('myco-prova-teste-');
    const { project, found } = await discoverWith(undefined, root);
    expect(found).not.toContain(project);
  });

  it('fica de fora quando a casa de dados está fora da temporária, mesmo com MYCO_HOME definido', async () => {
    const root = tmpDir('myco-prova-teste-');
    const casaReal = path.join(os.homedir(), '.myco-teste-fora-da-temporaria');
    const { project, found } = await discoverWith(casaReal, root);
    expect(found).not.toContain(project);
  });

  it('includeTemp explícito continua mandando: false exclui, true inclui', async () => {
    const root = tmpDir('myco-prova-teste-');
    const home = path.join(root, 'home');
    expect((await discoverWith(home, root, { includeTemp: false })).found).not.toContain(path.resolve(path.join(root, 'projeto')));
    vi.resetModules();
    expect((await discoverWith(undefined, root, { includeTemp: true })).found).toContain(path.resolve(path.join(root, 'projeto')));
  });
});

describe('homeInTemp', () => {
  it('é verdadeiro só para casa dentro da temporária', () => {
    const tmp = path.resolve(os.tmpdir());
    expect(homeInTemp(path.join(tmp, 'myco-prova-x', 'home'), tmp)).toBe(true);
    expect(homeInTemp(tmp, tmp)).toBe(true);
    expect(homeInTemp(path.join(os.homedir(), '.myco'), tmp)).toBe(false);
  });
});
