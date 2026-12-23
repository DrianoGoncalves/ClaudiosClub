import type { Autonomy } from './model';

/**
 * "Só planeja" saiu da ficha: a ficha gravada com `plan` (de antes, ou mandada pela API de outro projeto) vale `manual` ("Pede tudo").
 * O tipo `Autonomy` segue com `plan`: é o modo do Claude na fase de plano do card e na conversa, não da ficha.
 */
export const fichaAutonomy = (a: Autonomy): Autonomy => (a === 'plan' ? 'manual' : a);
