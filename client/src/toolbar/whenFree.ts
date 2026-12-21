import { useEffect, useState } from 'react';
import type { UpdateCommit, WhenFreeState, WhenFreeWaiting } from '../../../shared/model';
import { api } from '../api';
import { pollVisible } from '../usePoll';

// Estado de "Reiniciar/Atualizar quando todos ficarem livres" na tela: uma cópia só para a faixa do topo e para quem pede
// (avisos de Reiniciar/Atualizar). O servidor guarda tudo na memória (GET /api/server/when-free), então ler é barato.
// Espera em curso: relê a cada 3 s (o mesmo ritmo do servidor); sem espera: a cada 30 s, para pegar o aviso do automático.

/** O prazo padrão da espera manual (server/applyWhenFree.ts, WHEN_FREE_DEFAULT_MINUTES). Só para o texto da escolha. */
export const WHEN_FREE_DEFAULT_MINUTES = 30;

let current: WhenFreeState | null = null;
const listeners = new Set<(s: WhenFreeState | null) => void>();

/** Troca o estado e avisa quem escuta (a resposta de um pedido já vale: não espera o polling). */
export function setWhenFreeState(next: WhenFreeState | null): void {
  current = next;
  for (const fn of listeners) fn(next);
}

export async function refreshWhenFree(): Promise<void> {
  try {
    setWhenFreeState(await api.whenFree());
  } catch {
    // Servidor fora ou antigo (sem a rota): a faixa só não aparece.
  }
}

export function useWhenFree(): WhenFreeState | null {
  const [state, setState] = useState<WhenFreeState | null>(current);
  useEffect(() => {
    listeners.add(setState);
    void refreshWhenFree();
    let slow = 0;
    const stop = pollVisible(() => {
      // Sem espera em curso, só uma em cada dez voltas (30 s).
      if (current?.waiting || ++slow % 10 === 0) void refreshWhenFree();
    }, 3000);
    return () => {
      listeners.delete(setState);
      stop();
    };
  }, []);
  return state;
}

/**
 * A vigia de recarga está ligada? Liga quando há espera em curso ou quando surge um "atualização feita" posterior ao carregamento desta página
 * (o servidor novo já respondeu sem espera, ou o automático cabe entre duas leituras). Uma vez ligada, só desliga recarregando: o servidor novo
 * responde `waiting: null` e não pode apagar a vigia antes de a tela ler o novo `startedAt`.
 */
export function nextReloadArmed(armed: boolean, seen: { waiting: boolean; doneAt: string | null }, pageLoadedMs: number): boolean {
  if (armed || seen.waiting) return true;
  const at = seen.doneAt ? Date.parse(seen.doneAt) : NaN;
  return Number.isFinite(at) && at > pageLoadedMs;
}

/**
 * Recarregar a página? Só quando o servidor que responde agora (`current`) não é o que serviu esta página (`baseline`): o startedAt mudou.
 * Sem um dos dois (servidor fora ou ainda sem leitura) não recarrega; `alreadyReloaded` evita recarregar duas vezes na mesma página.
 */
export function shouldReload(baseline: string | null, current: string | null, alreadyReloaded = false): boolean {
  return !alreadyReloaded && !!baseline && !!current && baseline !== current;
}

/** Quantos ainda impedem (conversas em turno, em segundo plano, pedidos e operações do Club). */
export function leftCount(left: WhenFreeWaiting['left']): number {
  return left.busy + left.background + left.inFlight + left.operations.length;
}

/** "12:05" ou "0:42": o tempo até o prazo; 0:00 quando já passou. */
export function formatRemaining(deadline: string, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((Date.parse(deadline) - nowMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// A atualização aplicada pelo "Atualizar" imediato não passa pelo aviso do servidor (o servidor só guarda a de quem esperou): a tela
// guarda a versão antes de recarregar e mostra o mesmo aviso até o dono ver.
const LOCAL_KEY = 'myco-update-done';
export interface LocalUpdateDone {
  from: string;
  to: string;
  at: string;
  notes: string | null;
  commits: UpdateCommit[];
}

export function rememberUpdateDone(done: LocalUpdateDone): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(done));
  } catch {
    // sem armazenamento: o aviso só não volta depois do recarregamento.
  }
}

export function readUpdateDone(): LocalUpdateDone | null {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    return raw ? (JSON.parse(raw) as LocalUpdateDone) : null;
  } catch {
    return null;
  }
}

export function clearUpdateDone(): void {
  try {
    localStorage.removeItem(LOCAL_KEY);
  } catch {
    // idem
  }
}
