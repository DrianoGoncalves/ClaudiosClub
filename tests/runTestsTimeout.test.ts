import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isAlive } from '../server/chat/registry';
import { formatLimit, runTests, singleVitestRun, spawnTests, summaryNote, TEST_TIMEOUT_MS, timeoutNote } from '../server/taskCode';
import { removeTemp } from './support/tmp';

// t-686f25: `runTests` com `shell: true` no Windows. O `child.kill()` mata só o `cmd`; o vitest (neto) segue, segura os pipes e o `close` só
// vem quando ele acaba (t-d48343 levou 657 s com limite de 600 s). No tempo esgotado a árvore toda tem de sair.
// t-4193d0: o limite subiu (a suíte passava dos 10 min) e a rodada cortada no tempo sai marcada (`timedOut`), diferente de falha.

let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-runtests-'));
  // Imprime o próprio pid e fica vivo: faz o papel do vitest que não sai.
  await fs.writeFile(path.join(dir, 'longo.js'), 'console.log(process.pid); setInterval(() => {}, 1000);\n');
  await fs.writeFile(path.join(dir, 'falha.js'), "console.log('algo quebrou'); process.exitCode = 1;\n");
  // t-8559f1: imprime o resumo do vitest (o que vem em argv) e fica vivo, como o vitest com handle aberto. A estrutura do resumo é a do vitest 3: Files, Tests, [Errors], Start at, Duration.
  await fs.writeFile(
    path.join(dir, 'resumo.js'),
    "console.log(process.pid); for (const l of process.argv.slice(2)) (l.startsWith('E!') ? console.error(l.slice(2)) : console.log(l)); setInterval(() => {}, 1000);\n",
  );
  // R1 (t-8559f1): resumo e saída limpa (a primeira etapa de um comando encadeado), a segunda etapa silenciosa e viva (grava o pid em arquivo), e o resumo seguido de mais saída.
  await fs.writeFile(path.join(dir, 'resumo-ok.js'), "for (const l of process.argv.slice(2)) console.log(l);\n");
  await fs.writeFile(path.join(dir, 'silencio.js'), "require('fs').writeFileSync('silencio.pid', String(process.pid)); setInterval(() => {}, 1000);\n");
  await fs.writeFile(
    path.join(dir, 'resumo-tarde.js'),
    "console.log(process.pid); for (const l of process.argv.slice(2)) console.log(l); setTimeout(() => console.log('segunda etapa começou'), 600); setInterval(() => {}, 1000);\n",
  );
  await fs.writeFile(
    path.join(dir, 'resumo-fecha.js'),
    "console.log(process.pid); for (const l of process.argv.slice(2)) console.log(l); setTimeout(() => { console.error('close timed out after 10000ms'); console.error('Tests closed successfully but something prevents Vite server from exiting'); console.error('You can try to identify the cause by enabling \"hanging-process\" reporter.'); }, 300); setInterval(() => {}, 1000);\n",
  );
  await fs.writeFile(path.join(dir, 'resumo-sai.js'), "for (const l of process.argv.slice(2)) console.log(l); process.exitCode = 1;\n");
});
afterAll(() => removeTemp(dir));

const gone = async (pid: number) => {
  for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !isAlive(pid);
};

