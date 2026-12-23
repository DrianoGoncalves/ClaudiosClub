import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../server/root';
import { readLastExit, readSession } from '../server/exitReason';
import { scopeCommand } from '../server/scopeCommand';
import { logEntries, logScript, readTail } from '../server/startPage';
import { mycoHomeOf } from '../server/mycoHome';

// Base dos scripts do dia a dia (daily, daemon, doctor, launcher, autostart). Roda igual no Windows, no macOS e
// no Linux: só Node. O que é do sistema (atalho, registro, login automático) fica nos blocos por plataforma.

export { ROOT };
export const DEFAULT_PORT = 4848;
export const MYCO_HOME = mycoHomeOf();
export const LOG_FILE = path.join(MYCO_HOME, 'logs', 'server.log');
export const RUN_DIR = path.join(MYCO_HOME, 'run');
export const PID_FILE = path.join(RUN_DIR, 'daemon.pid');
export const STOP_FILE = path.join(RUN_DIR, 'daemon.stop');
/** O servidor grava ao sair pelo botão Reiniciar (ou Atualizar): só então o vigia refaz pacote e cliente. */
export const RESTART_FILE = path.join(RUN_DIR, 'daemon.restart');
/** O vigia grava ao subir e a cada 30 s; só a parada de verdade o marca limpo (ver server/exitReason.ts). */
export const SESSION_FILE = path.join(RUN_DIR, 'daemon.session.json');
/** O que o vigia achou da saída anterior (some quando ela foi limpa); a página de início lê. */
export const LAST_EXIT_FILE = path.join(RUN_DIR, 'last-exit.json');
export const BUILT = path.join(ROOT, 'dist', 'client', 'index.html');
export const VITE = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
export const DAEMON = path.join(ROOT, 'scripts', 'daemon.ts');
export const DAILY = path.join(ROOT, 'scripts', 'daily.ts');
export const START_PAGE = path.join(ROOT, 'scripts', 'start.html');
export const LOG_SNAPSHOT = path.join(ROOT, 'scripts', 'log.js');
/** CLI do tsx: roda os scripts .ts de qualquer pasta (atalhos, link myco://, terminal). */
export const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
export const CLAUDE_HOME = process.env.MYCO_CLAUDE_HOME ?? path.join(os.homedir(), '.claude');

/** O mod myco-tap (cota 5h/7d) está instalado ou já gravou dados? */
export function modInstalled(): boolean {
  return fs.existsSync(path.join(CLAUDE_HOME, 'mods', 'myco-tap', 'hooks', 'register.ts')) || fs.existsSync(path.join(MYCO_HOME, 'usage.json'));
}

/** Arquivos de uma pasta, em todos os níveis. */
export function filesUnder(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
}

/**
 * Dependências cujo ponto de entrada sumiu ou não resolve (node_modules pela metade: arquivos apagados, instalação
 * interrompida). Só o que o app importa mais o que roda os scripts; `.package-lock.json` sozinho não percebe isso.
 */
export function brokenDeps(): string[] {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  return [...Object.keys(pkg.dependencies ?? {}), 'vite', 'tsx'].filter((name) => {
    try {
      return !fs.existsSync(fileURLToPath(import.meta.resolve(name)));
    } catch (err) {
      // Pacote só com CSS/fontes (sem entrada JS) não é quebra: só falta de pasta ou de arquivo é.
      return (err as NodeJS.ErrnoException).code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED';
    }
  });
}

