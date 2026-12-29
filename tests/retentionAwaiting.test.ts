import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeProjectDir } from '../server/adapters/claude/paths';
import { setRetentionDeleteEnabledAt, updateConfig } from '../server/config';
import { archiveRefusal, awaitingArchives, awaitingSessionIds, openCardOf, openSessionIds } from '../server/retention';
import { recordSession } from '../server/sessionsRegistry';
import { runRetentionSweep, type RetentionDeps } from '../server/retentionSweep';
import type { Project, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// Conversa com pendência na caixa (pergunta, permissão) ou ligada a card aberto: não sai pela retenção nem pela arquivação à mão.

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-13T12:00:00.000Z');
const ago = (days: number) => new Date(NOW - days * DAY);
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const task = (id: string, sessionId: string, status: string) =>
  ({ id, status, sessionId, review: null, deploy: null, question: undefined }) as unknown as Task;

describe('pendência da caixa, card aberto e arquivamento à mão', () => {
  it('pendência é pergunta aberta ou permissão esperando você; permissão já respondida não conta', () => {
    const got = awaitingSessionIds([{ sessionId: 'q1' }], [{ sessionId: 'p1', pending: [{}] }, { sessionId: 'p2', pending: [] }]);
    expect([...got].sort()).toEqual(['p1', 'q1']);
  });

  it('card aberto é o que não está pronto nem cancelado', () => {
    const tasks = [task('t-1', 'a', 'doing'), task('t-2', 'b', 'done'), task('t-3', 'c', 'cancelled')];
    expect([...openSessionIds(tasks)]).toEqual(['a']);
    expect(openCardOf(tasks, 'a')?.id).toBe('t-1');
    expect(openCardOf(tasks, 'b')).toBeUndefined();
    expect(openCardOf(tasks, 'c')).toBeUndefined();
  });

  it('arquivar à mão recusa com o motivo (citando o card) ou pela pendência; sem nada, arquiva', () => {
    const tasks = [task('t-xxxx', 'a', 'review'), task('t-feito', 'b', 'done')];
    expect(archiveRefusal('a', new Set(), tasks)).toBe('conversa tem o card t-xxxx aberto');
    expect(archiveRefusal('c', new Set(['c']), tasks)).toMatch(/pendência na caixa/);
    expect(archiveRefusal('b', new Set(), tasks)).toBeNull();
    expect(archiveRefusal('z', new Set(), tasks)).toBeNull();
  });

  it('arquivada com pendência volta à lista; funcionário (staff:) fica como está', () => {
    const back = awaitingArchives(
      { sessions: ['a', 'staff:ana', 'x'], conversations: { a: '2026-11-01T00:00:00.000Z', c: '2026-11-01T00:00:00.000Z', d: '2026-11-01T00:00:00.000Z' } },
      new Set(['a', 'c', 'staff:ana']),
    );
    // `a` está nas duas listas (sessions e conversations): cada uma volta por conta própria.
    expect(back).toEqual({ sessions: ['a'], conversations: ['a', 'c'] });
  });
});

describe('retenção: conversa com pendência não é apagada', () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-retention-await-'));
  });
  afterAll(() => removeTemp(root));

  it('velha ligada a card aberto e velha com pergunta ficam; sem pendência, de card pronto e de card cancelado saem', async () => {
    const dir = path.join(root, 'caso');
    const claudeHome = path.join(dir, 'claude');
    const projectPath = path.join(dir, 'proj');
    await fs.mkdir(projectPath, { recursive: true });
    const configFile = path.join(dir, 'config.json');
    const registryFile = path.join(dir, 'sessions-registry.json');
    await updateConfig({ archiveAfterDays: 7, deleteAfterDays: 30 }, configFile);
    await setRetentionDeleteEnabledAt('2026-11-01T00:00:00.000Z', configFile);

    const ids = { card: uid(1), pergunta: uid(2), livre: uid(3), pronto: uid(4), cancelado: uid(5) };
    const projectDir = path.join(claudeHome, 'projects', encodeProjectDir(path.resolve(projectPath)));
    await fs.mkdir(projectDir, { recursive: true });
    for (const id of Object.values(ids)) {
      const file = path.join(projectDir, `${id}.jsonl`);
      await fs.writeFile(file, '{"type":"user"}\n');
      await fs.utimes(file, ago(40), ago(40));
      await recordSession({ sessionId: id, engine: 'claude', projectPath, cwd: projectPath, at: ago(40) }, registryFile);
    }

    const deps: RetentionDeps = {
      claudeHome,
      runDir: path.join(dir, 'run'),
      configFile,
      registryFile,
      now: () => NOW,
      projects: async () => [{ id: 'p1', path: projectPath, name: 'proj', exists: true } as unknown as Project],
      staffOf: async () => [],
      tasksOf: async () => [task('t-fazendo', ids.card, 'doing'), task('t-pronto', ids.pronto, 'done'), task('t-cancelado', ids.cancelado, 'cancelled')],
      liveSessions: async () => [],
      busy: async () => new Set(),
      awaiting: () => new Set([ids.pergunta]),
      codex: { deleteThread: async () => true },
      dropStaffSession: async () => true,
      log: () => {},
    };
    const r = await runRetentionSweep(deps);

    expect(r.aborted).toBeUndefined();
    expect(r.deleted.claude.sort()).toEqual([ids.livre, ids.pronto, ids.cancelado].sort());
    const exists = (id: string) => fs.access(path.join(projectDir, `${id}.jsonl`)).then(() => true, () => false);
    expect(await exists(ids.card)).toBe(true);
    expect(await exists(ids.pergunta)).toBe(true);
    expect(await exists(ids.livre)).toBe(false);
    expect(await exists(ids.pronto)).toBe(false);
    expect(await exists(ids.cancelado)).toBe(false);
  });
});
