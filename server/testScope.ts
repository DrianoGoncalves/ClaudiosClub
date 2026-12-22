import { promises as fs } from 'node:fs';
import path from 'node:path';
import { TEST_SCOPE_DEFAULTS, type FlowPolicy, type TestReduction } from '../shared/model';

// Testes da entrega e da mescla em projeto que roda a suíte inteira no CI do PR (`FlowPolicy.testScope.suiteInCi`, declaração do dono em `~/.myco`, onde o agente não grava). O `vitest related` de um card
// que mexe em módulo central (server/tasks.ts, shared/model.ts) puxa quase a suíte inteira e nunca cabe no tempo-limite da mescla. Acima de um teto de arquivos de teste, rodam só os do TEMA do card: os que
// o card criou ou alterou e os que importam DIRETO o código alterado, exceto o de arquivos "centrais" (importados direto por mais testes que `hubFanout`: eles puxariam a suíte inteira de volta).
// Tema vazio não vale como verde: a entrega sai "indisponível" com o motivo e a mescla segue sem teste, porque o CI do PR é o que garante a suíte. Sem a declaração, nada aqui roda.

/** Nome de arquivo que vai na linha de comando sem nada para o shell interpretar (o `runTests` roda com shell). */
export const SAFE_TEST_ARG = /^[\w@./-]+$/;
/** Teto da linha de comando dos testes (o cmd do Windows aceita ~8 mil caracteres): passou disso, o tema não cabe. */
export const RELATED_MAX_CHARS = 6_000;
/** Mudança na configuração (dependências, tsconfig, config do vitest/vite, .env) mexe em todos os testes: não há tema. */
export const TEST_CONFIG_FILE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|(vite|vitest)\.config\.[cm]?[jt]s|\.env[^/]*)$/;
export const CODE_FILE = /\.([cm]?[jt]sx?|vue|svelte)$/;

const SOURCE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', '.git', '.claude', '.myco', '.next', '.turbo']);
/** Mais que isso e o projeto não é o que este grafo dá conta: sem tema (o comando de sempre). */
const GRAPH_FILES_MAX = 8_000;
const SOURCE_MAX_BYTES = 2_000_000;
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
/** `from './x'`, `import('./x')`, `require('./x')`, `vi.mock('./x')`: só o relativo (o mesmo de `importGraph`, server/testFailures.ts). */
const IMPORT = /(?:\bfrom|\bimport|\brequire|\bmock|\bimportActual)\s*\(?\s*['"](\.[^'"\r\n]*)['"]/g;
const CENTRAL_SHOWN = 8;

export interface ScopeConfig {
  cap: number;
  hubFanout: number;
}

/** A configuração vigente da política do projeto; null = desligada (sem a declaração de CI, o comportamento de sempre). */
export function scopeConfigOf(policy: FlowPolicy | null | undefined): ScopeConfig | null {
  const s = policy?.testScope;
  return s?.suiteInCi ? { cap: s.cap ?? TEST_SCOPE_DEFAULTS.cap, hubFanout: s.hubFanout ?? TEST_SCOPE_DEFAULTS.hubFanout } : null;
}

export type ScopeDecision =
  /** Sem redução: o `related` de sempre (dentro do teto, ou o que não dá para reduzir). */
  | { kind: 'full' }
  /** Acima do teto: roda só o tema, com `command`. */
  | { kind: 'theme'; command: string; reduced: TestReduction }
  /** Acima do teto e o tema é vazio (ou não cabe na linha de comando): nada roda e a prova sai indisponível com `reason`. */
  | { kind: 'empty'; reason: string; reduced: TestReduction };

interface Graph {
  known: Set<string>;
  /** arquivo → quem o importa direto. */
  rev: Map<string, Set<string>>;
}

async function listSources(dir: string): Promise<string[] | null> {
  const out: string[] = [];
  const walk = async (sub: string): Promise<boolean> => {
    const entries = await fs.readdir(path.join(dir, sub), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rp = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name)) continue;
        if (!(await walk(rp))) return false;
      } else if (SOURCE.test(e.name)) {
        out.push(rp);
        if (out.length > GRAPH_FILES_MAX) return false;
      }
    }
    return true;
  };
  return (await walk('')) ? out : null;
}

