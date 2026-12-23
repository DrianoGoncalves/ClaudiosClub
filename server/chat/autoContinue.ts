import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { writeAtomic } from '../staff/store';
import type { ExitCause } from './exitCause';
import { resumePlan } from './usageLimit';

// Conversa que bateu no limite de uso da assinatura: espera o limite voltar e manda "continue".
// As pendências ficam em disco (sobrevivem a reiniciar o servidor); um temporizador confere as vencidas.
// O despertador (ver wake.ts) é uma segunda instância desta classe, com arquivo próprio: cada pendência leva o
// `text` a mandar, e as instâncias nunca se apagam uma à outra. A terceira é a retomada do turno que falhou por causa
// passageira (ver turnRetry.ts): só espera o horário e manda o texto; quem decide retomar é o ChatManager.

/** A mensagem que o Claudio’s Club manda sozinho. Sempre esta. */
export const CONTINUE_TEXT = 'continue';

/** Quanto o `send` pode demorar antes de a fila seguir sem ele. O envio não é cancelado: o resultado sai no log quando vier. */
export const SEND_WAIT_MS = 60_000;
/** Conversa ocupada na hora de mandar: tenta de novo daqui a isto. */
export const BUSY_RETRY_MS = 60_000;
/** Quanto a conferência de pausa e de linha de parada pode demorar antes de contar como "não deu para conferir". */
const GATE_WAIT_MS = 15_000;

/** Lançado pelo `send` quando não dá para mandar agora (conversa ocupada): a pendência volta para daqui a `retryInMs`, sem contar como enviada. */
export class SendDeferred extends Error {
  constructor(
    readonly retryInMs: number,
    reason: string,
  ) {
    super(reason);
    this.name = 'SendDeferred';
  }
}

/** O que a retomada de um turno que falhou guarda na pendência (ver turnRetry.ts): a tela mostra a tentativa e o horário. */
export interface RetryInfo {
  /** O turno original: o "continue" automático segue nele, não abre orçamento novo. */
  turnId: string;
  attempt: number;
  max: number;
  /** `transient`: erro passageiro do modelo (até 3 tentativas); `unknown`: o processo caiu sem causa (1 tentativa). */
  kind: 'transient' | 'unknown';
  /** O erro que levou à tentativa (curto, sem segredo). */
  error: string;
  /** Só em `unknown` com causa conhecida: como o processo saiu (código, sinal, stderr sem segredo, duração do turno). `error` a resume. */
  cause?: ExitCause;
}

/** Uma conversa esperando o limite voltar. */
export interface Pending {
  projectId: string;
  sessionId: string;
  /** De quem é a conversa: o "continue" reabre com a ficha dele (sem isso reabriria como conversa avulsa). */
  staffId: string | null;
  /** Quando mandar o "continue" (ms): a volta do limite mais a folga. */
  at: number;
  /** Quando o limite volta (ms), para o aviso na conversa. */
  resetsAt: number;
  /** O que mandar na conversa (despertador). Sem ele, quem manda decide: o "continue" do limite. */
  text?: string;
  /** Motor da conversa (ausente = claude): a trava de consumo confere o uso desse motor, não o do outro. */
  engine?: 'claude' | 'codex';
  /** Só na retomada de turno que falhou (3ª instância): qual tentativa é esta. */
  retry?: RetryInfo;
}

/** Quem tirou a pendência: `resume` = o turno voltou por outro caminho (reinício, ou terminou bem). */
export type CancelBy = 'user' | 'message' | 'staff' | 'fallback' | 'cap' | 'resume';

export type AutoContinueEvent =
  | { type: 'cancelled'; by: CancelBy; pending: Pending }
  /** A opção foi desligada: a pendência saiu sem mandar (todas, de uma vez). */
  | { type: 'dropped'; pending: Pending }
  /** A linha de parada do usuário ainda barra: nova hora. */
  | { type: 'deferred'; pending: Pending }
  /** O projeto pausou: a pendência fica e sai quando a pausa acabar. Sem horário (a pausa não diz quando acaba). */
  | { type: 'held'; pending: Pending; reason: 'paused' }
  | { type: 'sent'; pending: Pending }
  /** Não saiu: o envio falhou, ou (`gaveUp`) o limite estourou vezes demais seguidas e ele desistiu. */
  | { type: 'failed'; pending: Pending; error: string; gaveUp?: true };

