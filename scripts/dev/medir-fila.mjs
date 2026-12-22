// Medição da fila de validação pesada (t-d90edd, SPEC "Desempenho": mudar processo de fundo pede medição antes/depois).
// Cena: uma vaga ocupada por 15 s; chegam um terminal (rank 2) e três provas (rank 1) de três cards, cada uma com 3 s de execução.
// Mede a espera de cada uma e a ordem em que pegam a vaga. Usa uma pasta temporária: não toca na trava real da máquina.
//
// uso:
//   node scripts/dev/medir-fila.mjs                     # a trava desta árvore (scripts/hooks/heavy-lock.mjs)
//   node scripts/dev/medir-fila.mjs --lib <arquivo>      # outra trava, ex.: a do commit antigo (ver abaixo)
//   node scripts/dev/medir-fila.mjs --rodadas 3          # padrão: 2
//
// "antes": a trava de 27dba69, sem fila: `git show 27dba69:scripts/hooks/heavy-lock.mjs > %TEMP%\heavy-lock-antes.mjs`
// e depois `node scripts/dev/medir-fila.mjs --lib %TEMP%\heavy-lock-antes.mjs`.

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const lib = path.resolve(opt('--lib', path.join(here, '..', 'hooks', 'heavy-lock.mjs')));
const rodadas = Number(opt('--rodadas', 2));

const { acquire, release, RANK } = await import(pathToFileURL(lib).href);
const RANK_PROVA = RANK?.proof ?? 1;
const RANK_TERMINAL = RANK?.terminal ?? 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Uma rodada da cena. `rank` é ignorado pela trava antiga (que não tem fila), o que é o ponto da comparação. */
async function rodada(n) {
  const dir = path.join(os.tmpdir(), `medicao-fila-${process.pid}-${n}-${Date.now()}`);
  const t0 = Date.now();
  const s = (ms) => Number(((ms - t0) / 1000).toFixed(1));
  const out = [];

  async function cartao(key, rank, chegadaMs, trabalhoMs) {
    await sleep(chegadaMs);
    const chegada = Date.now();
    await acquire({ dir, key, pid: process.pid, label: key, leaseMs: 120_000, maxWaitMs: Infinity, rank, arrivedAt: chegada });
    const pegou = Date.now();
    await sleep(trabalhoMs);
    await release(dir, key);
    out.push({ key, rank, chegadaS: s(chegada), pegouS: s(pegou), esperaS: Number(((pegou - chegada) / 1000).toFixed(1)) });
  }

  await acquire({ dir, key: 'vaga-ocupada', pid: process.pid, label: 'suíte que segura', leaseMs: 120_000, maxWaitMs: Infinity });
  const segura = sleep(15_000).then(() => release(dir, 'vaga-ocupada'));
  await Promise.all([
    cartao('terminal', RANK_TERMINAL, 500, 3000),
    cartao('prova-A', RANK_PROVA, 1000, 3000),
    cartao('prova-B', RANK_PROVA, 1200, 3000),
    cartao('prova-C', RANK_PROVA, 1400, 3000),
    segura,
  ]);
  out.sort((a, b) => a.pegouS - b.pegouS);
  const provas = out.filter((o) => o.rank === RANK_PROVA);
  return { rodada: n, ordem: out.map((o) => o.key), esperaProvaMediaS: Number((provas.reduce((a, o) => a + o.esperaS, 0) / provas.length).toFixed(1)), detalhe: out };
}

const resultados = [];
for (let n = 1; n <= rodadas; n++) resultados.push(await rodada(n));
const media = Number((resultados.reduce((a, r) => a + r.esperaProvaMediaS, 0) / resultados.length).toFixed(1));
console.log(JSON.stringify({ trava: lib, rodadas: resultados, esperaProvaMediaS: media }, null, 2));