/** Arquivos de /assets que o index.html do build pede e não existem em dist/client (build interrompido ou apagado). */
export function brokenBuild(built = BUILT): string[] {
  if (!fs.existsSync(built)) return [];
  const html = fs.readFileSync(built, 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
  return refs.filter((ref) => !fs.existsSync(path.join(path.dirname(built), ref)));
}

/** Sem o build do cliente, ou com ele pela metade, não há tela: isso o vigia refaz até depois de uma queda. */
export function clientMissing(root = ROOT): boolean {
  const built = path.join(root, 'dist', 'client', 'index.html');
  return !fs.existsSync(built) || brokenBuild(built).length > 0;
}

/** O cliente mudou desde o último build? (código, dependências ou config do Vite) */
export function clientChanged(root = ROOT): boolean {
  if (clientMissing(root)) return true;
  const since = fs.statSync(path.join(root, 'dist', 'client', 'index.html')).mtimeMs;
  const under = (dir: string) => (fs.existsSync(dir) ? filesUnder(dir) : []);
  const sources = [
    ...under(path.join(root, 'client')),
    ...under(path.join(root, 'shared')),
    path.join(root, 'vite.config.ts'),
    path.join(root, 'package-lock.json'),
  ];
  return sources.some((f) => (fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0) > since);
}

/** Uma linha no log do Claudio’s Club, com hora local e origem: [AAAA-MM-DD HH:MM:SS] [origem] texto. */
export function appendLog(source: string, line: string): void {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  fs.appendFileSync(LOG_FILE, `[${new Date().toLocaleString('sv-SE')}] [${source}] ${line}\n`);
}

/**
 * Copia o fim do log para scripts/log.js, que a página de início lê quando aberta como arquivo (o navegador não
 * deixa uma página file:// ler o log direto). Pela porta, o servidor entrega o mesmo em /log.js. Leva junto o aviso de saída anterior não
 * limpa (`exit`, de run/last-exit.json), que some quando o Claudio’s Club é parado de propósito. `files` troca os caminhos (só os testes).
 */
export async function writeLogSnapshot(files: { log?: string; snapshot?: string; lastExit?: string } = {}): Promise<void> {
  const entries = logEntries(await readTail(files.log ?? LOG_FILE));
  await fs.promises.writeFile(files.snapshot ?? LOG_SNAPSHOT, logScript(entries, new Date(), readLastExit(files.lastExit ?? LAST_EXIT_FILE))).catch(() => {});
}

/** Porta: --port, depois MYCO_PORT, depois 4848. */
export function portFrom(args: string[]): number {
  const i = args.indexOf('--port');
  const fromArgs = i >= 0 ? Number(args[i + 1]) : 0;
  return fromArgs > 0 ? fromArgs : Number(process.env.MYCO_PORT) || DEFAULT_PORT;
}

/**
 * O PowerShell pelo caminho completo: o link myco://, o vigia e os terminais de outros apps nem sempre têm a pasta
 * dele no PATH. Pelo nome, a leitura da linha de comando voltava vazia, o vigia vivo parecia morto e subia um segundo.
 */
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Linha de comando do processo; vazia se não der para ler (inclusive quando o PowerShell passa do prazo). */
export function commandLine(pid: number, timeoutMs = 10_000): string {
  try {
    if (process.platform === 'win32') {
      return execFileSync(POWERSHELL, ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
      });
    }
    return execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: Math.min(timeoutMs, 5_000) });
  } catch {
    return '';
  }
}

/**
 * O vigia registrado no arquivo de PID:
 * - `running`: vivo, e a linha de comando é a do daemon;
 * - `stopped`: sem arquivo, processo morto, ou o PID foi reaproveitado por outro programa (o sistema reaproveita PIDs);
 * - `unknown`: vivo, mas a linha de comando não pôde ser lida. Com o HDD saturado, o PowerShell passa do prazo; antes isso virava "parado", o `daily:stop`
 *   apagava o arquivo e o `daily:start` subia um segundo vigia, com o primeiro ainda segurando a porta (24/11/2026).
 *   Exceção: o registro é velho demais para ser deste vigia (ver `staleRecord`), e aí é `stopped`. Sem ela, o PID de ontem caía num processo do sistema
 *   depois do boot (System, csrss, MsMpEng: linha de comando vazia sem admin), contava como vigia vivo, e nem o vigia do login nem o botão Iniciar subiam (22/12/2026).
 * `probe` troca as leituras (só os testes).
 */
export type DaemonState = { state: 'running' | 'unknown'; pid: number } | { state: 'stopped'; pid: null };

export interface DaemonProbe {
  readPid?: () => unknown;
  alive?: (pid: number) => boolean;
  cmdline?: (pid: number, timeoutMs: number) => string;
  /** Hora (ms) em que o arquivo de PID foi gravado; null se não der para ler. */
  pidWrittenAt?: () => number | null;
  /** Hora (ms) em que o sistema subiu. */
  bootAt?: () => number;
  /** O último sinal de vida do vigia (`SESSION_FILE`): de qual PID e quando (ms). */
  lastBeat?: () => { pid: number; at: number } | null;
}

