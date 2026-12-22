import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Import estático com caminho relativo, em uma ou mais linhas: `import './x'`, `import a from './x'`, `export { a } from './x'`,
 * `export * from './x'`. Não pega o dinâmico `import('./x')`: os hooks não o usam (tests/hookCopy.test.ts confere).
 */
const LOCAL_IMPORT = /\b(?:import|export)\s*(?:[^;'"`]*?\sfrom\s*)?(['"])(\.{1,2}\/[^'"\r\n]*)\1/g;

/**
 * Copia os hooks `entries` de `sourceDir` para `destDir`, junto com os arquivos da mesma pasta que cada um importa (fechamento a partir
 * do próprio arquivo, lido na hora da cópia). A lista e o conteúdo saem da mesma pasta: uma lista que ficou para trás (build antigo) não
 * deixa um import sem arquivo na conversa. Entrada que não existe derruba a cópia, como antes. Import que não pode ser lido, ou que
 * aponta para fora da pasta de origem (`../x`, `./sub/x`), vira aviso em `warn` e o arquivo fica de fora. Devolve os nomes copiados.
 */
export async function copyGuardHooks(sourceDir: string, destDir: string, entries: readonly string[], warn: (message: string) => void): Promise<string[]> {
  const queue = entries.map((file) => ({ file, from: null as string | null }));
  const seen = new Set<string>();
  const copied: string[] = [];
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next.file)) continue;
    seen.add(next.file);
    let text: string;
    try {
      text = await readFile(path.join(sourceDir, next.file), 'utf8');
    } catch (err) {
      if (next.from === null) throw err;
      const why = (err as NodeJS.ErrnoException).code ?? String(err);
      warn(`o hook ${next.from} importa ${next.file}, que não pôde ser lido em ${sourceDir} (${why}): a cópia da conversa ficou sem ele`);
      continue;
    }
    copied.push(next.file);
    for (const match of text.matchAll(LOCAL_IMPORT)) {
      const spec = match[2] ?? '';
      if (!/^\.\/[^/\\]+$/.test(spec)) {
        warn(`o hook ${next.file} importa ${spec}, fora da pasta dos hooks: não entra na cópia da conversa`);
        continue;
      }
      queue.push({ file: spec.slice(2), from: next.file });
    }
  }
  for (const file of copied) await copyFile(path.join(sourceDir, file), path.join(destDir, file));
  return copied;
}
