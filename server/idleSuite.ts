import type { TestRun } from '../shared/model';
import { readBaseline, recordSuite, suiteKey, type BaselineStore } from './proofBaseline';

// A suíte inteira com o Club ocioso: atualiza a memória das provas (proof-baseline.json, ver proofBaseline.ts) para a entrega e a mescla acharem "já falhava na base" sem rodar a base.
// Só roda quando nada mais roda: nenhuma tarefa em Fazendo, nenhuma prova esperando ou rodando, nenhuma mescla, e há `IDLE_QUIET_MS` sem atividade. No máximo uma vez por HEAD do principal e uma vez a cada
// `IDLE_EVERY_MS` por projeto. Entra na fila pesada da máquina como qualquer suíte (`runTests`) e com prioridade baixa (ver `spawnTests`). Atividade nova (prova, mescla, tarefa em Fazendo) mata a rodada e nada
// é gravado. Quem decide o que é atividade: as provas e a mescla avisam na hora (`markBusy`); a tarefa em Fazendo, o tick do quadro (uma vez por rodada, com o quadro que ele já leu).
// Opt-out por projeto: `"idleSuite": false` em `.myco/proofs.json`. Projeto com CI do GitHub não roda por padrão (a suíte fica no CI); `"idleSuite": true` liga mesmo assim.

/** Sem atividade há pelo menos isto para a suíte ociosa começar. */
export const IDLE_QUIET_MS = 10 * 60_000;
/** No máximo uma suíte ociosa por projeto neste intervalo (vale também a suíte completa gravada por outra via, ex.: a mescla). */
export const IDLE_EVERY_MS = 6 * 60 * 60_000;

export interface IdleSuiteDeps {
  /** A suíte na fila pesada, com prioridade baixa e o `signal` que a mata (ver `runTests`). */
  runTests: (dir: string, command: string, signal: AbortSignal) => Promise<TestRun>;
  detectTest: (dir: string) => Promise<string | null>;
  hasGithubCi: (dir: string) => Promise<boolean>;
  /** O `.myco/proofs.json`; null = inválido (aí não roda). */
  readConfig: (dir: string) => Promise<{ idleSuite?: boolean; tests?: string | false } | null>;
  /** O HEAD do principal (sha inteiro); vazio = sem git. */
  head: (dir: string) => Promise<string>;
  /** O checkout principal sem mudança fora do commit (fora `.myco/`); erro = false. */
  clean: (dir: string) => Promise<boolean>;
  /** Alguém segura a fila pesada da máquina agora (o terminal de um funcionário, outra validação). */
  heavyBusy: () => Promise<boolean>;
  readBaseline?: (dir: string) => Promise<BaselineStore>;
  recordSuite?: (dir: string, sha: string, run: TestRun) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export type IdleVerdict =
  | { started: true; done: Promise<void> }
  | { started: false; why: 'off' | 'running' | 'busy' | 'recent' | 'interval' | 'config' | 'opt-out' | 'no-tests' | 'ci' | 'no-git' | 'done-head' | 'dirty' | 'heavy' };

export class IdleSuite {
  private deps: IdleSuiteDeps | null;
  private lastActivity: number;
  private busy = 0;
  private current: { ctrl: AbortController; dir: string } | null = null;
  /** A última rodada que terminou (passou, falhou ou estourou o tempo) por projeto: a morta por atividade não conta. */
  private readonly tried = new Map<string, { sha: string; at: number }>();

  constructor(deps: IdleSuiteDeps | null = null) {
    this.deps = deps;
    this.lastActivity = this.now();
  }

  /** Liga (o servidor, no boot). Sem isto não roda nada: os testes do quadro não abrem suíte de verdade. */
  enable(deps: IdleSuiteDeps): void {
    this.deps = deps;
  }

  private now(): number {
    return this.deps?.now?.() ?? Date.now();
  }

  /** Atividade agora: zera o tempo ocioso e mata a rodada ociosa em andamento. */
  activity(): void {
    this.lastActivity = Math.max(this.lastActivity, this.now());
    if (this.current && !this.current.ctrl.signal.aborted) {
      this.deps?.log?.(`[suíte ociosa] atividade nova: a rodada de ${this.current.dir} foi encerrada e nada foi gravado`);
      this.current.ctrl.abort();
    }
  }

