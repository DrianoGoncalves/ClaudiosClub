import { describe, expect, it } from 'vitest';
import type { AccountUsage } from '../shared/model';
import { quotaBoost } from '../server/quotaBoost';

const now = Date.parse('2026-10-29T12:00:00Z');
const inHours = (h: number) => new Date(now + h * 3600_000).toISOString();
const usage = (week: number, hoursLeft: number, fiveHour = 10, over: Partial<AccountUsage> = {}): AccountUsage => ({
  tapInstalled: true,
  updatedAt: inHours(-0.5),
  limits: [
    { kind: 'five_hour', percentUsed: fiveHour, resetsAt: inHours(3) },
    { kind: 'seven_day', percentUsed: week, resetsAt: inHours(hoursLeft) },
  ],
  ...over,
});

describe('folga de cota', () => {
  it('a taxa é a sobra por dia até o reset: acima de 28,4 %/dia é max, acima de 14,2 é xhigh, senão desliga', () => {
    // 70% sobrando em 47h (~1,96 dias): 35,7 %/dia.
    expect(quotaBoost(usage(30, 47), now)).toEqual({ until: inHours(47), level: 'max', perDay: 35.7 });
    // 40% sobrando em 48h (2 dias): 20 %/dia.
    expect(quotaBoost(usage(60, 48), now)).toEqual({ until: inHours(48), level: 'xhigh', perDay: 20 });
    // 10% sobrando em 20h (~0,83 dias): 12 %/dia, abaixo do xhigh.
    expect(quotaBoost(usage(90, 20), now)).toBeNull();
    // 10% sobrando em 48h (2 dias): 5 %/dia.
    expect(quotaBoost(usage(90, 48), now)).toBeNull();
  });

  it('não tem mais janela de 72h: com 80h restantes e 27 %/dia já liga', () => {
    // 90% sobrando em 80h (3,33 dias): 27 %/dia, xhigh.
    expect(quotaBoost(usage(10, 80), now)).toEqual({ until: inHours(80), level: 'xhigh', perDay: 27 });
    // Uma semana inteira com 1% usado: 99 / 7 = 14,14 %/dia, ainda abaixo do limite.
    expect(quotaBoost(usage(1, 168), now)).toBeNull();
    // Sem uso, a semana toda: 100 / 7 = 14,3 %/dia, xhigh.
    expect(quotaBoost(usage(0, 168), now)?.level).toBe('xhigh');
  });

  it('nos limites: 14,2 e 28,4 exatos ficam no nível de baixo; acima sobe', () => {
    // 71% sobrando em 5 dias: 71 / 5 = 14,2 exato, não passa.
    expect(quotaBoost(usage(29, 120), now)).toBeNull();
    // 72 / 5 = 14,4: passa.
    expect(quotaBoost(usage(28, 120), now)?.level).toBe('xhigh');
    // 71 / 2,5 = 28,4 exato: fica no xhigh.
    expect(quotaBoost(usage(29, 60), now)?.level).toBe('xhigh');
    // 72 / 2,5 = 28,8: max.
    expect(quotaBoost(usage(28, 60), now)?.level).toBe('max');
  });

  it('a janela de 5h: 50% ainda vale, 51% espera', () => {
    expect(quotaBoost(usage(0, 168, 50), now)?.level).toBe('xhigh');
    expect(quotaBoost(usage(0, 168, 51), now)).toBeNull();
    expect(quotaBoost(usage(30, 47, 51), now)).toBeNull();
  });

  it('a janela de 5h já renovada conta como livre; sem leitura confiável ou com reset passado não liga', () => {
    const renewed = usage(0, 168, 90);
    renewed.limits[0]!.resetsAt = inHours(-1);
    expect(quotaBoost(renewed, now)?.level).toBe('xhigh');
    expect(quotaBoost(usage(0, 168, 10, { updatedAt: inHours(-4) }), now)).toBeNull();
    expect(quotaBoost(usage(0, 168, 10, { updatedAt: null }), now)).toBeNull();
    expect(quotaBoost(usage(0, -1), now)).toBeNull();
    expect(quotaBoost({ tapInstalled: true, updatedAt: inHours(0), limits: [] }, now)).toBeNull();
  });
});