/** O grafo de imports relativos do projeto (quem importa quem, direto). Null se o projeto é grande demais. */
async function buildGraph(dir: string): Promise<Graph | null> {
  const files = await listSources(dir);
  if (!files) return null;
  const known = new Set(files);
  const resolve = (from: string, spec: string): string | null => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    const ts = base.replace(/\.js$/, '.ts').replace(/\.jsx$/, '.tsx').replace(/\.mjs$/, '.mts');
    for (const cand of [base, ts, ...EXTS.map((e) => base + e), ...EXTS.map((e) => `${base}/index${e}`)]) if (known.has(cand)) return cand;
    return null;
  };
  const rev = new Map<string, Set<string>>();
  for (let i = 0; i < files.length; i += 32) {
    await Promise.all(
      files.slice(i, i + 32).map(async (f) => {
        const abs = path.join(dir, f);
        const stat = await fs.stat(abs).catch(() => null);
        const text = stat && stat.size <= SOURCE_MAX_BYTES ? await fs.readFile(abs, 'utf8').catch(() => '') : '';
        for (const spec of new Set([...text.matchAll(IMPORT)].map((m) => m[1]!))) {
          const target = resolve(f, spec);
          if (!target || target === f) continue;
          let set = rev.get(target);
          if (!set) rev.set(target, (set = new Set()));
          set.add(f);
        }
      }),
    );
  }
  return { known, rev };
}

/** Os arquivos de teste que o `vitest related` pegaria: o fecho de quem importa, direto ou não, os arquivos mudados (e os próprios testes mudados). Estimativa pelo grafo do Club. */
function relatedTests(g: Graph, seeds: string[]): number {
  const seen = new Set(seeds);
  const stack = [...seeds];
  while (stack.length) {
    for (const importer of g.rev.get(stack.pop()!) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      stack.push(importer);
    }
  }
  return [...seen].filter((f) => TEST_FILE.test(f)).length;
}

/**
 * Decide como rodar os testes dos `files` (o que o card traz: caminhos relativos ao `dir`, onde o código já está) quando o projeto declarou que a suíte inteira fica no CI (`cfg`). `full` é tudo
 * o que não é redução: dentro do teto, lista com nome estranho, mudança de configuração, nenhum código existente ou projeto grande demais para o grafo; quem chama segue com o comando de sempre.
 */
export async function decideScope(dir: string, files: readonly string[], cfg: ScopeConfig): Promise<ScopeDecision> {
  const full: ScopeDecision = { kind: 'full' };
  const rel = [...new Set(files.map((f) => f.replaceAll('\\', '/')))];
  if (!rel.length || !rel.every((f) => SAFE_TEST_ARG.test(f) && !f.startsWith('-') && !f.split('/').includes('..'))) return full;
  if (rel.some((f) => TEST_CONFIG_FILE.test(f))) return full;
  const graph = await buildGraph(dir);
  if (!graph) return full;
  const present = rel.filter((f) => CODE_FILE.test(f) && graph.known.has(f));
  if (!present.length) return full;
  const related = relatedTests(graph, present);
  if (related <= cfg.cap) return full;

  const own = present.filter((f) => TEST_FILE.test(f));
  const theme = new Set(own);
  const central: string[] = [];
  for (const f of present.filter((p) => !TEST_FILE.test(p))) {
    const importers = [...(graph.rev.get(f) ?? [])].filter((i) => TEST_FILE.test(i));
    if (importers.length > cfg.hubFanout) central.push(f);
    else importers.forEach((i) => theme.add(i));
  }
  central.sort();
  const tests = [...theme].sort();
  const reduced: TestReduction = { related, ran: tests.length, cap: cfg.cap, central };
  const why = `o \`related\` pedia ~${related} arquivos de teste (teto ${cfg.cap}) e a suíte inteira fica no CI do PR`;
  if (!tests.length) {
    return { kind: 'empty', reduced, reason: `tema vazio: ${why}, mas o card não alterou nenhum teste o código que ele alterou ${central.length ? `é central (${centralText(central)}: importado direto por mais de ${cfg.hubFanout} testes)` : 'não é importado direto por nenhum teste'}. Nada rodou` };
  }
  const command = `npx vitest run ${tests.join(' ')} --passWithNoTests --maxWorkers=2`;
  if (command.length > RELATED_MAX_CHARS || !tests.every((t) => SAFE_TEST_ARG.test(t))) {
    return { kind: 'empty', reduced: { ...reduced, ran: 0 }, reason: `o tema (${tests.length} arquivos de teste) não cabe na linha de comando: ${why}. Nada rodou` };
  }
  return { kind: 'theme', command, reduced };
}

