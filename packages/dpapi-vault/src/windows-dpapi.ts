import { spawn } from 'node:child_process';
import { join } from 'node:path';

export interface VaultProtector {
  readonly format: 'windows-dpapi-current-user' | 'windows-dpapi-current-user-tpm' | 'test-only-aes-gcm';
  protect(plain: Buffer): Promise<Buffer>;
  unprotect(ciphertext: Buffer): Promise<Buffer>;
}

export const maxVaultBytes = 32 * 1024 * 1024;

export class WindowsDpapiProtector implements VaultProtector {
  readonly format = 'windows-dpapi-current-user';

  constructor() {
    if (process.platform !== 'win32') {
      throw new Error('Windows current-user DPAPI is unavailable');
    }
  }

  protect(plain: Buffer): Promise<Buffer> {
    return runDpapi('Protect', plain);
  }

  unprotect(ciphertext: Buffer): Promise<Buffer> {
    return runDpapi('Unprotect', ciphertext);
  }
}

function runDpapi(operation: 'Protect' | 'Unprotect', input: Buffer): Promise<Buffer> {
  const script = `
    $ErrorActionPreference = 'Stop'
    $inputBytes = $null
    $result = $null
    $memory = [System.IO.MemoryStream]::new()
    try {
      Add-Type -AssemblyName System.Security
      [Console]::OpenStandardInput().CopyTo($memory)
      $inputBytes = $memory.ToArray()
      $result = [System.Security.Cryptography.ProtectedData]::${operation}(
        $inputBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
      )
      $output = [Console]::OpenStandardOutput()
      $output.Write($result, 0, $result.Length)
      $output.Flush()
    } catch {
      exit 1
    } finally {
      if ($inputBytes) { [Array]::Clear($inputBytes, 0, $inputBytes.Length) }
      if ($result) { [Array]::Clear($result, 0, $result.Length) }
      [Array]::Clear($memory.GetBuffer(), 0, $memory.Capacity)
      $memory.Dispose()
    }
  `;
  return runWindowsHelper(script, input);
}

export function runWindowsHelper(script: string, input: Buffer, timeout = 15_000): Promise<Buffer> {
  if (input.length > maxVaultBytes) {
    return Promise.reject(new Error('Windows vault operation failed'));
  }

  return new Promise<Buffer>((resolve, reject) => {
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodedCommand], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      timeout,
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        USERPROFILE: process.env.USERPROFILE,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        APPDATA: process.env.APPDATA,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        PATH: process.env.PATH,
      },
    });

    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    child.on('error', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; });
    child.stdout.on('error', () => { failed = true; });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxVaultBytes) {
        failed = true;
        chunk.fill(0);
        child.kill();
      } else {
        chunks.push(chunk);
      }
    });
    child.on('close', (code) => {
      try {
        if (failed || code !== 0 || size === 0) {
          reject(new Error('Windows vault operation failed'));
        } else {
          resolve(Buffer.concat(chunks, size));
        }
      } finally {
        for (const chunk of chunks) {
          chunk.fill(0);
        }
      }
    });
    child.stdin.end(input);
  });
}
