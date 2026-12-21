import { t, type MsgKey } from '../i18n';
import { budgetKindOf } from './flowLimits';

const WHAT: Record<NonNullable<ReturnType<typeof budgetKindOf>>, MsgKey> = {
  conversations: 'tasks.budgetWhat.conversations',
  minutes: 'tasks.budgetWhat.minutes',
  retries: 'tasks.budgetWhat.retries',
  rejections: 'tasks.budgetWhat.rejections',
};

/**
 * O teto que parou a tarefa, no idioma da tela ("minutos"), lido do motivo de Aguardar que o servidor grava (ver `budgetKindOf`); null quando o motivo não é de limite acumulado.
 * `tr` é o tradutor (o da tela por padrão), para a caixa e os testes.
 */
export function budgetWhat(reason: string | null | undefined, tr: (key: MsgKey) => string = t): string | null {
  const kind = budgetKindOf(reason);
  return kind ? tr(WHAT[kind]) : null;
}
