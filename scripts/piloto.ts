// Piloto de fluxo real (docs/verificacao-no-fluxo-real.md): sobe um Claudio’s Club descartável (scripts/sandboxRun.ts),
// dirige o fluxo "criar → editar → cancelar" pela API, com o cookie de pareamento do navegador, e grava a evidência
// em %LOCALAPPDATA%\claudios-club-evidencias. Não roda tarefa nem agente: entregar e aprovar ficam fora (ver o doc).
//   npm run piloto
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodeProjectDir } from '../server/adapters/claude/paths';
import { ROOT } from './lib';
import { type BoardCount, type Check, assertEvidenceDir, countBoard, evidenceDirFor, isolationChecks, pilotoMarker } from './pilotoCore';
import { browserHeaders, call, pairCookie, startSandbox, waitUp, type Sandbox } from './sandboxRun';

const FLOW = 'criar-editar-cancelar';

interface Passo {
  passo: string;
  metodo: string;
  caminho: string;
  status: number;
  ok: boolean;
  resposta: string;
}

/** O checkout principal (o primeiro de `git worktree list`): o projeto real, cujo quadro o piloto só lê. */
function mainCheckout(): string {
  const out = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).stdout;
  const first = out.split('\n').find((l) => l.startsWith('worktree '));
  if (!first) throw new Error('não achei o checkout principal (git worktree list)');
  return path.resolve(first.slice('worktree '.length).trim());
}

/** Lê o quadro real só para contar: sem lock e sem gravar. Null se o arquivo não existe ou não lê como lista. */
async function readBoard(realDir: string, marker: string): Promise<BoardCount | null> {
  const raw = await fs.promises.readFile(path.join(realDir, '.myco', 'tasks.json'), 'utf8').catch(() => null);
  return raw === null ? null : countBoard(raw, marker);
}

/** Os arquivos da prova (nome, tamanho), sem conteúdo: o que a prova gravou em disco. Não entra o `home` com a chave. */
function listFiles(root: string): Array<{ arquivo: string; bytes: number }> {
  const out: Array<{ arquivo: string; bytes: number }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      if (rel === 'logs' || rel.startsWith(path.join('home', 'secrets'))) continue;
      if (e.isDirectory()) walk(full);
      else if (out.length < 300) out.push({ arquivo: rel, bytes: fs.statSync(full).size });
    }
  };
  walk(root);
  return out;
}

