// Prova de tela (docs/prova-de-tela.md): sobe um Claudio’s Club descartável para provar a tela clicando no app real.
// Servidor e Vite numa porta livre, com MYCO_HOME e MYCO_CLAUDE_HOME numa pasta temporária. Nunca usa a 4848 nem o do dono.
//   npm run sandbox                 sobe e fica no ar até Ctrl+C
//   npm run sandbox -- --seed       também cria um projeto de exemplo com 3 tarefas em Aguardar
//   npm run sandbox -- --link       gera um link de pareamento novo da sua prova (o de antes vale 2 min)
//   npm run sandbox -- --stop       encerra as provas suas no ar (só os processos delas) e apaga a pasta
//   npm run sandbox -- --stop --all encerra todas as provas no ar, de qualquer sessão
//   "Suas" = as abertas pela mesma sessão do Club (MYCO_SESSION_ID); sem sessão, as abertas num terminal.
//   Portas: --port N (servidor), --vite-port N (Vite). Sem elas, as primeiras livres a partir de 45100.
import fs from 'node:fs';
import path from 'node:path';
import { readOrCreatePairKey } from '../server/pairing';
import { isAlive } from './lib';
import { ownedStates, ownerOf, readState, sandboxRoots, type SandboxState } from './sandboxCore';
import { type Sandbox, startSandbox, stopState, writeLink } from './sandboxRun';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const numberArg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) || 0 : 0;
};

function stopAll(owner: string, all: boolean): void {
  const roots = sandboxRoots();
  const states = roots.map((r) => readState(r)).filter((s): s is SandboxState => s !== null);
  // Antes de encerrar: a prova que está rodando pode apagar a pasta dela no meio do caminho.
  const orphans = roots.filter((r) => !readState(r));
  const mine = ownedStates(states, owner, all);
  if (!mine.length) console.log(all ? 'Nenhuma prova de tela no ar.' : `Nenhuma prova de tela sua no ar (dono: ${owner}). Use --stop --all para todas.`);
  for (const s of mine) stopState(s);
  // Sem estado não dá para saber de quem é: só listada, e só com --all.
  if (all) for (const r of orphans) console.log(`Pasta sem estado (sobra de prova que caiu): ${r}. Apague-a à mão.`);
}

function relink(owner: string): void {
  const live = ownedStates(
    sandboxRoots()
      .map((r) => readState(r))
      .filter((s): s is SandboxState => s !== null && isAlive(s.server)),
    owner,
  ).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  if (!live.length) return console.log('Nenhuma prova de tela sua no ar: rode npm run sandbox.');
  const s = live[0]!;
  const file = writeLink(s.root, s.vitePort, readOrCreatePairKey(path.join(s.root, 'home', 'secrets', 'pairing.key')));
  console.log(`Link de pareamento novo (vale 2 min): ${file}`);
}

async function start(): Promise<void> {
  // O Ctrl+C vale desde o começo: durante a subida, os processos filhos recebem o mesmo sinal da console.
  let sb: Sandbox | null = null;
  const finish = (code: number) => {
    sb?.stop();
    process.exit(code);
  };
  process.on('SIGINT', () => finish(0));
  process.on('SIGTERM', () => finish(0));

  try {
    sb = await startSandbox({
      seed: flag('seed'),
      serverPort: numberArg('port'),
      vitePort: numberArg('vite-port'),
      onDied: (name, code, logs) => {
        console.error(`O ${name} da prova saiu (código ${code}). Logs em ${logs}.`);
        process.exit(1);
      },
    });
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    process.exit(1);
  }
  const { vitePort, project } = sb.state;
  console.log('Prova de tela no ar. Ctrl+C encerra; `npm run sandbox -- --stop` de outro terminal.');
  console.log(`Navegador limpo: http://claudio.localhost:${vitePort}`);
  console.log(`Link de pareamento (uso único, vale 2 min): ${sb.link}`);
  console.log('Link vencido: npm run sandbox -- --link');
  if (project) console.log(`Projeto de exemplo: ${project} (3 tarefas em Aguardar)`);
}

const owner = ownerOf();
if (flag('stop')) stopAll(owner, flag('all'));
else if (flag('link')) relink(owner);
else await start();
