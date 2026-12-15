import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { TestCounts, TestFailedFile, TestIsolatedFile, TestIsolation, TestRun } from '../shared/model';
import { isFullSuiteCommand } from '../scripts/hooks/heavy-lock.mjs';

// As falhas da suíte para o pedido de revisão: quais arquivos de teste falharam (e quantas falhas cada um), se passam ao rodar de novo só eles, e quais
// falham também isolados e tocam a entrega. Sem isso o revisor via "28 falhas" sem lista e não separava falha desta entrega de falha antiga.
// Só a saída do vitest é lida (o `npm test` do projeto é `vitest run`); com outro executor não há lista e o aviso volta ao fim da saída, como era.

/** Arquivos que a nova rodada leva: acima disso ela viraria a suíte inteira. Os de fora ficam "sem resultado isolado". */
export const ISOLATED_MAX = 12;
/** O tempo da nova rodada (a espera pela fila de validação pesada não conta; ver `runTests`). */
export const ISOLATED_TIMEOUT_MS = 3 * 60_000;
/** Linhas da lista no pedido de revisão; o resto vai como contagem. */
const ROWS_MAX = 25;
/** Quantos níveis de importação e quantos arquivos a busca por "toca a entrega" percorre por teste. */
const IMPORT_DEPTH = 4;
const IMPORT_FILES_MAX = 300;
const SOURCE_MAX_BYTES = 400_000;
const LINE_MAX = 4000;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/** ` FAIL  tests/a.test.ts > suíte > teste` (um por teste) ou ` FAIL  tests/a.test.ts [ tests/a.test.ts ]` (arquivo que nem carregou). */
const FAIL_LINE = /^\s*FAIL\s+(\S+)(?:\s+>|\s+\[|\s*$)/;
/** ` Test Files  3 failed | 1 passed (4)`. */
const FILES_LINE = /^\s*Test Files\s.*\((\d+)\)\s*$/;
/** `      Tests  3 failed | 2 passed (5)`. */
const TESTS_LINE = /^\s*Tests\s+(.*)\((\d+)\)\s*$/;
/** `   Duration  1508s (transform …)`: a última linha do resumo do vitest (depois dela não vem mais nada do resumo). */
const DURATION_LINE = /^\s*Duration\s+\S/;
/** `     Errors  1 error` (o resumo) e o cabeçalho `⎯⎯ Unhandled Errors ⎯⎯` / `Unhandled Rejection`: erro fora de qualquer teste, que o vitest conta como falha da rodada. */
const ERRORS_LINE = /^\s*Errors\s+\d/;
const UNHANDLED_LINE = /\bUnhandled\s+(?:Errors?|Rejections?)\b|\bVitest caught \d+ unhandled\b/i;
/** Erro do tsc: `src/a.ts(12,5): error TS2322: msg` (saída sem cores), `src/a.ts:12:5 - error TS2322: msg` (com cores) ou, sem arquivo, `error TS5083: msg`. */
/**
 * Os avisos que o vitest imprime DEPOIS do resumo quando fecha e algo o impede de sair (handle aberto): `close timed out after 10000ms`, `Tests closed successfully but something prevents Vite
 * server from exiting` e `You can try to identify the cause by enabling "hanging-process" reporter`. É o caso que a folga existe para tratar: não contam como saída de outra etapa.
 */
const TEARDOWN_LINE = /close timed out after \d+\s*ms|something prevents Vite server from exiting|hanging-process|did not exit/i;
const TS_LINE =/^(?:(\S.*?)(?:\(\d+,\d+\)|:\d+:\d+)\s*[:-]\s+)?error\s+(TS\d+):\s+(.*\S)\s*$/;
const SOURCE = /\.[cm]?[jt]sx?$/;
/** Quantos ids de falha a leitura guarda, e o tamanho de cada um: o baseline compara ids, e a saída de uma suíte quebrada pode ter milhares. */
export const IDS_MAX = 500;
const ID_MAX = 300;

/** Caminho de arquivo de teste que vale: relativo ao projeto, sem `..`, só caracteres de caminho e sem hífen no começo. Vai para a linha de comando da nova rodada. */
export function testFileOf(name: string): string | null {
  const file = name.replace(/\\/g, '/');
  return /^[A-Za-z0-9_@+.][A-Za-z0-9_@+./-]*$/.test(file) && SOURCE.test(file) && !file.split('/').includes('..') ? file : null;
}

/** `Tests  5 passed | 1 skipped (6)` → { passed: 5, skipped: 1 } (o total entre parênteses fica de fora). */
function summaryParts(text: string): Map<string, number> {
  const parts = new Map<string, number>();
  for (const m of text.replace(/\(\d+\)\s*$/, '').matchAll(/(\d+)\s+([A-Za-z]+)/g)) parts.set(m[2]!.toLowerCase(), (parts.get(m[2]!.toLowerCase()) ?? 0) + Number(m[1]));
  return parts;
}

/** Sem falha, só palavras conhecidas (`passed`, `skipped`, `todo`), total maior que zero e a soma das partes igual a ele. */
function coherent({ parts, total }: { parts: Map<string, number>; total: number }): boolean {
  let sum = 0;
  for (const [word, n] of parts) {
    if (word === 'passed' || word === 'skipped' || word === 'todo') sum += n;
    else if (n > 0) return false;
  }
  return total > 0 && sum === total;
}

/**
 * Lê a saída dos testes à medida que ela chega (o fim da saída, guardado no resultado, perde o começo e cortaria a lista): conta as falhas por arquivo e o total de arquivos.
 * Uma entrada por fluxo (stdout e stderr), porque as linhas de um não se misturam com as do outro.
 */
export class TestScan {
  private readonly rest = ['', ''];
  private readonly failed = new Map<string, number>();
  private readonly ids = new Set<string>();
  private readonly typeIds = new Set<string>();
  private typeTotal = 0;
  private total: number | null = null;
  private counts: TestCounts | null = null;
  /** As partes da linha "Test Files" e "Tests" (`passed`, `failed`, `skipped`…) e o total entre parênteses; null até a linha aparecer. */
  private fileParts: { parts: Map<string, number>; total: number } | null = null;
  private testParts: { parts: Map<string, number>; total: number } | null = null;
  private duration = false;
  private errors = false;
  /** Saída (qualquer fluxo) depois da linha "Duration": o comando seguiu fazendo algo (outra etapa, `posttest`, outra rodada), então o resumo não é o fim da saída. Só linhas completas. */
  private trailing = false;
  /** Os avisos do próprio vitest ao fechar sem conseguir sair (ver `TEARDOWN_LINE`): vêm depois do resumo, não são etapa nova. */
  private readonly teardown: string[] = [];

  feed(chunk: string, stream: 0 | 1 = 0): void {
    const lines = (this.rest[stream]! + chunk).split(/\r?\n/);
    this.rest[stream] = (lines.pop() ?? '').slice(-LINE_MAX);
    for (const line of lines) this.line(line);
  }

  /** O fim da saída: a última linha pode não ter quebra. */
  end(): void {
    for (const stream of [0, 1] as const) {
      this.line(this.rest[stream]!);
      this.rest[stream] = '';
    }
  }

  private line(raw: string): void {
    if (raw.length > LINE_MAX) return;
    const text = raw.replace(ANSI, '');
    if (this.duration && text.trim()) {
      if (!TEARDOWN_LINE.test(text)) this.trailing = true;
      else {
        if (this.teardown.length < 5) this.teardown.push(text.trim().slice(0, 200));
        return;
      }
    }
    const fail = FAIL_LINE.exec(text);
    if (fail) {
      const file = testFileOf(fail[1]!);
      if (file) {
        this.failed.set(file, (this.failed.get(file) ?? 0) + 1);
        // O id da falha: o arquivo e o caminho do teste (`arquivo > suíte > teste`); o arquivo que nem carregou vira `arquivo [carga]`.
        const rest = text.replace(/^\s*FAIL\s+/, '').trim();
        if (this.ids.size < IDS_MAX) this.ids.add((/^\S+\s+\[/.test(rest) ? `${file} [carga]` : rest).slice(0, ID_MAX));
      }
      return;
    }
    const files = FILES_LINE.exec(text);
    if (files) {
      this.total = Number(files[1]);
      this.fileParts = { parts: summaryParts(text), total: this.total };
      return;
    }
    const tests = TESTS_LINE.exec(text);
    if (tests) {
      const n = (word: string) => Number(new RegExp(`(\\d+)\\s+${word}\\b`).exec(tests[1]!)?.[1] ?? 0);
      this.counts = { passed: n('passed'), failed: n('failed'), total: Number(tests[2]) };
      this.testParts = { parts: summaryParts(text), total: this.counts.total };
      return;
    }
    if (DURATION_LINE.test(text)) {
      this.duration = true; // (uma segunda "Duration", de outra rodada do vitest, já entrou como saída posterior no começo de `line`)
      return;
    }
    if (ERRORS_LINE.test(text) || UNHANDLED_LINE.test(text)) {
      this.errors = true;
      return;
    }
    const ts = TS_LINE.exec(text);
    if (ts) {
      // O id não leva a linha nem a coluna (mudam com qualquer edição acima do erro): o mesmo erro no mesmo arquivo é o mesmo id.
      const id = `${(ts[1] ?? '(projeto)').replace(/\\/g, '/')}: ${ts[2]} ${ts[3]}`.slice(0, ID_MAX);
      if (!this.typeIds.has(id)) {
        this.typeTotal++;
        if (this.typeIds.size < IDS_MAX) this.typeIds.add(id);
      }
    }
  }

  /** O resumo final do vitest já foi impresso por inteiro (até a linha "Duration"); só então `greenSummary` tem o que julgar. */
  summarySeen(): boolean {
    return this.duration && this.fileParts !== null && this.testParts !== null;
  }

  /**
   * O resumo final do vitest é limpo: arquivos e testes sem falha, as contagens fecham (passados + pulados + a fazer = total, nos dois), nenhuma falha, erro de tipo,
   * "Errors" nem erro não tratado lidos na saída, e nada impresso depois da linha "Duration". Fail closed: sem o resumo por inteiro, ou com qualquer dúvida, é false. Serve para julgar uma rodada em que o processo
   * imprimiu o resumo e não saiu (handle aberto); nunca para saída parcial.
   */
  greenSummary(): boolean {
    if (!this.summarySeen() || this.outputAfterSummary() || this.failed.size || this.typeIds.size || this.errors) return false;
    return coherent(this.fileParts!) && coherent(this.testParts!);
  }

  /** Chegou linha completa depois da linha "Duration" (que não é aviso de fechamento do vitest): o resumo não é o fim do comando (outra etapa, `posttest`, outra rodada). Decide cancelar a folga. */
  lateLines(): boolean {
    return this.trailing;
  }

  /** Como `lateLines`, e também uma linha ainda sem quebra no fim (um `posttest` que escreve sem `\n`) que não é aviso de fechamento. Vale na hora de julgar, não de cancelar (a linha pode estar no meio). */
  outputAfterSummary(): boolean {
    return this.trailing || (this.duration && this.rest.some((r) => r.replace(ANSI, '').trim() !== '' && !TEARDOWN_LINE.test(r.replace(ANSI, ''))));
  }

  /** Os avisos de fechamento do vitest lidos depois do resumo (o processo não saía): vão para o log do servidor. */
  teardownNotes(): string[] {
    return [...this.teardown];
  }

  /** `failedFiles` só vem com falha lida; `files` e `counts` só com as linhas do vitest; `typeErrors`, com erro do tsc lido. Mais falhas primeiro. */
  result(): { files?: number; counts?: TestCounts; failureIds?: string[]; failedFiles?: TestFailedFile[]; typeErrors?: string[]; typeErrorsTotal?: number } {
    const failedFiles = [...this.failed].map(([file, failed]) => ({ file, failed })).sort((a, b) => b.failed - a.failed || a.file.localeCompare(b.file));
    return {
      ...(this.total !== null && { files: this.total }),
      ...(this.counts && { counts: this.counts }),
      ...(this.ids.size && { failureIds: [...this.ids] }),
      ...(failedFiles.length && { failedFiles }),
      ...(this.typeIds.size && { typeErrors: [...this.typeIds], typeErrorsTotal: this.typeTotal }),
    };
  }
}

/** A nova rodada passa pelo mesmo `runTests` da suíte (a fila de validação pesada, o timeout e o limite de saída são os dele). `queueAs`: o comando que vale para a fila. */
export type Rerun = (cwd: string, command: string, timeoutMs: number, queueAs: string) => Promise<TestRun>;

/** O `test` do projeto é só `vitest` ou `vitest run`? Só assim `npm test -- <arquivos>` roda os arquivos e nada além. */
async function plainVitest(dir: string, command: string): Promise<boolean> {
  if (command !== 'npm test') return false;
  const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8').catch(() => null);
  try {
    const test = (JSON.parse((raw ?? '').replace(/^﻿/, '')) as { scripts?: { test?: unknown } }).scripts?.test;
    return typeof test === 'string' && /^vitest(\s+run)?$/.test(test.trim());
  } catch {
    return false;
  }
}

const isFile = (p: string) => fs.stat(p).then((s) => s.isFile(), () => false);

/**
 * Roda de novo UMA vez só os arquivos que falharam (até `ISOLATED_MAX`), sem a suíte inteira e sem a suíte no HEAD: o custo de uma nova rodada. Diz, por arquivo, se passa
 * isolado (instável na suíte inteira: carga ou ordem) ou falha de novo, e neste caso se ele é ou importa algo da entrega (`delivered`, os arquivos que a tarefa alterou).
 * Sem lista de falhas (outro executor) ou com a suíte que passou: undefined. Rodar não é possível (`test` do projeto não é o vitest simples, arquivo sumiu, a rodada caiu): devolve o motivo.
 * `projectCommand`: o comando de testes do projeto quando `run` não é ele (a rodada dos relacionados, ver deliveryProofs.ts): é ele que decide se dá para rodar só os arquivos e a fila da nova rodada.
 */
export async function isolateFailures(dir: string, run: TestRun, delivered: string[], rerun: Rerun, projectCommand = run.command): Promise<TestIsolation | undefined> {
  const failed = run.failedFiles;
  if (run.ok || !failed?.length) return undefined;
  const unknown = (): TestIsolatedFile[] => failed.map((f) => ({ file: f.file, failed: f.failed, status: 'unknown' }));
  if (!(await plainVitest(dir, projectCommand))) return { skipped: 'o comando de testes do projeto não é `npm test` com `vitest run`: não dá para rodar só os arquivos que falharam', files: unknown() };

  const runnable: TestFailedFile[] = [];
  for (const f of failed) {
    if (runnable.length >= ISOLATED_MAX) break;
    if (await isFile(path.join(dir, f.file))) runnable.push(f);
  }
  if (!runnable.length) return { skipped: 'os arquivos que falharam não existem mais no projeto', files: unknown() };
  const command = `npm test -- ${runnable.map((f) => f.file).join(' ')}`;
  // Nunca a suíte inteira: com ao menos um arquivo no comando ela não é; se for (o reconhecedor mudou), não roda. Na fila ela entra assim mesmo (toda rodada de testes espera a vez).
  if (isFullSuiteCommand(command)) return { skipped: 'a nova rodada seria a suíte inteira', files: unknown() };

  let again: TestRun;
  try {
    again = await rerun(dir, command, ISOLATED_TIMEOUT_MS, projectCommand);
  } catch (err) {
    return { skipped: `a nova rodada não rodou: ${err instanceof Error ? err.message : String(err)}`, files: unknown() };
  }
  const still = new Map((again.failedFiles ?? []).map((f) => [f.file, f.failed]));
  // Passou isolado só com prova: a rodada leu exatamente os arquivos pedidos e terminou limpa, ou terminou com falhas que a lista mostra.
  const conclusive = again.files === runnable.length && (again.ok || still.size > 0);
  const graph = importGraph(dir);
  const ran = new Set(runnable.map((f) => f.file));
  const files: TestIsolatedFile[] = [];
  for (const f of failed) {
    const base = { file: f.file, failed: f.failed };
    if (!ran.has(f.file)) files.push({ ...base, status: 'unknown' });
    else if (still.has(f.file)) {
      const touches = await graph.reaches(f.file, delivered);
      files.push({ ...base, status: 'fail', isolatedFailed: still.get(f.file)!, ...(touches && { touches }) });
    } else files.push({ ...base, status: conclusive ? 'pass' : 'unknown' });
  }
  return { command, ms: again.ms, files };
}

/**
 * O comando que roda de novo só os arquivos que falharam em `run` (a repetição e a conferência com o principal da mescla, ver `runMergeTests`), ou null sem prova de que dá: a saída do vitest deu a
 * lista (até `ISOLATED_MAX` arquivos, todos ainda no disco, sem mais falhas do que a lista conta) e o comando de testes é vitest (`npm test` simples ou `vitest related`).
 */
export async function rerunPlan(dir: string, run: TestRun, o: { themed?: boolean } = {}): Promise<{ command: string; files: string[] } | null> {
  const failed = run.failedFiles;
  if (run.ok || run.timedOut || run.aborted || run.spawnFailed || !failed?.length || failed.length > ISOLATED_MAX) return null;
  // Mais falhas do que a lista conta (erro fora de teste, saída cortada): a repetição dos arquivos não cobre o que falhou.
  if (!run.counts || run.counts.failed > failed.reduce((n, f) => n + f.failed, 0)) return null;
  for (const f of failed) if (!(await isFile(path.join(dir, f.file)))) return null;
  const files = failed.map((f) => f.file).join(' ');
  // `vitest run <arquivos do tema>` (a redução da mescla, ver `testScope`) só entra na conferência com o principal: a repetição dela segue como era.
  const themed = !!o.themed && /^npx vitest run /.test(run.command);
  const command = run.command === 'npm test' ? ((await plainVitest(dir, run.command)) ? `npm test -- ${files}` : null) : themed || /^npx vitest related /.test(run.command) ? `npx vitest run ${files} --maxWorkers=2` : null;
  // Nunca a suíte inteira (com ao menos um arquivo no comando ela não é; se for, o reconhecedor mudou).
  return command && !isFullSuiteCommand(command) ? { command, files: failed.map((f) => f.file) } : null;
}

/**
 * As falhas de `run` (a rodada do card) já existem no principal sem o card? `baseRun` é a rodada só dos `files` num checkout do principal. Só com prova: a rodada da base leu exatamente esses arquivos,
 * terminou vermelha e cada arquivo (e cada teste que a primeira rodada listou) falha lá também. Qualquer dúvida (arquivo que não existe na base, rodada cortada, teste que só falha com o card): null,
 * e a falha é do card. Devolve os arquivos que falham na base.
 */
export function failingOnBase(run: TestRun, files: string[], baseRun: TestRun): string[] | null {
  if (baseRun.ok || baseRun.timedOut || baseRun.aborted || baseRun.spawnFailed || baseRun.files !== files.length) return null;
  const red = new Set((baseRun.failedFiles ?? []).map((f) => f.file));
  if (!files.every((f) => red.has(f))) return null;
  const baseIds = baseRun.failureIds;
  // Sem a lista de testes de um dos lados (ou cortada no teto) vale o arquivo; com as duas, cada teste que falhou com o card tem de falhar também na base.
  if (run.failureIds && baseIds && baseIds.length < IDS_MAX && run.failureIds.length < IDS_MAX) {
    const names = new Set(files);
    const there = new Set(baseIds);
    if (run.failureIds.some((id) => names.has(id.split(/\s/, 1)[0]!) && !there.has(id))) return null;
  }
  return [...files];
}

/**
 * A repetição da mescla (ver `runMergeTests`): roda de novo, uma vez, só os arquivos que falharam, e diz se passaram TODOS. `exec` roda o comando no mesmo checkout (mesmo commit e pasta).
 * Só com prova: a saída do vitest deu a lista (até `ISOLATED_MAX` arquivos, todos ainda no disco, sem mais falhas do que a lista conta), o comando de testes é vitest (`npm test` simples ou
 * `vitest related`) e a repetição leu exatamente esses arquivos e terminou limpa. Qualquer outra coisa (outro executor, arquivo que nem carregou a lista, corte no tempo, repetição que
 * falha de novo ou que nem rodou): null, e a mescla devolve o card como sempre. `ids`: as falhas da primeira rodada (`arquivo > suíte > teste`) dos arquivos repetidos.
 */
export async function retryFailedOnce(dir: string, run: TestRun, exec: (command: string) => Promise<TestRun>): Promise<{ run: TestRun; ids: string[] } | null> {
  const plan = await rerunPlan(dir, run);
  if (!plan) return null;
  const failed = run.failedFiles!;
  let again: TestRun;
  try {
    again = await exec(plan.command);
  } catch {
    return null;
  }
  if (!again.ok || again.timedOut || again.aborted || again.spawnFailed || again.files !== failed.length) return null;
  const names = new Set(failed.map((f) => f.file));
  const ids = (run.failureIds ?? []).filter((id) => names.has(id.split(/\s/, 1)[0]!));
  // Sem id lido de um arquivo (lista cortada no teto): o próprio arquivo.
  const covered = new Set(ids.map((id) => id.split(/\s/, 1)[0]!));
  return { run: again, ids: [...ids, ...failed.filter((f) => !covered.has(f.file)).map((f) => f.file)] };
}

const keyOf = (rel: string) => (process.platform === 'win32' ? rel.toLowerCase() : rel);
const norm = (f: string) => f.replace(/\\/g, '/').replace(/^\.\//, '');
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
/** `from './x'`, `import('./x')`, `require('./x')`, `vi.mock('./x')`: só o relativo. */
const IMPORT = /(?:\bfrom|\bimport|\brequire|\bmock|\bimportActual)\s*\(?\s*['"](\.[^'"\r\n]*)['"]/g;

/**
 * Os arquivos do projeto que um teste importa, direta ou indiretamente (só importação relativa, até `IMPORT_DEPTH` níveis e `IMPORT_FILES_MAX` arquivos): se algum é da entrega, o
 * teste a exercita. O próprio teste da entrega também conta. Leitura de cada arquivo uma vez só por chamada de `isolateFailures`.
 */
export function importGraph(dir: string): { reaches: (testFile: string, delivered: string[]) => Promise<string | null> } {
  const specs = new Map<string, string[]>();
  const readSpecs = async (abs: string): Promise<string[]> => {
    const known = specs.get(abs);
    if (known) return known;
    let found: string[] = [];
    if (SOURCE.test(abs)) {
      const stat = await fs.stat(abs).catch(() => null);
      const text = stat && stat.size <= SOURCE_MAX_BYTES ? await fs.readFile(abs, 'utf8').catch(() => '') : '';
      found = [...new Set([...text.matchAll(IMPORT)].map((m) => m[1]!))];
    }
    specs.set(abs, found);
    return found;
  };
  /** `./x` → `x.ts`, `x/index.ts`…; `./x.js` aponta para `x.ts` (importação à moda ESM do TypeScript). */
  const resolveSpec = async (from: string, spec: string): Promise<string | null> => {
    const base = path.resolve(path.dirname(from), spec);
    const ts = base.replace(/\.js$/, '.ts').replace(/\.jsx$/, '.tsx').replace(/\.mjs$/, '.mts');
    for (const cand of [base, ts, ...EXTS.map((e) => base + e), ...EXTS.map((e) => path.join(base, `index${e}`))]) if (await isFile(cand)) return cand;
    return null;
  };
  return {
    async reaches(testFile, delivered) {
      const targets = new Map(delivered.map((f) => [keyOf(norm(f)), norm(f)] as const));
      if (!targets.size) return null;
      const self = targets.get(keyOf(norm(testFile)));
      if (self) return self;
      const seen = new Set([keyOf(norm(testFile))]);
      let layer = [path.join(dir, testFile)];
      for (let depth = 0; depth < IMPORT_DEPTH && layer.length; depth++) {
        const next: string[] = [];
        for (const file of layer) {
          for (const spec of await readSpecs(file)) {
            const abs = await resolveSpec(file, spec);
            const rel = abs && norm(path.relative(dir, abs));
            if (!abs || !rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
            const hit = targets.get(keyOf(rel));
            if (hit) return hit;
            if (seen.has(keyOf(rel)) || seen.size >= IMPORT_FILES_MAX) continue;
            seen.add(keyOf(rel));
            next.push(abs);
          }
        }
        layer = next;
      }
      return null;
    },
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A lista de falhas para o pedido de revisão (vazia sem `failedFiles`): os arquivos com o número de falhas, o que a nova rodada isolada mostrou e o destaque do que falha isolado e toca
 * a entrega. `hasList`: a tarefa tem a lista de arquivos alterados (sem ela não dá para dizer se toca).
 */
export function failureBlock(t: TestRun, hasList: boolean): string {
  const failed = t.failedFiles;
  if (!failed?.length) return '';
  const iso = t.isolated;
  const byFile = new Map((iso?.files ?? []).map((f) => [f.file, f]));
  const total = failed.reduce((n, f) => n + f.failed, 0);
  const order = (f: TestFailedFile) => {
    const r = byFile.get(f.file);
    return r?.status === 'fail' && r.touches ? 0 : r?.status === 'fail' ? 1 : r?.status === 'pass' ? 3 : 2;
  };
  const rows = [...failed].sort((a, b) => order(a) - order(b) || b.failed - a.failed || a.file.localeCompare(b.file));
  const head = [`Arquivos com falha: ${failed.length}${t.files ? ` de ${t.files}` : ''} (${plural(total, 'falha', 'falhas')} no total).`];
  if (iso?.command) head.push(`Nova rodada, uma vez, só dos arquivos que falharam (\`${iso.command}\`, ${Math.round((iso.ms ?? 0) / 1000)} s):`);
  else if (iso?.skipped) head.push(`Nova rodada só desses arquivos não feita: ${iso.skipped}.`);
  const line = (f: TestFailedFile): string => {
    const r = byFile.get(f.file);
    const base = `- \`${f.file}\`: ${plural(f.failed, 'falha', 'falhas')} na suíte`;
    if (!r) return base;
    if (r.status === 'pass') return `${base}; passa isolado (instável na suíte inteira: carga ou ordem; não prova regressão desta entrega)`;
    if (r.status === 'unknown') return `${base}; sem resultado isolado`;
    const again = `${base}; falha também isolado (${r.isolatedFailed})`;
    if (r.touches) return `${again}; ⚠ ${r.touches === f.file ? 'é um arquivo desta entrega' : `importa \`${r.touches}\` (direta ou indiretamente), que é desta entrega`}: confira primeiro`;
    return hasList ? `${again}; não importa arquivo desta entrega (provavelmente anterior a ela)` : `${again}; a tarefa não tem lista de arquivos: não dá para dizer se toca a entrega`;
  };
  const out = [...head, ...rows.slice(0, ROWS_MAX).map(line)];
  if (rows.length > ROWS_MAX) out.push(`- … e mais ${rows.length - ROWS_MAX} ${rows.length - ROWS_MAX === 1 ? 'arquivo' : 'arquivos'}`);
  if (iso?.command) {
    const results = iso.files;
    const fails = results.filter((r) => r.status === 'fail');
    const passes = results.filter((r) => r.status === 'pass').length;
    const rest = results.length - fails.length - passes;
    out.push(
      `Resumo: falham também isolados: ${fails.length} (tocam a entrega: ${fails.filter((r) => r.touches).length}); passam isolados: ${passes}${rest ? `; sem resultado isolado: ${rest}` : ''}. Só o que falha isolado e toca a entrega aponta regressão dela.`,
    );
  }
  return out.join('\n');
}
