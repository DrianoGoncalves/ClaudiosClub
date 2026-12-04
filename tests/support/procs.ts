import { execFile } from 'node:child_process';
import path from 'node:path';

// Os processos vivos cuja linha de comando tem `marca` (um nome de arquivo só do teste): é assim que o teste acha o que ficou da árvore dele,
// o npm, o cmd e o node que ele abriu, sem saber os PIDs. Windows: CIM via PowerShell; Unix: `ps`. Erro na consulta reprova (não vira "nada vivo").
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SCRIPT = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ('*' + $env:MYCO_MARCA + '*') } | ForEach-Object { Write-Output $_.ProcessId }";

export function procsComMarca(marca: string): Promise<number[]> {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
      execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, timeout: 60_000, env: { ...process.env, MYCO_MARCA: marca } }, (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout.split(/\r?\n/).map(Number).filter((n) => Number.isInteger(n) && n > 0));
      });
      return;
    }
    execFile('ps', ['-eo', 'pid=,args='], { timeout: 60_000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(
        stdout
          .split(/\r?\n/)
          .filter((line) => line.includes(marca))
          .map((line) => Number(line.trim().split(/\s+/)[0]))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    });
  });
}