/** O vigia grava o sinal de vida a cada 30 s: 10 min sem ele, com o mesmo PID, é vigia morto (folga larga para o disco lento). */
export const BEAT_STALE_MS = 10 * 60_000;
/** Folga na comparação com o boot: o uptime tem resolução de segundos. */
const BOOT_MARGIN_MS = 30_000;

/**
 * Registro que não pode ser do vigia vivo, mesmo sem ler a linha de comando: gravado antes do boot (nenhum processo sobrevive a ele), ou o vigia
 * daquele PID parou de dar sinal de vida. Só decide o caso `unknown`: com a linha de comando legível, ela decide.
 */
function staleRecord(pid: number, now: number, probe: DaemonProbe): boolean {
  const written = probe.pidWrittenAt
    ? probe.pidWrittenAt()
    : (fs.statSync(PID_FILE, { throwIfNoEntry: false })?.mtimeMs ?? null);
  const boot = probe.bootAt ? probe.bootAt() : now - os.uptime() * 1000;
  if (written !== null && written < boot - BOOT_MARGIN_MS) return true;
  const beat = probe.lastBeat ? probe.lastBeat() : lastBeatOf(SESSION_FILE);
  return !!beat && beat.pid === pid && now - beat.at > BEAT_STALE_MS;
}

function lastBeatOf(file: string): { pid: number; at: number } | null {
  const s = readSession(file);
  const at = s ? Date.parse(s.lastBeat) : NaN;
  return s && Number.isFinite(at) ? { pid: s.pid, at } : null;
}

export function daemonState(timeoutMs = 10_000, probe: DaemonProbe = {}, now = Date.now()): DaemonState {
  let pid: unknown;
  try {
    pid = probe.readPid ? probe.readPid() : (JSON.parse(fs.readFileSync(PID_FILE, 'utf8')) as { pid?: unknown }).pid;
  } catch {
    return { state: 'stopped', pid: null };
  }
  if (typeof pid !== 'number' || !(probe.alive ?? isAlive)(pid)) return { state: 'stopped', pid: null };
  const cmd = (probe.cmdline ?? commandLine)(pid, timeoutMs);
  if (!cmd.trim()) return staleRecord(pid, now, probe) ? { state: 'stopped', pid: null } : { state: 'unknown', pid };
  return /daemon\.(ts|mjs)/.test(cmd) ? { state: 'running', pid } : { state: 'stopped', pid: null };
}

/**
 * PID do vigia para quem decide se sobe outro (o `daily:start`, o link myco://, o próprio daemon ao nascer): `unknown` conta como rodando. Na dúvida, não sobe um
 * segundo vigia por cima. Quem encerra (o `daily:stop`) usa `daemonState` e só mata o que confirmou ser o vigia.
 */
export function runningDaemon(probe: DaemonProbe = {}): number | null {
  const d = daemonState(10_000, probe);
  return d.state === 'stopped' ? null : d.pid;
}

/**
 * Linha de comando do vigia. No Linux, com o systemd do usuário disponível, ele sobe num escopo próprio
 * (`systemd-run --user --scope`, em app.slice): sem isso, quem o lançou é dono do cgroup. O link myco:// roda pelo
 * xdg-desktop-portal, e reiniciar ou parar o portal mataria o Claudio’s Club com todas as conversas, que ainda
 * contariam a memória no portal. `--scope` (e não um serviço) faz o systemd-run dar exec no comando: mesmo PID,
 * mesma pasta e o mesmo ambiente (PATH do mise etc.). Função pura: quem decide se o systemd serve é `systemdScopeUsable`.
 * `oom: 'omit'` tira o escopo da lista do systemd-oomd e `keepOnOom` impede o systemd de parar o escopo quando o kernel mata um processo dele (ver
 * server/scopeCommand.ts: o vigia é o que religa o servidor, então precisa sobreviver a quem mata por memória).
 */
