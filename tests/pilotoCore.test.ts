import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OWNER_VITE_PORT, assertEvidenceDir, countBoard, evidenceDirFor, isolationChecks, pilotoMarker } from '../scripts/pilotoCore';
import { OWNER_PORT } from '../scripts/sandboxCore';

const base = path.join('C:', 'Users', 'dono', 'AppData', 'Local', 'claudios-club-evidencias');
const tmp = path.join('C:', 'Users', 'dono', 'AppData', 'Local', 'Temp');
const realDir = path.join('C:', 'Users', 'dono', 'Documents', 'MyCo');
const places = [path.join('C:', 'Users', 'dono', '.myco'), path.join('C:', 'Users', 'dono', '.claude')];

describe('pasta da evidência', () => {
  it('monta <fluxo>-AAAAMMDD-HHMMSS direto na base, com a hora local', () => {
    const dir = evidenceDirFor('criar-editar-cancelar', new Date(2026, 11, 21, 9, 5, 7), base);
    expect(dir).toBe(path.join(base, 'criar-editar-cancelar-20261221-090507'));
  });

  it('aceita uma pasta direta da base, fora da temporária, do dono e do projeto real', () => {
    const dir = path.join(base, 'criar-editar-cancelar-20261221-090507');
    expect(assertEvidenceDir(dir, { base, tmp, places, realDir })).toBe(path.resolve(dir));
  });

  it('recusa a própria base, pasta mais funda, a temporária e lugares do dono', () => {
    expect(() => assertEvidenceDir(base, { base, tmp, places, realDir })).toThrow(/direto em/);
    expect(() => assertEvidenceDir(path.join(base, 'x', 'y'), { base, tmp, places, realDir })).toThrow(/direto em/);
    expect(() => assertEvidenceDir(path.join(tmp, 'x'), { base: tmp, tmp, places, realDir })).toThrow(/temporária/);
    const dono = path.join(base, 'x');
    expect(() => assertEvidenceDir(dono, { base, tmp, places: [dono], realDir })).toThrow(/encosta na pasta do dono/);
  });

  it('recusa a evidência que encosta no projeto real (dentro ou por cima)', () => {
    const dentro = path.join(realDir, 'x');
    expect(() => assertEvidenceDir(dentro, { base: realDir, tmp, places, realDir })).toThrow(/projeto real/);
    expect(() => assertEvidenceDir(realDir, { base: path.dirname(realDir), tmp, places, realDir })).toThrow(/projeto real/);
  });
});

describe('contagem do quadro', () => {
  const marker = pilotoMarker('a1b2c3');

  it('conta as tarefas válidas e as com o marcador', () => {
    const raw = JSON.stringify([
      { id: 't-1', title: 'Card do dono' },
      { id: 't-2', title: `Piloto A ${marker}` },
      { title: 'sem id: não conta' },
    ]);
    expect(countBoard(raw, marker)).toEqual({ tasks: 2, marked: 1 });
  });

  it('aceita o BOM do Windows e devolve null quando não é lista', () => {
    expect(countBoard(`﻿[{"id":"t-1","title":"x"}]`, marker)).toEqual({ tasks: 1, marked: 0 });
    expect(countBoard('{"tasks":[]}', marker)).toBeNull();
    expect(countBoard('[{"id":', marker)).toBeNull();
  });
});

describe('provas de isolamento', () => {
  const sandbox = { root: path.join(tmp, 'myco-prova-x'), home: path.join(tmp, 'myco-prova-x', 'home'), serverPort: 45100, vitePort: 45101 };
  const lido = { tasks: 40, marked: 0 };
  const ok = (checks: ReturnType<typeof isolationChecks>) => checks.every((c) => c.ok);

  it('passa no caso normal: portas da prova, pasta fora do dono e do projeto real, quadro lido sem o marcador', () => {
    const checks = isolationChecks({ sandbox, realDir, realBefore: lido, realAfter: { tasks: 41, marked: 0 } }, places);
    expect(ok(checks)).toBe(true);
    expect(checks.find((c) => c.nome.startsWith('variação'))?.detalhe).toContain('+1');
  });

  it('reprova quando a prova usa a porta do dono (4848 ou 5173)', () => {
    const a = isolationChecks({ sandbox: { ...sandbox, serverPort: OWNER_PORT }, realDir, realBefore: lido, realAfter: lido }, places);
    const b = isolationChecks({ sandbox: { ...sandbox, vitePort: OWNER_VITE_PORT }, realDir, realBefore: lido, realAfter: lido }, places);
    expect(ok(a)).toBe(false);
    expect(ok(b)).toBe(false);
  });

  it('reprova quando o MYCO_HOME da prova cai dentro de um lugar do dono', () => {
    const dono = { ...sandbox, home: path.join(places[0]!, 'prova') };
    expect(ok(isolationChecks({ sandbox: dono, realDir, realBefore: lido, realAfter: lido }, places))).toBe(false);
  });

  it('reprova quando a pasta da prova está dentro do projeto real', () => {
    const dentro = { ...sandbox, root: path.join(realDir, 'myco-prova-x') };
    expect(ok(isolationChecks({ sandbox: dentro, realDir, realBefore: lido, realAfter: lido }, places))).toBe(false);
  });

  it('reprova quando o marcador do piloto aparece no quadro real, e quando o quadro não foi lido', () => {
    const vazou = isolationChecks({ sandbox, realDir, realBefore: lido, realAfter: { tasks: 41, marked: 1 } }, places);
    expect(vazou.find((c) => c.nome.startsWith('marcador'))?.ok).toBe(false);
    const semLeitura = isolationChecks({ sandbox, realDir, realBefore: null, realAfter: lido }, places);
    expect(ok(semLeitura)).toBe(false);
  });
});