describe('runTests: tempo esgotado', () => {
  it('o limite tem folga sobre os 10 min de antes (a suíte completa passava deles) e a mescla usa o mesmo', () => {
    expect(TEST_TIMEOUT_MS).toBe(30 * 60_000);
    expect(TEST_TIMEOUT_MS).toBeGreaterThan(10 * 60_000);
    expect([formatLimit(TEST_TIMEOUT_MS), formatLimit(90_000), formatLimit(3000), formatLimit(100)]).toEqual(['30 min', '2 min', '3 s', '1 s']);
  });

  it('encerra a árvore (o processo que o shell abriu também) e devolve no tempo, marcada como tempo esgotado (não como falha)', async () => {
    const started = Date.now();
    const run = await runTests(dir, `"${process.execPath}" longo.js`, 3000);
    const pid = Number(run.output.split(/\s/)[0]);
    expect(Number.isInteger(pid) && pid > 0, `o filho não imprimiu o pid: ${JSON.stringify(run.output)}`).toBe(true);
    try {
      expect(run.ok).toBe(false);
      expect(run).toMatchObject({ timedOut: true, limitMs: 3000 });
      expect(run.output.endsWith(timeoutNote(3000))).toBe(true); // quem só lê a saída (a tela, o revisor) vê que não foi falha
      expect(Date.now() - started).toBeLessThan(20_000); // sem a árvore morta, o `close` esperaria o filho (que não acaba sozinho)
      expect(await gone(pid)).toBe(true);
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);

  it('falha de verdade (sai com código 1 antes do limite) é falha: sem a marca de tempo esgotado', async () => {
    const run = await runTests(dir, `"${process.execPath}" falha.js`, 60_000);
    expect(run).toMatchObject({ ok: false, output: 'algo quebrou' });
    expect(run.timedOut).toBeUndefined();
    expect(run.limitMs).toBeUndefined();
  }, 60_000);

  it('teste que termina antes do limite não é cortado', async () => {
    const run = await runTests(dir, `"${process.execPath}" -e "console.log('ok')"`, 60_000);
    expect(run).toMatchObject({ ok: true, output: 'ok' });
    expect(run.timedOut).toBeUndefined();
  }, 60_000);
});

// t-8559f1: o vitest imprime o resumo verde e não sai (handle aberto). A folga curta encerra a árvore e a rodada vale pelo resumo; sem resumo limpo nada muda.
const GREEN = ['" Test Files  3 passed | 1 skipped (4)"', '"      Tests  40 passed | 2 skipped (42)"', '"   Start at  10:00:00"', '"   Duration  1.5s"'];
const sumario = (...lines: string[]) => lines.join(' ');

describe('runTests: processo que não sai depois do resumo', () => {
  const run = async (args: string, limit: number, grace: number, script = 'resumo.js') => {
    const started = Date.now();
    // `spawnTests` direto: o processo falso (`node resumo.js`) não está na lista de permissão de `runTests` (só vitest), e aqui o que se prova é a mecânica da folga.
    const r = await spawnTests(dir, `"${process.execPath}" ${script} ${args}`, limit, null, undefined, grace);
    const pid = Number(r.output.split(/\s/)[0]);
    try {
      expect(await gone(pid), 'a árvore devia ter saído').toBe(true);
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
    return { r, ms: Date.now() - started };
  };

  it('resumo limpo e processo vivo: encerrado pela folga, ok, sem tempo esgotado nem código de saída', async () => {
    const { r, ms } = await run(sumario(...GREEN), 60_000, 1500);
    expect(r).toMatchObject({ ok: true, endedAfterSummary: true, files: 4, counts: { passed: 40, failed: 0, total: 42 } });
    expect(r.timedOut).toBeUndefined();
    expect(r.limitMs).toBeUndefined();
    expect(r.exitCode).toBeUndefined();
    expect(r.output.endsWith(summaryNote(1500))).toBe(true);
    expect(r.output).not.toMatch(/tempo esgotado/);
    expect(ms).toBeLessThan(30_000); // bem antes do limite de 60 s: quem encerrou foi a folga
  }, 60_000);

  it.each([
    ['um arquivo com falha', ['" FAIL  tests/a.test.ts > a > b"', '" Test Files  1 failed | 3 passed (4)"', '"      Tests  1 failed | 41 passed (42)"', '"   Duration  1.5s"']],
    ['linha Errors (erro não tratado)', ['" Test Files  4 passed (4)"', '"      Tests  42 passed (42)"', '"     Errors  1 error"', '"   Duration  1.5s"']],
    ['cabeçalho de Unhandled Errors em stderr', ['"E! Unhandled Errors "', '" Test Files  4 passed (4)"', '"      Tests  42 passed (42)"', '"   Duration  1.5s"']],
    ['erro de tipo do tsc', ['"src/a.ts(1,1): error TS2322: x"', '" Test Files  4 passed (4)"', '"      Tests  42 passed (42)"', '"   Duration  1.5s"']],
    ['contagem de arquivos incoerente', ['" Test Files  3 passed | 1 skipped (5)"', '"      Tests  42 passed (42)"', '"   Duration  1.5s"']],
    ['contagem de testes incoerente', ['" Test Files  4 passed (4)"', '"      Tests  40 passed (42)"', '"   Duration  1.5s"']],
    ['resumo sem a linha Duration (saída parcial)', ['" Test Files  4 passed (4)"', '"      Tests  42 passed (42)"']],
  ])('%s e processo vivo: não vale pelo resumo (cortado no limite, tempo esgotado)', async (_nome, lines) => {
    const { r } = await run(sumario(...lines), 5000, 1000);
    expect(r).toMatchObject({ ok: false, timedOut: true, limitMs: 5000 });
    expect(r.endedAfterSummary).toBeUndefined();
  }, 60_000);

  it('sem resumo nenhum e processo vivo até o limite: tempo esgotado, como antes', async () => {
    const { r } = await run('"nada de resumo aqui"', 3000, 500);
    expect(r).toMatchObject({ ok: false, timedOut: true, limitMs: 3000 });
    expect(r.output.endsWith(timeoutNote(3000))).toBe(true);
  }, 60_000);

  it('o comando que sai sozinho depois do resumo limpo segue o código dele (a folga não entra)', async () => {
    const r = await spawnTests(dir, `"${process.execPath}" resumo-sai.js ${sumario(...GREEN)}`, 60_000, null, undefined, 500);
    expect(r).toMatchObject({ ok: false, exitCode: 1 });
    expect(r.endedAfterSummary).toBeUndefined();
  }, 60_000);

  it('R1 (rodada 2): `runTests` só dá a folga a vitest; resumo verde de outro executável (node, aqui) segue cortado no limite', async () => {
    const r = await runTests(dir, `"${process.execPath}" resumo.js ${sumario(...GREEN)}`, 3000, undefined, undefined, undefined, 500);
    expect(r).toMatchObject({ ok: false, timedOut: true, limitMs: 3000 });
    expect(r.endedAfterSummary).toBeUndefined();
    const pid = Number(r.output.split(/\s/)[0]);
    try {
      expect(await gone(pid)).toBe(true);
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);

  it('avisos de fechamento do vitest depois do resumo (close timed out, something prevents Vite...) não cancelam a folga e vão para o log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { r } = await run(sumario(...GREEN), 60_000, 1500, 'resumo-fecha.js');
      expect(r).toMatchObject({ ok: true, endedAfterSummary: true });
      expect(r.output).toContain('close timed out after 10000ms');
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('close timed out after 10000ms');
      expect(logged).toContain('something prevents Vite server from exiting');
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it('comando encadeado (resumo verde, e a segunda etapa fica viva e em silêncio): não vale pelo resumo, a folga não entra', async () => {
    const pidFile = path.join(dir, 'silencio.pid');
    await fs.rm(pidFile, { force: true });
    const r = await runTests(dir, `"${process.execPath}" resumo-ok.js ${sumario(...GREEN)} && "${process.execPath}" silencio.js`, 4000, undefined, undefined, undefined, 500);
    expect(r).toMatchObject({ ok: false, timedOut: true, limitMs: 4000 });
    expect(r.endedAfterSummary).toBeUndefined();
    expect(r.output).not.toContain(summaryNote(500).slice(0, 20));
    const pid = Number(await fs.readFile(pidFile, 'utf8'));
    try {
      expect(await gone(pid), 'o corte no limite devia ter levado a segunda etapa').toBe(true);
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);

  it('comando encadeado cuja segunda etapa sai com 1: falha, com o código dela', async () => {
    const r = await runTests(dir, `"${process.execPath}" resumo-ok.js ${sumario(...GREEN)} && "${process.execPath}" falha.js`, 60_000, undefined, undefined, undefined, 500);
    expect(r).toMatchObject({ ok: false, exitCode: 1 });
    expect(r.endedAfterSummary).toBeUndefined();
  }, 60_000);

  it('saída nova depois da linha Duration cancela a folga (resumo verde, mas o comando seguiu): cortado no limite', async () => {
    const { r } = await run(sumario(...GREEN), 4000, 1500, 'resumo-tarde.js');
    expect(r).toMatchObject({ ok: false, timedOut: true, limitMs: 4000 });
    expect(r.endedAfterSummary).toBeUndefined();
    expect(r.output).toContain('segunda etapa começou');
  }, 60_000);

  it('comando de outro projeto (saída que não é do vitest) não muda: sem resumo, nada de folga', async () => {
    const r = await spawnTests(dir, `"${process.execPath}" longo.js`, 3000, null, undefined, 500);
    expect(r).toMatchObject({ ok: false, timedOut: true });
  }, 60_000);
});

describe('singleVitestRun (t-8559f1 R1): a folga só vale para UMA chamada do vitest', () => {
  const withPkg = async (scripts: Record<string, string> | null) => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-single-'));
    if (scripts) await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts }));
    return d;
  };
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.map((d) => removeTemp(d))));
  const ok = async (scripts: Record<string, string> | null, command: string) => {
    const d = await withPkg(scripts);
    dirs.push(d);
    return singleVitestRun(d, command);
  };

  it('vale: npm test / npm run X com o script sendo só vitest, e o vitest direto', async () => {
    expect(await ok({ test: 'vitest run' }, 'npm test')).toBe(true);
    expect(await ok({ test: 'vitest' }, 'npm test -- tests/a.test.ts')).toBe(true);
    expect(await ok({ unit: 'npx vitest run --maxWorkers=2' }, 'npm run unit')).toBe(true);
    expect(await ok(null, 'npx vitest related server/a.ts --run --maxWorkers=2')).toBe(true);
    expect(await ok(null, 'vitest run "3 passed | 1 skipped"')).toBe(true); // `|` entre aspas é argumento
    expect(await ok(null, 'npx --no-install vitest run')).toBe(true);
    expect(await ok(null, './node_modules/.bin/vitest run')).toBe(true);
    expect(await ok(null, 'node_modules\\.bin\\vitest.cmd related a.ts --run')).toBe(true);
  });

  it.each(['pnpm test', 'pnpm run test', 'yarn test', 'bun run test', 'make test', 'node scripts/test.mjs', 'node run.js "3 passed | 1 skipped"', 'composer test', 'vendor\\bin\\phpunit', 'npx vitestx run', 'npx jest'])(
    'não vale (fora da lista de permissão, mesmo com package.json "vitest run"): %s',
    async (command) => {
      expect(await ok({ test: 'vitest run' }, command)).toBe(false);
    },
  );

  it.each([
    ['encadeado com &&', { test: 'vitest run && tsc --noEmit' }, 'npm test'],
    ['encadeado com ||', { test: 'vitest run || echo falhou' }, 'npm test'],
    ['pipe', { test: 'vitest run | tee saida.txt' }, 'npm test'],
    ['ponto e vírgula', { test: 'vitest run; eslint .' }, 'npm test'],
    ['script que não é vitest', { test: 'node scripts/test.mjs' }, 'npm test'],
    ['posttest', { test: 'vitest run', posttest: 'playwright test' }, 'npm test'],
    ['pretest', { test: 'vitest run', pretest: 'tsc --noEmit' }, 'npm test'],
    ['postX de npm run X', { unit: 'vitest run', postunit: 'x' }, 'npm run unit'],
    ['script inexistente', { test: 'vitest run' }, 'npm run nada'],
    ['npm com flag que não reconheço', { test: 'vitest run' }, 'npm run --silent test'],
    ['sem package.json', null, 'npm test'],
  ])('não vale: %s', async (_nome, scripts, command) => {
    expect(await ok(scripts as Record<string, string> | null, command)).toBe(false);
  });

  it('não vale: comando direto encadeado', async () => {
    expect(await ok(null, 'npx vitest run && npx vitest run -c b')).toBe(false);
    expect(await ok(null, 'npx vitest run & npx tsc')).toBe(false);
    expect(await ok(null, 'npx vitest run || echo x')).toBe(false);
    expect(await ok(null, 'npx vitest run; echo x')).toBe(false);
  });
});