export function daemonCommand(
  cmd: string,
  args: string[],
  opts: { platform?: NodeJS.Platform; scope?: boolean; stamp?: number | string; unitPrefix?: string; oom?: 'omit' | 'avoid'; keepOnOom?: boolean } = {},
): { cmd: string; args: string[] } {
  const unit = `${opts.unitPrefix ?? 'app-claudios-'}${opts.stamp ?? Date.now()}`;
  return scopeCommand(cmd, args, { unit, description: "Claudio's Club", ...(opts.oom && { oom: opts.oom }), ...(opts.keepOnOom && { keepOnOom: true }) }, { platform: opts.platform, enabled: !!opts.scope });
}

/** O systemd-run existe e o gerenciador do usuário responde? Prova com um escopo descartável; qualquer falha = não. */
export function systemdScopeUsable(): boolean {
  if (process.platform !== 'linux') return false;
  const probe = daemonCommand('true', [], { scope: true, stamp: `teste-${process.pid}-${Date.now()}` });
  const r = spawnSync(probe.cmd, probe.args, { stdio: 'ignore', timeout: 5_000 });
  return r.status === 0;
}

/** Encerra o vigia e tudo o que ele abriu (servidor, build). No Unix, o vigia é líder do próprio grupo. */
export function stopProcess(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // já saiu
    }
  }
}

/** Abre o endereço no navegador padrão. */
export function openUrl(url: string): void {
  // Windows: o explorer.exe chamado pelo Node não abria nada (nem dava erro); o rundll32 entrega ao navegador padrão.
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

/**
 * PATH para os atalhos do Linux e do macOS: o navegador e o login gráfico não herdam o do terminal, e sem ele o
 * `claude` não é achado. Sai o que o npm acrescenta só durante o script (node_modules/.bin e afins).
 */
export function userPath(): string {
  return (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => d && !/node_modules[\\/]\.bin$|node-gyp-bin$/.test(d))
    .join(path.delimiter);
}

/** Pasta de dados do usuário no Linux, segundo o XDG. */
export function linuxDataDir(): string {
  return process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
}

/** Pasta de aplicativos do usuário no Linux (menu e links). */
export function linuxAppsDir(): string {
  return path.join(linuxDataDir(), 'applications');
}

const LINK_KEY = 'HKCU\\Software\\Classes\\myco';
export const LINUX_LINK_DESKTOP = 'claudios-url.desktop';
export const LINUX_MENU_DESKTOP = 'claudios.desktop';
export const MENU_SHORTCUT = path.join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Claudio’s Club.lnk');

/** O link myco:// (botão Iniciar da página de início) está registrado neste sistema? */
export function launcherInstalled(): boolean {
  if (process.platform === 'win32') {
    return spawnSync('reg', ['query', `${LINK_KEY}\\shell\\open\\command`], { windowsHide: true }).status === 0;
  }
  if (process.platform === 'linux') return fs.existsSync(path.join(linuxAppsDir(), LINUX_LINK_DESKTOP));
  return false;
}

export function desktopEntry(fields: Record<string, string>): string {
  return ['[Desktop Entry]', 'Type=Application', 'Terminal=false', ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join('\n') + '\n';
}

/**
 * Registra o link myco:// que o botão Iniciar da página de início chama: sem ele, o Windows só oferece a Microsoft
 * Store. Uma página não liga programa nenhum sozinha; isto é o mínimo, só no seu usuário, sem administrador e sem
 * atalho (Windows: a chave HKCU\Software\Classes\myco; Linux: um .desktop escondido). Refeito a cada subida, barato e
 * idempotente: pasta movida ou Node trocado seguem valendo. O link só liga o Claudio’s Club (`daily.ts link`, lista
 * fixa de ações) e o navegador pergunta antes. `npm run launcher:remove` tira.
 */
export function registerLink(): void {
  const cmd = [process.execPath, TSX, DAILY, 'link'];
  if (process.platform === 'win32') {
    const reg = (args: string[]) => spawnSync('reg', args, { windowsHide: true, stdio: 'ignore' });
    reg(['add', LINK_KEY, '/ve', '/d', 'URL:Claudio’s Club', '/f']);
    reg(['add', LINK_KEY, '/v', 'URL Protocol', '/d', '', '/f']);
    reg(['add', `${LINK_KEY}\\shell\\open\\command`, '/ve', '/d', [...cmd, '%1'].map((s) => `"${s}"`).join(' '), '/f']);
  } else if (process.platform === 'linux') {
    const dir = linuxAppsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, LINUX_LINK_DESKTOP),
      desktopEntry({
        Name: 'Claudio’s Club (iniciar)',
        // Chamado pelo navegador (xdg-open): o comando, o PATH do terminal e a pasta ficam no script.
        Exec: `${execArg(writeLinuxScript('iniciar', cmd, true))} %u`,
        NoDisplay: 'true',
        MimeType: 'x-scheme-handler/myco;',
      }),
    );
    // Sem xdg-mime ou update-desktop-database, o link pode precisar de um relogin.
    spawnSync('xdg-mime', ['default', LINUX_LINK_DESKTOP, 'x-scheme-handler/myco'], { stdio: 'ignore' });
    spawnSync('update-desktop-database', [dir], { stdio: 'ignore' });
  }
}

