import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DIRECT_TESTS_MAX, RELATED_MAX_CHARS, scopedTestCommand, testScope } from '../server/taskCode';
import { tempDirs } from './support/tmp';

// Testes da entrega e da mescla em camadas: só os testes diretos dos arquivos mudados (vitest run; sem nenhum, vitest related; 2 processos); a suíte inteira fica no CI do PR (SPEC "Desempenho" 9).

const tmp = tempDirs();
afterEach(() => {
  delete process.env.MYCO_FULL_TESTS;
});

async function project(pkg: Record<string, unknown> | null, extra: Record<string, string> = {}) {
  const dir = await tmp('myco-scoped-');
  if (pkg) await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  for (const [f, c] of Object.entries(extra)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), c);
  }
  return dir;
}
const vitestPkg = { scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.0' } };
const code = { 'server/a.ts': 'export const a = 1;\n', 'tests/a.test.ts': '' };

describe('scopedTestCommand', () => {
  it('código com teste na própria lista: vitest run só dele, sem repetir arquivo, barras normalizadas e no máximo 2 processos', async () => {
    const dir = await project(vitestPkg, code);
    expect(await scopedTestCommand(dir, ['server\\a.ts', 'tests/a.test.ts', 'server/a.ts'])).toBe('npx vitest run tests/a.test.ts --passWithNoTests --maxWorkers=2');
  });

  it('código: só os testes diretos (os da lista que existem + os de tests/ que citam o nome), sem repetir e ordenados; nunca o related do grafo', async () => {
    const dir = await project(vitestPkg, {
      ...code,
      'server/nucleo.ts': 'export const n = 1;\n',
      'tests/z.test.ts': "// cobre nucleo.ts\n",
      'tests/sub/b.test.ts': "import '../../server/a';\n// a.ts\n",
      'tests/outro.test.ts': 'nada\n',
    });
    expect(await scopedTestCommand(dir, ['server/nucleo.ts'])).toBe('npx vitest run tests/z.test.ts --passWithNoTests --maxWorkers=2');
    expect(await scopedTestCommand(dir, ['server/nucleo.ts', 'server/a.ts', 'tests/z.test.ts', 'tests/apagado.test.ts'])).toBe(
      'npx vitest run tests/sub/b.test.ts tests/z.test.ts --passWithNoTests --maxWorkers=2',
    );
  });

  it('código importado sem a extensão (`from "../server/tarefas"`) também é teste direto; nome parecido não é', async () => {
    const dir = await project(vitestPkg, {
      'server/tarefas.ts': 'export const t = 1;\n',
      'tests/t.test.ts': "import { t } from '../server/tarefas';\n",
      'tests/js.test.ts': 'import { t } from "../server/tarefas.js";\n',
      'tests/outro.test.ts': "import { x } from '../server/tarefasExtra';\n",
    });
    expect(await scopedTestCommand(dir, ['server/tarefas.ts'])).toBe('npx vitest run tests/js.test.ts tests/t.test.ts --passWithNoTests --maxWorkers=2');
  });

  it('código sem nenhum teste direto: o vitest related de antes (nunca fica sem rodar nada)', async () => {
    const dir = await project(vitestPkg, { ...code, 'tests/outro.test.ts': 'nada\n' });
    expect(await scopedTestCommand(dir, ['server/a.ts'])).toBe('npx vitest related server/a.ts --run --passWithNoTests --maxWorkers=2');
  });

  it('código com teste citante de nome que não vai na linha de comando: a suíte inteira', async () => {
    const dir = await project(vitestPkg, { ...code, 'tests/meu teste.test.ts': "'a.ts'\n" });
    expect(await scopedTestCommand(dir, ['server/a.ts'])).toBe('npm test');
  });

  it('código com teste direto, mas configuração junto ou MYCO_FULL_TESTS=1: a suíte inteira', async () => {
    const dir = await project(vitestPkg, { ...code, 'tests/b.test.ts': "'a.ts'\n" });
    expect(await scopedTestCommand(dir, ['server/a.ts', 'vitest.config.ts'])).toBe('npm test');
    process.env.MYCO_FULL_TESTS = '1';
    expect(await scopedTestCommand(dir, ['server/a.ts'])).toBe('npm test');
  });

  it('comando canônico: a lista da entrega (ordem das edições, com repetição) e a da mescla (diff com docs) dão a mesma string', async () => {
    const dir = await project(vitestPkg, { ...code, 'server/z.ts': 'export const z = 1;\n' });
    // Testes diretos: já saem ordenados e sem repetição.
    const entrega = await scopedTestCommand(dir, ['tests/a.test.ts', 'server/a.ts', 'tests/a.test.ts']);
    const mescla = await scopedTestCommand(dir, ['docs/uso/04.md', 'server/a.ts', 'tests/a.test.ts', 'README.md']);
    expect(entrega).toBe('npx vitest run tests/a.test.ts --passWithNoTests --maxWorkers=2');
    expect(mescla).toBe(entrega);
    // Nenhum teste direto: o `related`, só com o código que existe, sem repetição e em ordem alfabética (docs e arquivo removido ficam de fora).
    const relEntrega = await scopedTestCommand(dir, ['server/z.ts', 'server/a.ts', 'server/z.ts']);
    const relMescla = await scopedTestCommand(dir, ['docs/uso/04.md', 'server/z.ts', 'server/removido.ts', 'server/a.ts', 'README.md']);
    expect(relEntrega).toBe('npx vitest related server/a.ts server/z.ts --run --passWithNoTests --maxWorkers=2');
    expect(relMescla).toBe(relEntrega);
  });

  it('mudança na configuração (dependências, tsconfig, config do vitest, .env): a suíte inteira', async () => {
    const dir = await project(vitestPkg, code);
    for (const cfg of ['package.json', 'package-lock.json', 'tsconfig.json', 'vitest.config.ts', 'client/vite.config.mts', '.env.local']) {
      expect(await scopedTestCommand(dir, ['server/a.ts', cfg])).toBe('npm test');
    }
  });

  it('código na lista, mas nenhum existe aqui (só remoções, caminho de outro pacote): a suíte inteira, em vez de passar sem rodar nada', async () => {
    const dir = await project(vitestPkg, code);
    expect(await scopedTestCommand(dir, ['server/removido.ts'])).toBe('npm test');
    expect(await scopedTestCommand(dir, ['packages/outro/src/x.ts'])).toBe('npm test');
    // Docs e o resto que não é código ficam fora da lista (o comando é o mesmo da entrega, que só tem código: ver `scopedTestCommand`).
    expect(await scopedTestCommand(dir, ['README.md', 'server/a.ts'])).toBe('npx vitest related server/a.ts --run --passWithNoTests --maxWorkers=2');
  });

  it('só docs/CSS sem teste que cite o arquivo: vitest related com --passWithNoTests, nunca a suíte inteira', async () => {
    const dir = await project(vitestPkg, code);
    expect(await scopedTestCommand(dir, ['README.md', 'client/src/styles.css'])).toBe('npx vitest related README.md client/src/styles.css --run --passWithNoTests --maxWorkers=2');
  });

  it('só docs/CSS citados por teste de tests/: vitest run desses testes (recursivo, só *.test.ts)', async () => {
    const dir = await project(vitestPkg, {
      ...code,
      'tests/tela.test.ts': "const css = readFile('client/src/styles.css');\n",
      'tests/sub/manual.test.ts': "expect(html).toContain('manual.html');\n",
      'tests/sem-citacao.test.ts': 'nada aqui\n',
      'tests/sub/manual.txt': 'manual.html\n',
    });
    expect(await scopedTestCommand(dir, ['client/src/styles.css'])).toBe('npx vitest run tests/tela.test.ts --passWithNoTests --maxWorkers=2');
    expect(await scopedTestCommand(dir, ['client/public/manual.html', 'client/src/styles.css'])).toBe(
      'npx vitest run tests/sub/manual.test.ts tests/tela.test.ts --passWithNoTests --maxWorkers=2',
    );
  });

  it('teste citado com nome que não vai na linha de comando: a suíte inteira', async () => {
    const dir = await project(vitestPkg, { ...code, 'tests/meu teste.test.ts': "'styles.css'\n" });
    expect(await scopedTestCommand(dir, ['client/src/styles.css'])).toBe('npm test');
  });

  it('só docs/CSS com configuração junto: a suíte inteira', async () => {
    const dir = await project(vitestPkg, { ...code, 'tests/tela.test.ts': "'styles.css'\n" });
    expect(await scopedTestCommand(dir, ['client/src/styles.css', 'tsconfig.json'])).toBe('npm test');
  });

  it('sem lista (ou vazia): a suíte do projeto', async () => {
    const dir = await project(vitestPkg);
    expect(await scopedTestCommand(dir, [])).toBe('npm test');
    expect(await scopedTestCommand(dir, undefined)).toBe('npm test');
  });

  it('nome que o shell interpretaria, que sobe pasta ou que parece opção: a suíte do projeto', async () => {
    const dir = await project(vitestPkg);
    for (const bad of ['a b.ts', 'a;rm -rf x.ts', 'a&&b.ts', '$(x).ts', '../fora.ts', 'src/../../x.ts', '--config=x', 'a|b.ts', '"a".ts']) {
      expect(await scopedTestCommand(dir, ['ok.ts', bad])).toBe('npm test');
    }
  });

  it('lista grande demais para a linha de comando: a suíte do projeto', async () => {
    // Os arquivos existem: o comando só lista código que existe (ver `scopedTestCommand`), então é a lista real que passa do teto.
    const names = Array.from({ length: Math.ceil(RELATED_MAX_CHARS / 20) + 10 }, (_, i) => `server/arquivo-${i}.ts`);
    const dir = await project(vitestPkg, { ...code, ...Object.fromEntries(names.map((n) => [n, ''])) });
    const many = ['server/a.ts', ...names];
    expect(await scopedTestCommand(dir, many)).toBe('npm test');
  });

  it('sem vitest (jest, mocha) ou outra stack: o comando de testes do projeto, como antes', async () => {
    expect(await scopedTestCommand(await project({ scripts: { test: 'jest' }, devDependencies: { jest: '^29' } }), ['a.ts'])).toBe('npm test');
    expect(await scopedTestCommand(await project(null, { 'composer.json': JSON.stringify({ scripts: { test: 'phpunit' } }) }), ['a.php'])).toBe('composer test');
    expect(await scopedTestCommand(await project({ scripts: {} }), ['a.ts'])).toBeNull();
  });

  it('MYCO_FULL_TESTS=1 força a suíte inteira', async () => {
    const dir = await project(vitestPkg, code);
    process.env.MYCO_FULL_TESTS = '1';
    expect(await scopedTestCommand(dir, ['server/a.ts'])).toBe('npm test');
  });
});

// Teto local + CI: no modo CI do projeto (`ci: true`, resolvido por server/ciMode.ts no checkout principal) só os testes diretos do tema, até `DIRECT_TESTS_MAX`, rodam na máquina; acima do
// teto, a suíte inteira ou o tema vazio ficam para o CI. Fora do modo CI, tudo roda local.
describe('testScope', () => {
  const ci = { '.github/workflows/ci.yml': 'on: push\n' };
  const on = { ci: true };
  const citing = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`tests/t${String(i).padStart(2, '0')}.test.ts`, "import '../server/a';\n"]));

  it('16 testes diretos com a marca e workflows: ficam para o CI, com o motivo', async () => {
    const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), ...ci });
    expect(await testScope(dir, ['server/a.ts'], on)).toEqual({ ci: `16 testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: ficam para o CI do GitHub` });
  });

  it('16 testes diretos com workflows mas SEM a marca (ou com `ci: false`): vitest run local, nada vai para o CI', async () => {
    const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), ...ci });
    for (const opts of [undefined, {}, { ci: false }]) {
      const r = await testScope(dir, ['server/a.ts'], opts);
      expect('command' in r && r.command?.startsWith('npx vitest run tests/t00.test.ts')).toBe(true);
    }
  });

  it('16 testes diretos no modo CI, mesmo sem `.github/workflows` nesta pasta (a worktree de um card nascido antes dele; o modo vem do checkout principal): ficam para o CI', async () => {
    const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), '.github/outro.yml': '' });
    expect(await testScope(dir, ['server/a.ts'], on)).toEqual({ ci: `16 testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: ficam para o CI do GitHub` });
  });

  it('15 testes diretos (o teto), com a marca: local', async () => {
    const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(15), '.github/workflows/ci.yaml': '' });
    const r = await testScope(dir, ['server/a.ts'], on);
    expect('command' in r && r.command?.startsWith('npx vitest run ')).toBe(true);
  });

  it('configuração mudada no modo CI: a suíte fica para o CI (com ou sem workflows nesta pasta); fora do modo CI, a suíte local', async () => {
    const withCi = await project(vitestPkg, { ...code, ...ci });
    const reason = { ci: 'mudança que pede a suíte inteira (configuração mudada): a suíte fica para o CI do GitHub' };
    expect(await testScope(withCi, ['server/a.ts', 'package.json'], on)).toEqual(reason);
    expect(await testScope(withCi, ['server/a.ts', 'package.json'])).toEqual({ command: 'npm test' });
    expect(await testScope(await project(vitestPkg, code), ['server/a.ts', 'package.json'], on)).toEqual(reason);
  });

  it('MYCO_FULL_TESTS=1 com a marca: a suíte local, como antes', async () => {
    const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), ...ci });
    process.env.MYCO_FULL_TESTS = '1';
    expect(await testScope(dir, ['server/a.ts'], on)).toEqual({ command: 'npm test' });
    expect(await testScope(dir, ['server/a.ts', 'package.json'], on)).toEqual({ command: 'npm test' });
  });

  it('sem teste direto (tema vazio): no modo CI fica para o CI (o `related` de um arquivo do núcleo puxa quase a suíte); fora dele, o `related` de sempre', async () => {
    const dir = await project(vitestPkg, { ...code, ...ci });
    expect(await testScope(dir, ['server/a.ts'], on)).toEqual({ ci: 'nenhum teste direto do tema do card: a suíte inteira fica para o CI do GitHub' });
    expect(await testScope(dir, ['server/a.ts'])).toEqual({ command: 'npx vitest related server/a.ts --run --passWithNoTests --maxWorkers=2' });
  });

  // t-f616e9: a mescla local (`capLocal`) acima do teto, com workflows e sem a marca, roda o tsc e os testes diretos até o teto; o resto fica para o CI do PR. Nunca a suíte inteira.
  describe('a mescla acima do teto (cap)', () => {
    const tsc = { 'tsconfig.json': '{}\n', 'node_modules/.bin/tsc': '', 'node_modules/.bin/tsc.cmd': '' };

    it('20 testes diretos: tsc + os 15 primeiros, e o motivo diz o que ficou para o CI; a própria lista de arquivos vem antes, mesmo fora da ordem alfabética', async () => {
      const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', 'tests/zz.test.ts': '', ...citing(20), ...ci, ...tsc });
      const r = await testScope(dir, ['server/a.ts', 'tests/zz.test.ts'], { capLocal: true });
      if (!('command' in r)) throw new Error('esperava o comando');
      const run = r.command!.match(/tests\/\S+\.test\.ts/g)!;
      expect(run).toHaveLength(DIRECT_TESTS_MAX);
      expect(run[0]).toBe('tests/zz.test.ts');
      expect(r.command!.startsWith('npx vitest run ')).toBe(true);
      expect(r.command).toContain('--maxWorkers=2');
      expect(r.tsc).toBe('npx tsc --noEmit');
      expect(r.partial).toBe(`21 testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: rodei o tsc e os ${DIRECT_TESTS_MAX} mais ligados aos arquivos mudados; os outros 6 ficam para o CI do PR`);
    });

    it('o teste de nome parecido com o arquivo mudado vem antes dos que só o citam', async () => {
      const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', 'tests/a-extra.test.ts': "import '../server/a';\n", ...citing(20), ...ci });
      const r = await testScope(dir, ['server/a.ts'], { capLocal: true });
      expect('command' in r && r.command!.match(/tests\/\S+\.test\.ts/g)![0]).toBe('tests/a-extra.test.ts');
    });

    it('lista de testes grande demais para a linha de comando: roda os do teto, não a suíte inteira (o caso da t-4ce360)', async () => {
      const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(400), ...ci });
      // sem `cap`: o fallback de sempre (provas da entrega), mais `ranked` (os 400 por proximidade, que a entrega reduz em `testsPlan`)
      const plain = await testScope(dir, ['server/a.ts']);
      expect(plain).toMatchObject({ command: 'npm test' });
      expect('ranked' in plain && plain.ranked).toHaveLength(400);
      const r = await testScope(dir, ['server/a.ts'], { capLocal: true });
      expect('command' in r && r.command!.match(/tests\/\S+\.test\.ts/g)).toHaveLength(DIRECT_TESTS_MAX);
      expect('command' in r && r.command!.length).toBeLessThan(RELATED_MAX_CHARS);
      expect('command' in r && r.partial).toContain('400 testes diretos');
    });

    it('sem tsc no projeto: só os testes, e o motivo não promete o tsc', async () => {
      const dir = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), ...ci });
      const r = await testScope(dir, ['server/a.ts'], { capLocal: true });
      expect('command' in r && r.tsc).toBeNull();
      expect('command' in r && r.partial).toBe(`16 testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: rodei os ${DIRECT_TESTS_MAX} mais ligados aos arquivos mudados; os outros 1 ficam para o CI do PR`);
    });

    it('script typecheck do projeto vale como o comando de tipos', async () => {
      const dir = await project({ ...vitestPkg, scripts: { test: 'vitest run', typecheck: 'tsc -p .' } }, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), ...ci });
      const r = await testScope(dir, ['server/a.ts'], { capLocal: true });
      expect('command' in r && r.tsc).toBe('npm run typecheck');
    });

    it('abaixo do teto, sem workflows, com a marca (nada roda local) ou sem `cap`: como hoje', async () => {
      const small = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(15), ...ci });
      const r = await testScope(small, ['server/a.ts'], { capLocal: true });
      expect('command' in r && r.command).toMatch(/^npx vitest run /);
      expect('partial' in r).toBe(false);
      const noCi = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16) });
      const all = await testScope(noCi, ['server/a.ts'], { capLocal: true });
      expect('command' in all && all.command!.match(/tests\/\S+\.test\.ts/g)).toHaveLength(16);
      expect('partial' in all).toBe(false);
      const big = await project(vitestPkg, { 'server/a.ts': 'export const a = 1;\n', ...citing(16), ...ci });
      expect(await testScope(big, ['server/a.ts'], { capLocal: true, ci: true })).toEqual({ ci: `16 testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: ficam para o CI do GitHub` });
      const plain = await testScope(big, ['server/a.ts']);
      expect('command' in plain && plain.command!.match(/tests\/\S+\.test\.ts/g)).toHaveLength(16);
    });
  });
});
