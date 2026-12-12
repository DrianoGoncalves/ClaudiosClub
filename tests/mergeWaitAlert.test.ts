import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mergeWaitAlerts, mergeWaitInboxItem } from '../server/inboxItems';
import { inboxWaits } from '../server/inboxWait';
import type { Task } from '../shared/model';

// Junção de card aprovado parada há mais de 1 h porque o principal tem mudança sem commit nos arquivos dela (`autoMerge.wait`, `main-dirty`): vira aviso na caixa,
// um por card, calculado na leitura (nada gravado). Some quando a espera acaba. Não prende o card: a ação é do dono no principal.

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const MIN = 60_000;
const ago = (min: number) => new Date(NOW - min * MIN).toISOString();
const place = { projectId: 'p', projectName: 'P', sessionId: '', staffId: 'ana-1', name: 'Ana' };

const mk = (over: Partial<Task> & { id: string }): Task =>
  ({ title: over.id, description: '', status: 'doing', staffId: 'ana-1', sessionId: null, plan: null, branch: null, pr: null, createdAt: ago(600), updatedAt: ago(600), history: [], ...over }) as Task;

/** Card aprovado em "revisão" cuja junção espera o principal há `min` minutos. */
const waiting = (id: string, min: number, over: Partial<Task> = {}): Task =>
  mk({
    id,
    status: 'review',
    autoMerge: {
      verdict: { sessionId: 'rv-1', deliveryAt: ago(300) },
      sha: 'abc1234',
      by: 'Dav',
      since: ago(min + 5),
      wait: { why: 'main-dirty', detail: `o principal tem mudança não commitada em \`app.ts\`: card “${id}”. Commite ou guarde; a mescla segue sozinha quando ficarem limpos`, since: ago(min) },
    },
    ...over,
  });

describe('aviso da junção parada por arquivo sujo (mergeWaitAlerts)', () => {
  it('espera acima de 1 h gera o aviso; até 1 h, não', () => {
    expect(mergeWaitAlerts([waiting('t-1', 61)], NOW)).toHaveLength(1);
    expect(mergeWaitAlerts([waiting('t-1', 59)], NOW)).toHaveLength(0);
    expect(mergeWaitAlerts([waiting('t-1', 60)], NOW)).toHaveLength(0);
  });

  it('as horas são as inteiras da espera', () => {
    expect(mergeWaitAlerts([waiting('t-1', 150)], NOW)[0]).toMatchObject({ hours: 2 });
  });

  it('o aviso some quando a espera acaba (sem wait, outra espera, parada, fora de revisão)', () => {
    const t = waiting('t-1', 90);
    expect(mergeWaitAlerts([{ ...t, autoMerge: { ...t.autoMerge!, wait: undefined } }], NOW)).toEqual([]);
    expect(mergeWaitAlerts([{ ...t, autoMerge: { ...t.autoMerge!, wait: { why: 'open-card', detail: 'card aberto no caminho', since: ago(90) } } }], NOW)).toEqual([]);
    expect(mergeWaitAlerts([{ ...t, autoMerge: { ...t.autoMerge!, stopped: { detail: 'sem testes', at: ago(1) } } }], NOW)).toEqual([]);
    expect(mergeWaitAlerts([{ ...t, status: 'done' }], NOW)).toEqual([]);
  });

  it('com a mescla rodando (autoMerge.merging) não há aviso, mesmo com a espera antiga marcada; volta se ela acabar parada de novo', () => {
    const t = waiting('t-1', 90);
    const running = { ...t, autoMerge: { ...t.autoMerge!, merging: ago(1) } };
    expect(mergeWaitAlerts([running], NOW)).toEqual([]);
    expect(mergeWaitAlerts([{ ...running, autoMerge: { ...running.autoMerge!, merging: undefined } }], NOW)).toHaveLength(1);
  });

  it('um aviso por card, com o mesmo id a cada leitura (as voltas do servidor não repetem)', () => {
    const tasks = [waiting('t-1', 90), waiting('t-2', 120)];
    const first = mergeWaitAlerts(tasks, NOW).map((a) => mergeWaitInboxItem(a, place));
    const again = mergeWaitAlerts(tasks.map((t) => ({ ...t })), NOW + 30_000).map((a) => mergeWaitInboxItem(a, place));
    expect(first.map((i) => i.id)).toEqual(['stuck:t-1:merge', 'stuck:t-2:merge']);
    expect(again.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('conta só os cards abertos que esperam por ela', () => {
    const tasks = [
      waiting('t-1', 90),
      mk({ id: 't-2', status: 'doing', blockedBy: ['t-1'] }),
      mk({ id: 't-3', status: 'todo', blockedBy: ['t-1'] }),
      mk({ id: 't-4', status: 'done', blockedBy: ['t-1'] }),
    ];
    const [a] = mergeWaitAlerts(tasks, NOW);
    expect(a!.dependents).toBe(2);
    expect(mergeWaitInboxItem(a!, place).summary).toContain('2 cards esperam por ela');
  });

  it('o item é kind stuck sem humanAction (sem botão), o id não é de fallback, e não prende o card', () => {
    const tasks = [waiting('t-1', 90)];
    const item = mergeWaitInboxItem(mergeWaitAlerts(tasks, NOW)[0]!, place);
    expect(item).toMatchObject({ kind: 'stuck', id: 'stuck:t-1:merge', staffId: 'ana-1', stuck: { taskId: 't-1', humanAction: null, selfHeals: false } });
    expect(item.id.endsWith(':fallback')).toBe(false);
    expect(item.summary).toContain('junção espera o principal há 1 h');
    expect(item.summary).toContain('Commite ou guarde');
    expect(inboxWaits([item], tasks).get('t-1')).toBeUndefined();
  });

  it('getInbox monta o aviso a partir dos cards do projeto (server/index.ts)', () => {
    const src = readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8');
    expect(src).toContain('merges: mergeWaitAlerts(all)');
    expect(src).toContain('mergeWaitInboxItem(a, {');
  });
});