export function unregisterLink(): void {
  if (process.platform === 'win32') spawnSync('reg', ['delete', LINK_KEY, '/f'], { windowsHide: true, stdio: 'ignore' });
  else if (process.platform === 'linux') {
    fs.rmSync(path.join(linuxAppsDir(), LINUX_LINK_DESKTOP), { force: true });
    fs.rmSync(linuxScriptPath('iniciar'), { force: true });
  }
}

/** Script que um .desktop chama no Linux (ver writeLinuxScript). */
export function linuxScriptPath(name: string): string {
  return path.join(linuxDataDir(), 'claudios', `${name}.sh`);
}

/** Argumento para a linha Exec de um .desktop: aspas só quando precisa (o xdg-open as repassa literalmente). */
export function execArg(s: string): string {
  return /\s/.test(s) ? `"${s}"` : s;
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Script que o .desktop chama no Linux, sem argumentos. O xdg-open repassa as aspas do Exec literalmente (e o
 * "…/node" com aspas não existe), então aspas, PATH e pasta ficam aqui, no sh. A saída vai para o log do
 * Claudio’s Club, que a página de início mostra: um erro na subida aparece lá.
 */
export function writeLinuxScript(name: string, command: string[], passArgs = false): string {
  const file = linuxScriptPath(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  const body = [
    '#!/bin/sh',
    '# Gerado pelo Claudio’s Club (npm run launcher / npm run autostart); sai com launcher:remove / autostart:remove.',
    `export PATH=${shQuote(userPath())}`,
    `cd ${shQuote(ROOT)} || exit 1`,
    `exec ${command.map(shQuote).join(' ')}${passArgs ? ' "$@"' : ''} >> ${shQuote(LOG_FILE)} 2>&1`,
  ];
  fs.writeFileSync(file, body.join('\n') + '\n');
  fs.chmodSync(file, 0o755);
  return file;
}

/** Roda um script do PowerShell no Windows. Os valores vão em variáveis de ambiente: sem escapar aspas. */
function powershellRun(script: string, env: Record<string, string>): void {
  execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ...env },
    windowsHide: true,
    stdio: 'ignore',
  });
}

export interface WindowsShortcut {
  link: string;
  target: string;
  args?: string;
  cwd?: string;
  description: string;
  /** Minimizado ao abrir (o console do Node fica na barra de tarefas). */
  minimized?: boolean;
}

export function createWindowsShortcut(s: WindowsShortcut): void {
  powershellRun(
    '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:CC_LINK);' +
      ' $s.TargetPath = $env:CC_TARGET; $s.Arguments = $env:CC_ARGS; $s.WorkingDirectory = $env:CC_CWD;' +
      " $s.Description = $env:CC_DESC; if ($env:CC_MIN -eq '1') { $s.WindowStyle = 7 }; $s.Save()",
    {
      CC_LINK: s.link,
      CC_TARGET: s.target,
      CC_ARGS: s.args ?? '',
      CC_CWD: s.cwd ?? '',
      CC_DESC: s.description,
      CC_MIN: s.minimized ? '1' : '0',
    },
  );
}
