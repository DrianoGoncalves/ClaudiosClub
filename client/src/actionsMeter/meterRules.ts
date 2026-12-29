// Regras puras do medidor de minutos do GitHub Actions na tela (o servidor está em server/actionsMeter.ts).

/** O que `GET /api/actions-meter` devolve (espelho de `MeterView` do servidor; o client não importa de server/). */
export type MeterView =
  | { state: 'desligado' }
  | { state: 'falta-autorizar'; command: string; code: string | null; url: string | null }
  | { state: 'ok'; percent: number | null; used: number | null; included: number | null; unit: 'min' | 'USD' | null; note: string | null; readAt: string | null }
  | { state: 'sem-permissao'; reason: string }
  | { state: 'erro'; reason: string };

/** A resposta inteira da rota: o estado e os projetos de repositório privado (o selo só aparece neles). */
export type MeterResponse = MeterView & { privateProjectIds: string[] };

/** A partir daqui o selo pede atenção (75%) e vira alerta (90%). */
export const METER_ATTENTION = 75;
export const METER_ALERT = 90;

export type MeterLevel = 'normal' | 'attention' | 'alert';

export function meterLevel(percent: number): MeterLevel {
  if (percent >= METER_ALERT) return 'alert';
  if (percent >= METER_ATTENTION) return 'attention';
  return 'normal';
}

/**
 * O que o selo mostra. Projeto de repositório público (ou de privacidade desconhecida) fica sem selo, mesmo com a opção ligada. Desligado e "ligado sem % para mostrar" (nenhum repositório privado, plano fora da tabela) ficam ocultos: sem número, o selo não diz nada.
 * `tone` só colore; o estado também aparece pelo desenho e pelo texto do title.
 */
export type MeterBadge =
  | { kind: 'percent'; percent: number; level: MeterLevel; used: number | null; included: number | null; unit: 'min' | 'USD' | null }
  | { kind: 'auth' }
  | { kind: 'no-permission'; reason: string }
  | { kind: 'error'; reason: string };

/** O repositório do projeto é privado, segundo o servidor? Público, desconhecido ou resposta sem a lista: não (o selo fica oculto). */
export function isPrivateProject(view: MeterResponse | null | undefined, projectId: string): boolean {
  return !!view?.privateProjectIds?.includes(projectId);
}

export function meterBadge(view: MeterResponse | null | undefined, projectId: string): MeterBadge | null {
  if (!view || !isPrivateProject(view, projectId)) return null;
  switch (view.state) {
    case 'desligado':
      return null;
    case 'falta-autorizar':
      return { kind: 'auth' };
    case 'ok':
      return view.percent === null
        ? null
        : { kind: 'percent', percent: view.percent, level: meterLevel(view.percent), used: view.used, included: view.included, unit: view.unit };
    case 'sem-permissao':
      return { kind: 'no-permission', reason: view.reason };
    case 'erro':
      return { kind: 'error', reason: view.reason };
  }
}