async function main(): Promise<number> {
  const runId = randomBytes(3).toString('hex');
  const marker = pilotoMarker(runId);
  const realDir = mainCheckout();
  const dir = assertEvidenceDir(evidenceDirFor(FLOW, new Date()), { realDir });
  fs.mkdirSync(dir, { recursive: true });
  const realBefore = await readBoard(realDir, marker);

  const passos: Passo[] = [];
  const checagens: Check[] = [];
  let sb: Sandbox | null = null;
  let info: { root: string; serverPort: number; vitePort: number } | null = null;
  let erro: string | null = null;
  let efeitos: Record<string, unknown> = {};
  let estadoFinal: Record<string, unknown> = {};

  try {
    sb = await startSandbox({
      seed: true,
      onDied: (name, code, logs) => console.error(`O ${name} da prova saiu (código ${code}). Logs em ${logs}.`),
    });
    const { root, state, key } = sb;
    info = { root, serverPort: state.serverPort, vitePort: state.vitePort };
    const project = state.project;
    if (!project) throw new Error('a prova não criou o projeto de exemplo');
    const cookie = await pairCookie(state.serverPort, key);
    const id = encodeProjectDir(path.resolve(project));

    // Pedido pela API, com os cabeçalhos do navegador pareado. Qualquer status que não seja 200 para o fluxo.
    const api = async (passo: string, metodo: 'GET' | 'POST', caminho: string, corpo?: unknown) => {
      const headers = browserHeaders(state.serverPort, cookie, corpo !== undefined);
      let r: Awaited<ReturnType<typeof call>>;
      try {
        r = await call(state.serverPort, metodo, caminho, headers, corpo === undefined ? undefined : JSON.stringify(corpo));
      } catch (err) {
        // Sem resposta também vai para o passo: a evidência mostra onde parou.
        passos.push({ passo, metodo, caminho, status: 0, ok: false, resposta: (err as Error).message });
        throw new Error(`${passo}: ${metodo} ${caminho} ${(err as Error).message}`);
      }
      const ok = r.status === 200;
      passos.push({ passo, metodo, caminho, status: r.status, ok, resposta: r.text.slice(0, 300) });
      if (!ok) throw new Error(`${passo}: ${metodo} ${caminho} respondeu ${r.status}`);
      return JSON.parse(r.text) as unknown;
    };
    const lista = async (passo: string) => {
      const j = await api(passo, 'GET', `/api/projects/${id}/tasks`);
      return (Array.isArray(j) ? j : []) as Array<{ id: string; title: string; status: string }>;
    };

    // Checagem rápida: a instância sobe, responde, aceita o pareamento e tem só os exemplos do quadro.
    await api('checagem: saúde do servidor', 'GET', '/api/health');
    // Espera com prazo: o Vite reotimiza dependências na primeira subida (passa de 5 s).
    const viteOk = await waitUp(state.vitePort, '/', 120_000);
    passos.push({ passo: 'checagem: Vite serve a tela', metodo: 'GET', caminho: '/', status: viteOk ? 200 : 0, ok: viteOk, resposta: '' });
    if (!viteOk) throw new Error('checagem: o Vite não respondeu em 120 s');
    const exemplos = await lista('checagem: quadro da prova');
    if (exemplos.length !== 3 || exemplos.some((t) => t.status !== 'waiting')) throw new Error(`checagem: o quadro da prova tem ${exemplos.length} tarefas (esperadas 3 em Aguardar)`);
    checagens.push({ nome: 'instância boa para usar', ok: true, detalhe: '3 exemplos em Aguardar, Vite e servidor respondem' });

    // O fluxo: criar, editar, cancelar.
    const criada = (await api('criar card', 'POST', `/api/projects/${id}/tasks`, {
      title: `Piloto A ${marker}`,
      description: 'Card do piloto de fluxo real: criado, editado e cancelado pelo roteiro. Não começa.',
      start: false,
    })) as { id?: unknown };
    if (typeof criada.id !== 'string') throw new Error('criar card: a resposta não trouxe o id');
    const taskId = criada.id;
    const card = `/api/projects/${id}/tasks/${taskId}`;
    await api('editar card', 'POST', card, { title: `Piloto A editado ${marker}` });
    const aposEditar = (await lista('ver card editado')).find((t) => t.id === taskId);
    if (aposEditar?.title !== `Piloto A editado ${marker}`) throw new Error('ver card editado: o título não mudou na lista');
    await api('cancelar card', 'POST', `${card}/cancel`, { reason: 'piloto: cancelado pelo roteiro' });

    // Estado final: pela tela (lista) e pelo arquivo gravado no projeto da prova (o que vale em disco).
    const depois = (await lista('ver card cancelado')).find((t) => t.id === taskId);
    const raw = fs.readFileSync(path.join(project, '.myco', 'tasks.json'), 'utf8');
    const gravada = (JSON.parse(raw) as Array<{ id: string; title: string; status: string }>).find((t) => t.id === taskId);
    estadoFinal = { tarefa: taskId, naListaDaTela: depois ? depois.status : 'fora da lista', statusNoArquivo: gravada?.status ?? null, tituloNoArquivo: gravada?.title ?? null };
    if (gravada?.status !== 'cancelled') throw new Error(`cancelar card: o arquivo do projeto diz ${gravada?.status ?? 'nada'}`);
    if (gravada.title !== `Piloto A editado ${marker}`) throw new Error('cancelar card: o título gravado não é o editado');
    efeitos = { arquivoDoProjeto: path.join(project, '.myco', 'tasks.json'), tarefasNoArquivo: countBoard(raw, marker), arquivosDaProva: listFiles(root) };
  } catch (err) {
    erro = (err as Error).message;
    // Antes da limpeza (a pasta some): o fim dos logs da prova, para a evidência mostrar o motivo.
    if (sb) {
      for (const name of ['servidor.log', 'vite.log']) {
        const file = path.join(sb.logs, name);
        if (fs.existsSync(file)) erro += `\n--- fim de ${name}\n${fs.readFileSync(file, 'utf8').split('\n').slice(-15).join('\n')}`;
      }
    }
  }

  // Limpeza: só a prova que este roteiro subiu (PID confirmado). A evidência já está fora da temporária.
  const limpeza: Record<string, unknown> = {};
  if (sb && info) {
    const root = info.root;
    const project = sb.state.project ?? null;
    sb.stop();
    limpeza.pastaDaProva = fs.existsSync(root) ? 'ficou' : 'apagada';
    limpeza.projetoDeExemplo = project === null ? 'não criado' : fs.existsSync(project) ? 'ficou' : 'apagado';
  } else {
    limpeza.pastaDaProva = 'nada subiu';
  }

  const realAfter = await readBoard(realDir, marker);
  const isolamento = info
    ? isolationChecks({ sandbox: { root: info.root, home: path.join(info.root, 'home'), serverPort: info.serverPort, vitePort: info.vitePort }, realDir, realBefore, realAfter })
    : [{ nome: 'prova subiu', ok: false, detalhe: 'não subiu: sem as provas de isolamento' } as Check];
  const tudo = erro === null && checagens.every((c) => c.ok) && isolamento.every((c) => c.ok);
  // O cabeçalho traz só a 1ª linha do erro; o fim dos logs fica no estado-final.json.
  const cabecalho = `Piloto ${FLOW}: ${tudo ? 'OK' : 'FALHOU'}${erro ? ` (${erro.split('\n')[0]})` : ''}`;

  fs.writeFileSync(path.join(dir, 'passos.json'), `${JSON.stringify(passos, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'estado-final.json'), `${JSON.stringify({ erro, ...estadoFinal }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'efeitos.json'), `${JSON.stringify(efeitos, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'isolamento.json'), `${JSON.stringify({ quadroReal: { caminho: path.join(realDir, '.myco', 'tasks.json'), antes: realBefore, depois: realAfter }, provas: info, checagens: isolamento }, null, 2)}\n`);
  const linhas = passos.map((p, n) => `| ${n + 1} | ${p.passo} | ${p.metodo} ${p.caminho} | ${p.status} | ${p.ok ? 'sim' : 'não'} |`);
  const iso = isolamento.map((c) => `- ${c.ok ? 'ok' : 'FALHOU'}: ${c.nome} (${c.detalhe})`);
  fs.writeFileSync(
    path.join(dir, 'resumo.md'),
    [
      `# ${cabecalho}`,
      '',
      `- Hora: ${new Date().toString()}`,
      `- Pasta da evidência: ${dir}`,
      `- Prova: ${info ? `${info.root} (servidor ${info.serverPort}, Vite ${info.vitePort})` : 'não subiu'}`,
      `- Limpeza: ${JSON.stringify(limpeza)}`,
      '',
      '## Passos',
      '| # | passo | pedido | status | ok |',
      '|---|---|---|---|---|',
      ...linhas,
      '',
      '## Isolamento',
      ...iso,
      '',
    ].join('\n'),
  );
  // Depois da limpeza: a evidência tem de estar lá (critério de pronto).
  const existe = fs.existsSync(path.join(dir, 'resumo.md'));
  console.log(cabecalho);
  console.log(`Evidência: ${dir} (${existe ? 'gravada' : 'NÃO gravada'})`);
  console.log(`Limpeza: ${JSON.stringify(limpeza)}`);
  return tudo && existe ? 0 : 1;
}

// Encerra explicitamente: o que sobrou aberto não pode segurar o processo depois da evidência gravada.
process.exit(await main());
