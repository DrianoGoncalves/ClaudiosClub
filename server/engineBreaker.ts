// Disjuntor de login por motor (Claude e Codex, cada um com o seu). Todas as conversas de um motor usam o mesmo login do dono: quando ele cai, toda tarefa
// que a fila começa falha igual e libera a vaga para a seguinte (a cascata de 06/12 e 07/12, que esvaziou a fila). No primeiro erro de login o motor fica
// "sem login" (só em memória: reiniciar o servidor fecha, e o `recheck` do boot reabre se ainda houver tarefa parada por login). Enquanto isso a fila não
// começa nem retoma tarefa nele (ver `gate`, lido por `TaskService.takeNextFrom` e `queueState`). Uma sonda pergunta à CLI se o login voltou, com backoff
// exponencial e jitter. A CLI pode dizer "logado" com a assinatura bloqueada, então a sonda boa só meia-abre: UMA tarefa parada por login volta (o teste).
// Se um turno do motor passa do ponto do login, fecha e as demais voltam pela fila; se dá erro de login de novo, reabre no degrau seguinte.

export type BreakerEngine = 'claude' | 'codex';

/** A tarefa que serve de teste na meia-abertura. */
export interface TrialRef {
  projectId: string;
  taskId: string;
}

export interface EngineBreakerOptions {
  /** O login do motor parece ok? (Claude: `claude auth status`; Codex: `codex login status`, ambos sem cache.) Erro conta como "não". */
  probe: (engine: BreakerEngine) => Promise<boolean>;
  /**
   * Escolhe UMA tarefa parada por login neste motor e a devolve à fila (o mesmo caminho do "A fazer"). Null: nenhuma. `mark` vem antes de a fila ser acordada:
   * a trava (`gate`) já deixa a tarefa de teste passar quando a fila a olhar.
   */
  resumeOne: (engine: BreakerEngine, mark: (ref: TrialRef) => void) => Promise<TrialRef | null>;
  /** Devolve à fila todas as tarefas paradas por login neste motor (a fila as começa uma por pessoa). */
  resumeAll: (engine: BreakerEngine) => Promise<number>;
  /** A tarefa de teste já está trabalhando (fazendo ou planejando)? Usado quando o turno dela demora: rodando há `TRIAL_PASS_MS`, passou do login. */
  trialRunning?: (ref: TrialRef) => Promise<boolean>;
  now?: () => number;
  random?: () => number;
  log?: (line: string) => void;
  /** Os testes trocam o relógio. Devolve como cancelar. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

/** Degraus da sonda: 1, 2, 4, 8 min… até 15 min, com ±20%. */
export const PROBE_BASE_MS = 60_000;
export const PROBE_MAX_MS = 15 * 60_000;
export const PROBE_JITTER = 0.2;
/** A tarefa de teste rodando há este tempo sem erro de login: o login passou (o erro de login vem nos primeiros segundos do turno). */
export const TRIAL_PASS_MS = 3 * 60_000;

const NAME: Record<BreakerEngine, string> = { claude: 'Claude', codex: 'Codex' };

interface Down {
  phase: 'open' | 'half-open';
  since: number;
  reason: string;
  step: number;
  nextProbeAt: number;
  trial: TrialRef | null;
  trialAt: number | null;
  cancel: (() => void) | null;
  probing: boolean;
}

/** A espera antes da sonda do degrau `step` (1, 2, 3…). `rand` devolve 0–1. */
export function probeDelayMs(step: number, rand: () => number = Math.random): number {
  const base = Math.min(PROBE_BASE_MS * 2 ** Math.max(step - 1, 0), PROBE_MAX_MS);
  return Math.round(base * (1 + (rand() * 2 - 1) * PROBE_JITTER));
}

/** O motivo legível da trava, para a fila e o log. */
export const breakerReason = (engine: BreakerEngine): string => `login do ${NAME[engine]} caiu: aguardando o login voltar`;

export class EngineBreaker {
  private readonly down = new Map<BreakerEngine, Down>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (line: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;

  constructor(private readonly opts: EngineBreakerOptions) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.log = opts.log ?? ((line) => console.log(`[login] ${line}`));
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return () => clearTimeout(t);
      });
  }

  /** O motor está sem login? Com `taskId`, a tarefa de teste da meia-abertura passa. Null: livre. */
  gate(engine: BreakerEngine, taskId?: string): { since: string; reason: string } | null {
    const d = this.down.get(engine);
    if (!d) return null;
    if (d.phase === 'half-open' && taskId && d.trial?.taskId === taskId) return null;
    return { since: new Date(d.since).toISOString(), reason: breakerReason(engine) };
  }

  /** Para a tela e os testes: o estado do motor (null: com login). */
  state(engine: BreakerEngine): { phase: 'open' | 'half-open'; since: number; reason: string; step: number; nextProbeAt: number; trial: TrialRef | null } | null {
    const d = this.down.get(engine);
    return d ? { phase: d.phase, since: d.since, reason: d.reason, step: d.step, nextProbeAt: d.nextProbeAt, trial: d.trial } : null;
  }

  /**
   * Um turno do motor terminou. `auth`: erro de login (abre; na meia-abertura, reabre no degrau seguinte). `pass`: terminou bem ou com erro que não é de login
   * (passou do ponto do login): na meia-abertura fecha. Aberto (sem teste), um turno bom não fecha: pode ser um turno antigo que já tinha passado do login.
   */
  turnEnded(engine: BreakerEngine, verdict: 'auth' | 'pass', error = ''): void {
    const d = this.down.get(engine);
    if (verdict === 'pass') {
      if (d?.phase === 'half-open') this.close(engine, 'um turno passou do login');
      return;
    }
    if (!d) return this.open(engine, error, 1);
    if (d.phase === 'half-open') {
      d.cancel?.();
      this.down.delete(engine);
      this.open(engine, error, d.step + 1, d.since);
    }
  }

  /** Boot (ou quem souber que há tarefa parada por login com o motor fechado): abre e sonda já, para elas voltarem quando o login estiver ok. */
  recheck(engine: BreakerEngine, reason: string): void {
    if (this.down.has(engine)) return;
    this.open(engine, reason, 0);
  }

  /** Desliga os relógios (fim do servidor, testes). */
  stop(): void {
    for (const d of this.down.values()) d.cancel?.();
  }

  private open(engine: BreakerEngine, reason: string, step: number, since = this.now()): void {
    const wait = step === 0 ? 0 : probeDelayMs(step, this.random);
    const d: Down = { phase: 'open', since, reason: reason.replace(/\s+/g, ' ').slice(0, 160), step: Math.max(step, 1), nextProbeAt: this.now() + wait, trial: null, trialAt: null, cancel: null, probing: false };
    this.down.set(engine, d);
    d.cancel = this.setTimer(() => void this.probe(engine), wait);
    this.log(`${NAME[engine]}: disjuntor ${step > 1 ? 'reabriu' : 'abriu'} (${d.reason || 'erro de login'}); a fila não começa tarefa no ${NAME[engine]}; sonda em ${Math.round(wait / 1000)} s`);
  }

  /** A sonda do motor aberto: sem login, próximo degrau; com login, meia-abre e devolve UMA tarefa à fila (sem nenhuma, fecha). */
  async probe(engine: BreakerEngine): Promise<void> {
    const d = this.down.get(engine);
    if (!d || d.phase !== 'open' || d.probing) return;
    d.probing = true;
    const ok = await this.opts.probe(engine).catch(() => false);
    d.probing = false;
    if (this.down.get(engine) !== d || d.phase !== 'open') return;
    if (!ok) {
      d.step += 1;
      const wait = probeDelayMs(d.step, this.random);
      d.nextProbeAt = this.now() + wait;
      d.cancel = this.setTimer(() => void this.probe(engine), wait);
      this.log(`${NAME[engine]}: sonda: ainda sem login; próxima em ${Math.round(wait / 1000)} s`);
      return;
    }
    d.phase = 'half-open';
    this.log(`${NAME[engine]}: sonda: login ok; meia-abertura (uma tarefa de teste)`);
    const mark = (ref: TrialRef) => {
      d.trial = ref;
      d.trialAt = this.now();
    };
    const trial = await this.opts.resumeOne(engine, mark).catch(() => null);
    if (this.down.get(engine) !== d || d.phase !== 'half-open') return;
    if (!trial && !d.trial) return this.close(engine, 'nenhuma tarefa parada por login para testar');
    if (trial && !d.trial) mark(trial);
    this.log(`${NAME[engine]}: tarefa de teste ${d.trial!.taskId} voltou à fila`);
    d.cancel = this.setTimer(() => void this.checkTrial(engine, d), TRIAL_PASS_MS);
  }

  /** A tarefa de teste não deu veredito em `TRIAL_PASS_MS`: trabalhando, passou do login; senão (esperando a vez), espera mais um período. */
  private async checkTrial(engine: BreakerEngine, d: Down): Promise<void> {
    if (this.down.get(engine) !== d || d.phase !== 'half-open' || !d.trial) return;
    const running = await (this.opts.trialRunning?.(d.trial) ?? Promise.resolve(false)).catch(() => false);
    if (this.down.get(engine) !== d || d.phase !== 'half-open') return;
    if (running) return this.close(engine, 'a tarefa de teste segue trabalhando');
    d.cancel = this.setTimer(() => void this.checkTrial(engine, d), TRIAL_PASS_MS);
  }

  private close(engine: BreakerEngine, why: string): void {
    const d = this.down.get(engine);
    if (!d) return;
    d.cancel?.();
    this.down.delete(engine);
    this.log(`${NAME[engine]}: disjuntor fechou (${why}); as tarefas paradas por login voltam pela fila`);
    void this.opts.resumeAll(engine).catch((err) => this.log(`${NAME[engine]}: retomada das paradas por login falhou: ${err instanceof Error ? err.message : String(err)}`));
  }
}
