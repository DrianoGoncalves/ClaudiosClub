import fs from 'node:fs';

// O laço do vigia (scripts/daemon.ts), sem nada do sistema: quem chama passa como subir, gerar e esperar.
// Regra: código novo só entra pelo botão. Reiniciar (ou Atualizar) no config faz o servidor gravar o pedido antes de
// sair; aí o vigia refaz pacote e cliente. Saída sem pedido é queda: sobe de novo a mesma versão, sem gerar nada
// (só o cliente, se sumiu, porque sem ele não há tela). O vigia não observa arquivos: editar código não reinicia.
// Queda na subida com uma mescla do git com conflito em andamento: não religa; espera a mescla acabar (waitMergeConflict).

export interface SupervisorDeps {
  /** Parada pedida (botão Parar, daily:stop, sinal): sai do laço. */
  shouldStop(): boolean;
  /** O servidor saiu pelo botão Reiniciar/Atualizar? Consome o pedido. */
  takeRestartRequest(): boolean;
  /** Subida completa (a primeira e a do botão): gera o que mudou e devolve os argumentos do servidor. */
  prepare(): Promise<string[]>;
  /** Depois de uma queda: só o indispensável para ter tela, sem trazer código novo. */
  repair(): Promise<void>;
  /** Roda o servidor até ele sair; devolve o código de saída. */
  run(args: string[]): Promise<number | null>;
  log(line: string): void;
  sleep(ms: number): Promise<void>;
  now?(): number;
  /**
   * Mescla do git com conflito em andamento: a frase do motivo, ou null. Consultado só depois de uma queda na subida (mescla com conflito em arquivo
   * que o servidor não usa não impede nada) e, a cada `MERGE_POLL_MS`, enquanto o vigia espera. Nunca deve lançar nem demorar sem fim (git ausente
   * ou lento = null). Enquanto houver, o vigia espera em vez de religar.
   */
  mergeConflict?(): Promise<string | null>;
  /** Guarda (ou apaga, com null) o motivo para a página de início. Chamado antes da linha do log, que é quem regrava o scripts/log.js. */
  reportBlocked?(message: string | null): void;
}

/** De quanto em quanto o vigia confere se a mescla com conflito acabou. */
export const MERGE_POLL_MS = 10_000;

/**
 * Espera a mescla com conflito acabar (resolvida e commitada, ou desfeita), sem religar o servidor: religar não resolve nada e só enche o log. O motivo
 * vai para o log e para a página de início uma vez, e de novo só se mudar (outro número de arquivos). Devolve quando acabou ou quando pediram para parar.
 */
async function waitMergeConflict(d: SupervisorDeps, first: string): Promise<void> {
  let reason = first;
  const report = (message: string | null) => {
    try {
      d.reportBlocked?.(message);
    } catch (err) {
      // o aviso da página é informação: não derruba o vigia
      d.log(`não consegui gravar o aviso da página de início: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  report(reason);
  d.log(`o servidor não sobe: ${reason}`);
  while (!d.shouldStop()) {
    await d.sleep(MERGE_POLL_MS);
    if (d.shouldStop()) return;
    const now = await d.mergeConflict?.().catch(() => reason);
    if (!now) {
      report(null);
      d.log('a mescla com conflito acabou (resolvida ou desfeita); subindo com o código atual');
      return;
    }
    if (now !== reason) {
      reason = now;
      report(reason);
      d.log(`ainda não sobe: ${reason}`);
    }
  }
}

/** Consome um arquivo-sinal (ex.: o pedido de reinício que o servidor grava): existia? */
export function takeFlag(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

export interface StartIO {
  clientChanged(): boolean;
  clientMissing(): boolean;
  buildClient(): void;
  /** Refaz os pacotes que ficaram velhos e diz como subir o servidor. */
  serverArgs(): Promise<string[]>;
}

/** O `prepare` e o `repair` do vigia: a subida completa gera o que mudou; depois de uma queda, só o cliente que falta. */
export function startSteps(io: StartIO): Pick<SupervisorDeps, 'prepare' | 'repair'> {
  return {
    prepare: async () => {
      if (io.clientChanged()) io.buildClient();
      return io.serverArgs();
    },
    repair: async () => {
      if (io.clientMissing()) io.buildClient();
    },
  };
}

/** Caiu antes disto (ms) conta como queda na subida: espera cada vez mais. */
export const QUICK_EXIT_MS = 30_000;
/** Quedas seguidas na subida até o vigia desistir da versão no ar e gerar a do disco (não há conversa a perder). */
export const QUICK_EXITS_BEFORE_REBUILD = 3;

export async function supervise(d: SupervisorDeps): Promise<void> {
  const now = d.now ?? Date.now;
  /** Como o servidor no ar foi subido; null: a próxima subida é completa. */
  let args: string[] | null = null;
  let delay = 5;
  let quickExits = 0;
  while (!d.shouldStop()) {
    if (args) await d.repair();
    else args = await d.prepare();
    const started = now();
    const code = await d.run(args);
    if (d.shouldStop()) break;

    const quick = now() - started < QUICK_EXIT_MS;
    // Caiu logo de novo (porta ocupada, erro na subida): espera cada vez mais, até 1 min.
    delay = quick ? Math.min(delay * 2, 60) : 5;
    // O pedido de reinício tem prioridade (e é consumido sempre); só sem ele, e com queda na subida, vale ver se há mescla pela metade (marcas de conflito
    // no código não deixam o servidor subir).
    const restart = d.takeRestartRequest();
    const conflict = !restart && quick ? await d.mergeConflict?.().catch(() => null) : null;
    if (restart) {
      args = null;
      quickExits = 0;
      d.log(`reinício pedido pelo config; subindo em ${delay} s com o código atual`);
    } else if (conflict) {
      // Espera a mescla acabar e sobe pela subida completa (o código mudou).
      await waitMergeConflict(d, conflict);
      args = null;
      quickExits = 0;
      delay = 5;
      continue;
    } else {
      quickExits = quick ? quickExits + 1 : 0;
      if (quickExits >= QUICK_EXITS_BEFORE_REBUILD) {
        args = null;
        quickExits = 0;
        d.log(`o servidor saiu (código ${code}) ${QUICK_EXITS_BEFORE_REBUILD}x seguidas na subida; religando em ${delay} s com o código atual`);
      } else {
        d.log(`o servidor saiu (código ${code}); religando em ${delay} s com a mesma versão`);
      }
    }
    await d.sleep(delay * 1000);
  }
}
