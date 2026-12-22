import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { paceLevel, usageLevel, weekPace } from '../client/src/toolbar/Toolbar';

// Semáforo das barras de consumo do header: verde <70%, amarelo <90%, vermelho dali em diante.

describe('usageLevel', () => {
  it('verde abaixo de 70%', () => {
    expect(usageLevel(0)).toBe('low');
    expect(usageLevel(50)).toBe('low');
    expect(usageLevel(69.9)).toBe('low');
  });

  it('amarelo de 70% a 89%', () => {
    expect(usageLevel(70)).toBe('mid');
    expect(usageLevel(89.9)).toBe('mid');
  });

  it('vermelho de 90% em diante', () => {
    expect(usageLevel(90)).toBe('high');
    expect(usageLevel(100)).toBe('high');
  });
});

// Listra da barra de 7d: o que ainda resta da cota por hora que falta para o reset (na última hora, o total até reiniciar).

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;

describe('weekPace', () => {
  it('divide o que resta pelas horas que faltam, com duas casas decimais', () => {
    expect(weekPace(10, 6 * DAY)).toEqual({ value: 0.63, perHour: true, level: 'slack' });
    expect(weekPace(50, 4 * DAY)).toEqual({ value: 0.52, perHour: true, level: 'even' });
    expect(weekPace(0, 7 * DAY)).toEqual({ value: 0.6, perHour: true, level: 'slack' });
  });

  it('a cor sai do mesmo número da tela: 0,5801 vira 0,58 e fica verde, 0,5749 vira 0,57 e fica amarelo', () => {
    expect(weekPace(41.99, 100 * HOUR)).toMatchObject({ value: 0.58, level: 'slack' });
    expect(weekPace(42.51, 100 * HOUR)).toMatchObject({ value: 0.57, level: 'even' });
    // 0,2949 → 0,29 (amarela, não vermelha); 0,2849 → 0,28 (vermelha)
    expect(weekPace(70.51, 100 * HOUR)).toMatchObject({ value: 0.29, level: 'even' });
    expect(weekPace(71.51, 100 * HOUR)).toMatchObject({ value: 0.28, level: 'tight' });
  });

  it('na última hora mostra o total até reiniciar, e a cor vem do ritmo real', () => {
    // 76% usado e 30 min: restam 24% até reiniciar (48%/h: verde)
    expect(weekPace(76, 30 * MIN)).toEqual({ value: 24, perHour: false, level: 'slack' });
    // 99,8% usado e 30 min: restam 0,2%, ritmo real 0,4%/h (amarela, não vermelha)
    expect(weekPace(99.8, 30 * MIN)).toEqual({ value: 0.2, perHour: false, level: 'even' });
    // 99,9% usado e 30 min: restam 0,1%, ritmo real 0,2%/h (vermelha)
    expect(weekPace(99.9, 30 * MIN)).toEqual({ value: 0.1, perHour: false, level: 'tight' });
  });

  it('com exatamente 1 hora ainda é por hora', () => {
    expect(weekPace(76, HOUR)).toEqual({ value: 24, perHour: true, level: 'slack' });
  });

  it('cota estourada não dá ritmo negativo', () => {
    expect(weekPace(100, 2 * DAY)).toEqual({ value: 0, perHour: true, level: 'tight' });
  });
});

describe('paceLevel', () => {
  it('verde de 0,58%/h para cima', () => {
    expect(paceLevel(0.58)).toBe('slack');
    expect(paceLevel(0.6)).toBe('slack');
    expect(paceLevel(5)).toBe('slack');
  });

  it('amarela de 0,29 até abaixo de 0,58', () => {
    expect(paceLevel(0.57)).toBe('even');
    expect(paceLevel(0.4)).toBe('even');
    expect(paceLevel(0.29)).toBe('even');
  });

  it('vermelha abaixo de 0,29%/h', () => {
    expect(paceLevel(0.28)).toBe('tight');
    expect(paceLevel(0)).toBe('tight');
  });

  it('a classe da listra vira a cor do semáforo no CSS', () => {
    const css = readFileSync(join(__dirname, '../client/src/styles.css'), 'utf8');
    expect(css).toContain('--pace-slack: var(--ink-green)');
    expect(css).toContain('--pace-even: var(--waiting)');
    expect(css).toContain('--pace-tight: var(--ink-red)');
    for (const level of ['slack', 'even', 'tight']) {
      expect(css).toContain(`.meter-track.pace-${level} { --stripe: var(--pace-${level}); }`);
    }
  });
});
