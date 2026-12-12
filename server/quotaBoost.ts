import type { AccountUsage, QuotaBoost } from '../shared/model';

// Folga de cota ("otimizar assinatura"): a cota de 7 dias renova sozinha, e o que sobra no reset se
// perde. A taxa é a sobra por dia até o reset: (100 - uso da semana) / dias que faltam. Se ela passa
// de um ritmo folgado, a conversa sobe o esforço (xhigh acima de 14,2 %/dia, max acima de 28,4 %/dia).
// O modelo não muda. O ritmo se corrige sozinho: gastando mais, a taxa cai e a folga desliga.

/** Taxa de sobra (%/dia) acima da qual a conversa vai para o esforço xhigh. */
export const BOOST_XHIGH_PER_DAY = 14.2;
/** Taxa de sobra (%/dia) acima da qual a conversa vai para o esforço max. */
export const BOOST_MAX_PER_DAY = 28.4;
/** A partir daqui (acima) no limite de 5h, a folga espera: o esforço alto esgota a janela curta e trava todo mundo. */
export const BOOST_MAX_5H = 50;
const DAY_MS = 86400_000;
/** Leitura mais velha que isso não conta: outros apps também gastam a cota, e a sobra pode ser menor. */
const STALE_MS = 3 * 3600_000;

/** A folga agora, ou null. Sem leitura, leitura velha ou reset passado: null (na dúvida, não liga). */
export function quotaBoost(usage: AccountUsage, now = Date.now()): QuotaBoost | null {
  if (!usage.updatedAt || now - Date.parse(usage.updatedAt) > STALE_MS) return null;
  const week = usage.limits.find((l) => l.kind === 'seven_day');
  if (!week?.resetsAt) return null;
  const daysLeft = (Date.parse(week.resetsAt) - now) / DAY_MS;
  if (!(daysLeft > 0)) return null;
  const short = usage.limits.find((l) => l.kind === 'five_hour');
  const shortOpen = !!short && !(short.resetsAt && Date.parse(short.resetsAt) <= now);
  if (shortOpen && short.percentUsed > BOOST_MAX_5H) return null;
  const perDay = (100 - week.percentUsed) / daysLeft;
  const rounded = Math.round(perDay * 10) / 10;
  if (perDay > BOOST_MAX_PER_DAY) return { until: week.resetsAt, level: 'max', perDay: rounded };
  if (perDay > BOOST_XHIGH_PER_DAY) return { until: week.resetsAt, level: 'xhigh', perDay: rounded };
  return null;
}