const centralText = (central: readonly string[]) => (central.length > CENTRAL_SHOWN ? `${central.slice(0, CENTRAL_SHOWN).join(', ')} e mais ${central.length - CENTRAL_SHOWN}` : central.join(', '));

/** A frase da prova e do histórico da mescla: que foi reduzida, quantos o `related` pedia, quantos rodaram, quais arquivos foram tratados como centrais e que a suíte fica no CI. */
export function reductionText(r: TestReduction, clean: (text: string, max?: number) => string = (t) => t): string {
  const central = r.central.length ? ` Tratados como centrais (não puxaram importadores): ${clean(centralText(r.central), 300)}.` : '';
  const what = r.basis === 'direct' ? `os testes diretos do card eram ${r.related} (teto ${r.cap})` : `o related pedia ~${r.related} arquivos de teste (teto ${r.cap})`;
  const cut = r.afterCut ? ' A rodada anterior foi cortada por tempo e este lote é menor que o dela.' : '';
  return `REDUZIDA ao tema do card: ${what} e rodaram ${r.ran}; a suíte inteira fica no CI do PR.${central}${cut} Reduzida não é falha.`;
}

// O lote do tema: os testes diretos de um card de arquivo central passam do que cabe na vaga de validação (no `server/tasks.ts`, ~30 s por arquivo de teste: 40 arquivos levaram 21 min). Acima do teto
// de testes diretos (`DIRECT_TESTS_MAX`), a entrega roda os mais ligados ao card; rodada cortada por tempo roda a metade, e assim por diante (`shrinkTheme`), nunca o mesmo lote.

/** O comando que roda só estes testes: o mesmo que `scopedTests` (server/taskCode.ts) e `decideScope` montam, para o lote encolhido seguir o comando canônico. */
export const themeCommand = (tests: readonly string[]): string => `npx vitest run ${tests.join(' ')} --passWithNoTests --maxWorkers=2`;
const THEME_COMMAND = /^npx vitest run (\S+(?: \S+)*) --passWithNoTests --maxWorkers=2$/;

/** Os testes de um comando `themeCommand`; null = outro comando (`related`, suíte inteira, o do projeto): não há lista para encolher. */
export function themeOf(command: string | null | undefined): string[] | null {
  const m = command ? THEME_COMMAND.exec(command) : null;
  const tests = m ? m[1]!.split(' ') : null;
  return tests && tests.every((t) => SAFE_TEST_ARG.test(t) && TEST_FILE.test(t)) ? tests : null;
}

/** Os `max` testes mais ligados ao card: os que ele alterou, depois os que levam o nome de um arquivo alterado (`tests/tasks.test.ts` para `server/tasks.ts`) e, por último, os demais, em ordem alfabética. */
export function shrinkTheme(tests: readonly string[], changed: readonly string[], max: number): string[] {
  const own = new Set(changed.map((f) => f.replaceAll('\\', '/')));
  const stems = [...own].filter((f) => !TEST_FILE.test(f)).map((f) => path.posix.basename(f).replace(/\.[^.]+$/, '').toLowerCase()).filter((s) => s.length >= 3);
  const rank = (t: string) => (own.has(t) ? 0 : stems.some((s) => path.posix.basename(t).replace(/\.(test|spec)\.[^.]+$/, '').toLowerCase().includes(s)) ? 1 : 2);
  return [...new Set(tests)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, Math.max(1, max));
}
