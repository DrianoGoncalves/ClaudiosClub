import { useEffect, useState } from 'react';
import { api } from '../api';
import { pollVisible } from '../usePoll';
import type { MeterResponse } from './meterRules';

// Lê o medidor de minutos do GitHub Actions (ver server/actionsMeter.ts). O servidor só devolve o estado guardado (nunca vai ao GitHub por causa desta leitura), então reler
// é barato: o selo relê de 5 em 5 min com a aba visível; a tela de autorização (Configurações) pede mais curto enquanto espera o dono confirmar no GitHub.

export const METER_POLL_MS = 5 * 60_000;
export const METER_AUTH_POLL_MS = 3_000;

/** `undefined` = ainda lendo; `null` = servidor sem a rota (anterior ao medidor) ou erro de leitura: nada a mostrar. */
export function useActionsMeter(pollMs: number = METER_POLL_MS): MeterResponse | null | undefined {
  const [view, setView] = useState<MeterResponse | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    const run = () => {
      api.actionsMeter().then(
        (v) => alive && setView(v),
        // Falha passageira não apaga o que já se leu.
        () => alive && setView((prev) => prev ?? null),
      );
    };
    run();
    const stop = pollVisible(run, pollMs);
    return () => {
      alive = false;
      stop();
    };
  }, [pollMs]);
  return view;
}