export interface AutoContinueOptions {
  /** Onde guardar as pendências (em MYCO_HOME). */
  file: string;
  /** A opção `autoContinue` do config, conferida na hora de agendar e na hora de mandar. */
  enabled: () => Promise<boolean>;
  /**
   * A linha de parada do usuário (5h/7d da conta, orçamento do projeto) barra agora? Devolve onde ela volta. `engine` é o
   * motor da conversa: o uso conferido é o dele (a conta do Codex não é barrada pelo consumo do Claude, nem o contrário).
   */
  /** `kind` diz o motivo no log: `five_hour`/`seven_day` (linha de parada da conta) ou `project_week` (orçamento semanal do projeto). */
  stopHit: (projectId: string, staffId: string | null, engine: 'claude' | 'codex') => Promise<{ resetsAt: string | null; kind?: string } | null>;
  /** Resets (5h/7d) que o app conhece, para reagendar quando a linha de parada barra. */
  knownResets: () => Promise<ReadonlyArray<{ kind: string; resetsAt: string | null }>>;
  /** Manda o "continue" (ou o `text` da pendência) na conversa, acordando-a se estiver fechada. */
  send: (p: Pending) => Promise<void>;
  /**
   * A conversa da pendência deve esperar o projeto ser retomado (ver server/projectPause.ts)? Então ela não sai: fica como está no disco e sai quando o projeto for retomado (o horário já
   * terá passado). Quem responde sabe o modo: em "Pausar" a de card em voo sai (o card segue até aprovar), em "Parar agora" nenhuma. Sem a opção, nenhum projeto é pausado. Erro ao
   * perguntar conta como pausado: espera a próxima conferência.
   */
  paused?: (projectId: string, sessionId: string) => Promise<boolean>;
  now?: () => number;
  /** Entre um "continue" e o seguinte, quando várias vencem juntas. */
  spacingMs?: number;
  /** De quanto em quanto tempo o temporizador confere. */
  tickMs?: number;
  /** Quanto a fila espera um envio antes de seguir sem ele (padrão `SEND_WAIT_MS`). */
  sendWaitMs?: number;
  log?: (line: string) => void;
}

