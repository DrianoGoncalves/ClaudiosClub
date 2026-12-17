import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexCallsOf } from '../server/adapters/codex/calls';
import { removeTemp } from './support/tmp';

// Chamadas do Codex a partir dos rollouts: function_call e custom_tool_call por nome, spawn_agent com tipo e modelo,
// e a saída de uma chamada (function_call_output) que não conta. Fixture sintética (nenhum conteúdo de conversa real).

const THREAD = 'bbbbbbbb-1111-2222-3333-444444444444';

const item = (payload: object) => ({ timestamp: '2026-11-12T10:00:00Z', type: 'response_item', payload });

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-codex-calls-'));
});

afterEach(() => removeTemp(home));

async function rolloutAt(day: string, lines: unknown[], name = `rollout-${day}T10-00-00-${THREAD}.jsonl`): Promise<void> {
  const [y, m, d] = day.split('-');
  const dir = path.join(home, 'sessions', y!, m!, d!);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

describe('codexCallsOf', () => {
  it('conta function_call e custom_tool_call pelo nome; spawn_agent com tipo e modelo; a saída não conta', async () => {
    await rolloutAt('2026-11-12', [
      item({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}' }),
      item({ type: 'function_call_output', call_id: 'c1', output: 'ok' }),
      item({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' }),
      item({ type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer', model: 'gpt-x', message: 'SEGREDO' }) }),
      item({ type: 'function_call', name: 'exec_command', arguments: '{}' }),
    ]);
    const got = await codexCallsOf(THREAD, home);
    expect(got).toEqual({ tools: { exec_command: 2, apply_patch: 1, spawn_agent: 1 }, agents: { 'explorer|gpt-x': 1 } });
    expect(JSON.stringify(got)).not.toContain('SEGREDO');
  });

  it('spawn_agent sem tipo ou modelo nos argumentos: rótulos padrão, não vazio', async () => {
    await rolloutAt('2026-11-12', [item({ type: 'function_call', name: 'spawn_agent', arguments: '{}' })]);
    expect((await codexCallsOf(THREAD, home))!.agents).toEqual({ '(sem tipo)|(padrão)': 1 });
  });

  it('retomada em dois arquivos: soma as chamadas dos dois', async () => {
    await rolloutAt('2026-11-12', [item({ type: 'function_call', name: 'exec_command', arguments: '{}' })]);
    await rolloutAt('2026-11-13', [item({ type: 'function_call', name: 'exec_command', arguments: '{}' })]);
    expect((await codexCallsOf(THREAD, home))!.tools).toEqual({ exec_command: 2 });
  });

  it('nome fora do formato não conta', async () => {
    await rolloutAt('2026-11-12', [item({ type: 'function_call', name: 'nome com espaço', arguments: '{}' })]);
    expect(await codexCallsOf(THREAD, home)).toEqual({ tools: {}, agents: {} });
  });

  it('sem rollout do thread dá null (indisponível, não zero)', async () => {
    expect(await codexCallsOf(THREAD, home)).toBeNull();
  });

  it('id inválido dá null sem tocar no disco', async () => {
    expect(await codexCallsOf('../fora', home)).toBeNull();
  });
});