  /** Começa um trabalho que barra a suíte ociosa (prova, mescla); devolve o fim dele (chamar mais de uma vez não faz mal). */
  markBusy(): () => void {
    this.busy++;
    this.activity();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.busy--;
      this.activity();
    };
  }

  running(): boolean {
    return !!this.current;
  }

  /**
   * Confere se a suíte ociosa pode rodar em `dir` e, se pode, a começa em segundo plano (`done` é o fim dela). Do mais barato ao mais caro; o quadro não é lido aqui (o tick já diz se há tarefa em Fazendo).
   */
  async consider(dir: string): Promise<IdleVerdict> {
    const d = this.deps;
    const no = (why: Extract<IdleVerdict, { started: false }>['why']): IdleVerdict => ({ started: false, why });
    if (!d) return no('off');
    if (this.current) return no('running');
    if (this.busy > 0) return no('busy');
    const now = this.now();
    if (now - this.lastActivity < IDLE_QUIET_MS) return no('recent');
    const last = this.tried.get(dir);
    if (last && now - last.at < IDLE_EVERY_MS) return no('interval');
    const cfg = await d.readConfig(dir).catch(() => null);
    if (!cfg) return no('config');
    if (cfg.idleSuite === false) return no('opt-out');
    if (cfg.tests === false) return no('no-tests');
    const command = await d.detectTest(dir).catch(() => null);
    if (!command) return no('no-tests');
    if (cfg.idleSuite !== true && (await d.hasGithubCi(dir).catch(() => true))) return no('ci');
    const head = await d.head(dir).catch(() => '');
    if (!head) return no('no-git');
    if (last?.sha === head) return no('done-head');
    const store = await (d.readBaseline ?? readBaseline)(dir).catch(() => ({}) as BaselineStore);
    if (store[suiteKey(head)]) return no('done-head');
    const latest = Object.entries(store).reduce((max, [k, e]) => (k.startsWith('suite:') ? Math.max(max, Date.parse(e.at) || 0) : max), 0);
    if (now - latest < IDLE_EVERY_MS) return no('interval');
    if (!(await d.clean(dir).catch(() => false))) return no('dirty');
    if (await d.heavyBusy().catch(() => true)) return no('heavy');
    // Entre as leituras acima algo pode ter começado.
    if (this.current || this.busy > 0 || this.lastActivity > now) return no('busy');
    return { started: true, done: this.run(dir, command, head) };
  }

  private async run(dir: string, command: string, head: string): Promise<void> {
    const d = this.deps!;
    const ctrl = new AbortController();
    const started = this.now();
    this.current = { ctrl, dir };
    d.log?.(`[suíte ociosa] ${command} em ${dir} (HEAD ${head.slice(0, 10)}), prioridade baixa`);
    try {
      const run = await d.runTests(dir, command, ctrl.signal);
      if (ctrl.signal.aborted || run.aborted) return;
      this.tried.set(dir, { sha: head, at: this.now() });
      // Atividade que não chegou a matar a rodada, o principal que andou ou ficou sujo: a árvore testada pode não ser a do commit.
      if (this.lastActivity > started || (await d.head(dir).catch(() => '')) !== head || !(await d.clean(dir).catch(() => false))) return;
      await (d.recordSuite ?? recordSuite)(dir, head, run);
      d.log?.(`[suíte ociosa] ${dir}: ${run.ok ? 'passou' : run.timedOut ? 'tempo esgotado (não gravada)' : `${run.failureIds?.length ?? 0} falha(s) gravada(s) na memória das provas`}`);
    } catch {
      // Desistiu da fila (abortada esperando a vez) ou a gravação falhou: a memória é só ganho de tempo.
    } finally {
      if (this.current?.ctrl === ctrl) this.current = null;
    }
  }
}

/** A do servidor (ligada no boot, ver index.ts). As provas e a mescla avisam por `markBusy`; o tick, por `activity` e `consider`. */
export const idleSuite = new IdleSuite();