const PendingEntry = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  staffId: z.string().nullable().catch(null),
  at: z.string(),
  resetsAt: z.string(),
  text: z.string().optional(),
  engine: z.enum(['claude', 'codex']).optional().catch(undefined),
  retry: z
    .object({
      turnId: z.string().min(1),
      attempt: z.number().int().min(1),
      max: z.number().int().min(1),
      kind: z.enum(['transient', 'unknown']),
      error: z.string().max(300),
      // `cause` estragada não derruba a retomada inteira: só some.
      cause: z.object({ code: z.number().int().nullable(), signal: z.string().max(20).nullable(), stderr: z.string().max(800), durationMs: z.number().int().min(0).nullable() }).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

export class AutoContinue {
  private readonly items = new Map<string, Pending>();
  private readonly listeners = new Set<(e: AutoContinueEvent) => void>();
  private loading: Promise<void> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private lastSentAt = -Infinity;
  /** Parado (reinício): nada mais sai até o `start` do boot. */
  private halted = false;
  /** Pendências com envio em voo: a conferência não manda de novo enquanto o `send` anterior não acabou. */
  private readonly sending = new Set<string>();
  /** Pendências paradas agora, e por quê (só na memória: a tela não promete horário para elas). */
  private readonly held = new Map<string, 'paused'>();

  constructor(private readonly opts: AutoContinueOptions) {}

  subscribe(listener: (e: AutoContinueEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Liga o temporizador (não segura o processo aberto). */
  start() {
    this.halted = false;
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((err) => this.log(`erro ao conferir: ${err instanceof Error ? err.message : String(err)}`)), this.opts.tickMs ?? 10_000);
    this.timer.unref();
  }

  /**
   * Para o temporizador e não manda mais nada (o reinício: as pendências ficam no disco e voltam no `start` do boot).
   * Um envio já conferido, mas ainda não mandado, também não sai.
   */
  stop() {
    this.halted = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Pendências, da que vence primeiro à última. */
  async list(): Promise<Pending[]> {
    await this.load();
    return [...this.items.values()].sort((a, b) => a.at - b.at).map((p) => ({ ...p }));
  }

  async get(sessionId: string): Promise<Pending | null> {
    await this.load();
    const p = this.items.get(sessionId);
    return p ? { ...p } : null;
  }

  /** A opção deste agendador está ligada agora (a mesma conferida ao agendar e ao mandar). */
  enabled(): Promise<boolean> {
    return this.opts.enabled();
  }

  /** Por que esta pendência está parada agora (ex.: pausa do projeto), ou null. */
  heldOf(sessionId: string): 'paused' | null {
    return this.held.get(sessionId) ?? null;
  }

  /**
   * Esta pendência (o objeto que o `send` recebeu) ainda vale? Falso se foi cancelada, trocada ou solta no meio do envio:
   * quem manda confere de novo logo antes de escrever na conversa.
   */
  current(p: Pending): boolean {
    return !this.halted && this.items.get(p.sessionId) === p;
  }

  /**
   * Agenda o "continue" desta conversa (uma pendência por conversa: a nova substitui a antiga).
   * Com a opção desligada não guarda nada e devolve false.
   */
  async schedule(p: Pending): Promise<boolean> {
    await this.load();
    if (!(await this.opts.enabled())) {
      if (this.items.delete(p.sessionId)) await this.save();
      return false;
    }
    this.items.set(p.sessionId, { ...p });
    this.held.delete(p.sessionId);
    await this.save();
    return true;
  }

  /** Tira a pendência da conversa (botão Cancelar, ou você mandou mensagem). Devolve se havia. */
  async cancel(sessionId: string, by: CancelBy): Promise<boolean> {
    await this.load();
    const p = this.items.get(sessionId);
    if (!p) return false;
    this.items.delete(sessionId);
    this.held.delete(sessionId);
    await this.save();
    this.emit({ type: 'cancelled', by, pending: p });
    return true;
  }

  /**
   * Desiste do "continue" desta conversa (estourou o limite vezes demais seguidas): tira a pendência, se houver,
   * e avisa com `failed` (quem ouve entrega a tarefa como se o "continue" não existisse). Com a opção desligada
   * não havia nada prometido: devolve false e não avisa.
   */
  async giveUp(p: Pending, error: string): Promise<boolean> {
    await this.load();
    if (!(await this.opts.enabled())) return false;
    if (this.items.delete(p.sessionId)) await this.save();
    this.emit({ type: 'failed', pending: p, error, gaveUp: true });
    return true;
  }

  /**
   * Confere as vencidas e manda no máximo um "continue" por vez (com `spacingMs` entre eles). Opção
   * desligada: solta todas as pendências na hora (`dropped`), vencidas ou não. Linha de parada ainda
   * barrando: reagenda, sem mandar. Projeto pausado (`paused`): a pendência espera, sem mudar (a de card em voo, em "Pausar", sai).
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.load();
      if (!this.items.size) return;
      const now = () => this.opts.now?.() ?? Date.now();
      if (!(await this.opts.enabled())) {
        const all = [...this.items.values()].sort((a, b) => a.at - b.at);
        this.items.clear();
        this.held.clear();
        await this.save();
        for (const p of all) this.emit({ type: 'dropped', pending: p });
        return;
      }
      if (now() - this.lastSentAt < (this.opts.spacingMs ?? 20_000)) return;
      const due = [...this.items.values()].filter((p) => p.at <= now() && !this.sending.has(p.sessionId)).sort((a, b) => a.at - b.at);
      for (const p of due) {
        // Cancelada enquanto conferia: não manda.
        if (this.items.get(p.sessionId) !== p) continue;
        // Projeto pausado: nada sai, e nada é solto nem reagendado (as outras pendências, de outros projetos, seguem). Fica parada, sem horário.
        if (await this.paused(p)) {
          this.hold(p);
          continue;
        }
        if (this.items.get(p.sessionId) !== p) continue;
        this.unhold(p);
        // Sem conseguir conferir a linha de parada, não arrisca: espera mais um pouco.
        // Erro ao conferir conta como barrado (não arrisca): reagenda pelo padrão e o motivo no log diz que não deu para conferir.
        const stop = await within(this.opts.stopHit(p.projectId, p.staffId, p.engine ?? 'claude'), GATE_WAIT_MS, 'linha de parada').catch((err) => {
          this.log(`${p.sessionId}: não deu para conferir a linha de parada: ${errorText(err)}`);
          return { resetsAt: null, kind: 'erro' };
        });
        if (this.items.get(p.sessionId) !== p) continue;
        if (stop) {
          const reset = stop.resetsAt ? Date.parse(stop.resetsAt) : NaN;
          const plan = resumePlan({ resetsAt: Number.isFinite(reset) ? reset : null, window: null }, await this.opts.knownResets(), now());
          const next = { ...p, at: plan.at, resetsAt: plan.resetsAt };
          this.items.set(p.sessionId, next);
          await this.save();
          this.log(`${p.sessionId}: reagendado: ${stopLabel(stop.kind)} barra até ${stop.resetsAt ?? 'sem hora'}; próxima tentativa ${iso(plan.at)}`);
          this.emit({ type: 'deferred', pending: next });
          continue;
        }
        if (this.halted) return;
        this.lastSentAt = now();
        // Quem espera o envio é esta conferência, por no máximo `sendWaitMs`: passou disso, a fila segue com as outras e o resultado sai no log.
        if (!(await waitUpTo(this.dispatch(p), this.opts.sendWaitMs ?? SEND_WAIT_MS))) {
          this.log(`${p.sessionId}: envio sem resposta; a fila segue com as outras, o resultado sai aqui quando vier`);
        }
        return;
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Manda uma pendência e registra o resultado (enviado, reagendado ou desistiu). Não lança: quem espera por ele não decide nada. */
  private async dispatch(p: Pending): Promise<void> {
    const sid = p.sessionId;
    this.sending.add(sid);
    let failure: { err: unknown } | null = null;
    // Manda primeiro e só depois tira do disco: se o servidor cair entre os dois passos, o "continue" pode
    // sair de novo na volta (aceitável); perder a pendência deixaria a tarefa presa em "fazendo".
    try {
      await this.opts.send(p);
    } catch (err) {
      failure = { err };
    } finally {
      this.sending.delete(sid);
    }
    // Durante o envio, mensagem sua (ou outro estouro) já tirou ou trocou a pendência, e quem fez isso já avisou: não apaga de novo.
    const current = this.items.get(sid) === p;
    // Reiniciando (`stop`): o envio que falhou porque o servidor está saindo não perde a pendência; ela volta no boot.
    if (failure && this.halted) return;
    if (failure?.err instanceof SendDeferred) {
      if (!current) return this.log(`${sid}: não enviado: a pendência saiu antes`);
      const next = { ...p, at: this.now() + failure.err.retryInMs };
      this.items.set(sid, next);
      await this.save();
      this.log(`${sid}: reagendado: ${failure.err.message}; próxima tentativa ${iso(next.at)}`);
      this.emit({ type: 'deferred', pending: next });
      return;
    }
    if (!failure) {
      if (!current) return this.log(`${sid}: enviado (a pendência já tinha saído)`);
      this.log(`${sid}: enviado`);
      this.items.delete(sid);
      await this.save();
      this.emit({ type: 'sent', pending: p });
      return;
    }
    const error = errorText(failure.err);
    if (!current) return this.log(`${sid}: não enviado: a pendência saiu antes (${error})`);
    this.log(`${sid}: desistiu: não consegui mandar (${error})`);
    this.items.delete(sid);
    await this.save();
    this.emit({ type: 'failed', pending: p, error });
  }

  /** O projeto da pendência está pausado? Erro ou demora ao perguntar conta como pausado: espera a próxima conferência. */
  private async paused(p: Pending): Promise<boolean> {
    if (!this.opts.paused) return false;
    return within(this.opts.paused(p.projectId, p.sessionId), GATE_WAIT_MS, 'pausa').catch((err) => {
      this.log(`${p.sessionId}: não deu para conferir a pausa (${errorText(err)}); tenta de novo na próxima conferência`);
      return true;
    });
  }

  private hold(p: Pending) {
    if (this.held.has(p.sessionId)) return;
    this.held.set(p.sessionId, 'paused');
    this.log(`${p.sessionId}: pausado: o projeto está em pausa; não sai até ela acabar (sem horário)`);
    this.emit({ type: 'held', pending: p, reason: 'paused' });
  }

  private unhold(p: Pending) {
    if (this.held.delete(p.sessionId)) this.log(`${p.sessionId}: a pausa acabou; sai na próxima conferência`);
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  // ---- disco ----

  private load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.opts.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // ainda não há pendência guardada
      return this.quarantine(`não consegui ler: ${err instanceof Error ? err.message : String(err)}`);
    }
    let list: unknown;
    try {
      list = (JSON.parse(raw.replace(/^\uFEFF/, '')) as { pending?: unknown } | null)?.pending;
      if (!Array.isArray(list)) throw new Error('falta a lista "pending"');
    } catch (err) {
      return this.quarantine(`arquivo estragado: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Entrada por entrada: uma estragada não leva as outras.
    for (const [i, item] of list.entries()) {
      const e = PendingEntry.safeParse(item);
      const at = e.success ? Date.parse(e.data.at) : NaN;
      const resetsAt = e.success ? Date.parse(e.data.resetsAt) : NaN;
      if (!e.success || !Number.isFinite(at) || !Number.isFinite(resetsAt)) {
        this.log(`entrada ${i + 1} de ${this.opts.file} inválida, ignorada: ${JSON.stringify(item)?.slice(0, 200)}`);
        continue;
      }
      // O que já está na memória (agendado antes de ler) vale mais que o arquivo.
      if (!this.items.has(e.data.sessionId)) {
        this.items.set(e.data.sessionId, {
          projectId: e.data.projectId,
          sessionId: e.data.sessionId,
          staffId: e.data.staffId,
          at,
          resetsAt,
          ...(e.data.text !== undefined && { text: e.data.text }),
          ...(e.data.engine !== undefined && { engine: e.data.engine }),
          ...(e.data.retry !== undefined && { retry: e.data.retry }),
        });
      }
    }
  }

  /**
   * Sessões com pendência (memória + arquivo), para a exclusão da retenção. Sem quarentena: arquivo que existe e não lê, JSON
   * ruim ou entrada estragada LANÇAM (a varredura aborta em vez de apagar sem saber quem tem despertador).
   */
  async sessionIdsStrict(): Promise<string[]> {
    const ids = new Set(this.items.keys());
    let raw: string;
    try {
      raw = await fs.readFile(this.opts.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [...ids];
      throw err;
    }
    const list = (JSON.parse(raw.replace(/^﻿/, '')) as { pending?: unknown } | null)?.pending;
    if (!Array.isArray(list)) throw new Error(`${this.opts.file}: falta a lista "pending"`);
    for (const item of list) {
      const e = PendingEntry.safeParse(item);
      if (!e.success) throw new Error(`${this.opts.file}: entrada de pendência estragada`);
      ids.add(e.data.sessionId);
    }
    return [...ids];
  }

  /** Arquivo que não dá para ler: guarda como `.bad` (não é sobrescrito na próxima gravação) e segue vazio. */
  private async quarantine(why: string): Promise<void> {
    const bad = `${this.opts.file}.bad`;
    try {
      await fs.rename(this.opts.file, bad);
      this.log(`${this.opts.file}: ${why}; guardado em ${bad}, seguindo sem pendências antigas`);
    } catch (err) {
      this.log(`${this.opts.file}: ${why}; não consegui guardar como .bad (${err instanceof Error ? err.message : String(err)}), seguindo sem pendências antigas`);
    }
  }

  /** Gravações em fila: duas seguidas não se atropelam. */
  private save(): Promise<void> {
    const body = {
      pending: [...this.items.values()].map((p) => ({
        projectId: p.projectId,
        sessionId: p.sessionId,
        staffId: p.staffId,
        at: new Date(p.at).toISOString(),
        resetsAt: new Date(p.resetsAt).toISOString(),
        ...(p.text !== undefined && { text: p.text }),
        ...(p.engine !== undefined && { engine: p.engine }),
        ...(p.retry !== undefined && { retry: p.retry }),
      })),
    };
    this.saving = this.saving.then(() => writeAtomic(this.opts.file, JSON.stringify(body, null, 2) + '\n')).catch((err) => this.log(`não consegui gravar as pendências: ${err instanceof Error ? err.message : String(err)}`));
    return this.saving;
  }

  private emit(e: AutoContinueEvent) {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        this.log(`erro ao avisar: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private log(line: string) {
    (this.opts.log ?? ((l: string) => console.log(`[continuar] ${l}`)))(line);
  }
}

/** Espera `p` por no máximo `ms`; passou disso, rejeita (a conferência não trava a fila). */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: sem resposta em ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Espera `p` por no máximo `ms`: devolve se acabou a tempo. Não rejeita. */
function waitUpTo(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([p.then(() => true), late]).finally(() => clearTimeout(timer));
}

/** O motivo da linha de parada no log: a conta, o orçamento do projeto, ou que não deu para conferir. */
function stopLabel(kind: string | undefined): string {
  if (kind === 'project_week') return 'orçamento semanal do projeto';
  if (kind === 'erro') return 'não deu para conferir a linha de parada';
  if (kind === 'five_hour' || kind === 'seven_day') return 'linha de parada da conta';
  return 'linha de parada';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
