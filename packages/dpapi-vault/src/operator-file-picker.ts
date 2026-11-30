import { runWindowsHelper } from './windows-dpapi.js';

export async function chooseAppleExport(): Promise<string | null> {
  if (process.platform !== 'win32') {
    throw new Error('The Apple Passwords export picker requires Windows');
  }
  const response = await runWindowsHelper(`
    $ErrorActionPreference = 'Stop'
    try {
      if (![Environment]::UserInteractive) { exit 1 }
      Add-Type -AssemblyName System.Windows.Forms
      $picker = [System.Windows.Forms.OpenFileDialog]::new()
      try {
        $picker.Title = 'OmniTakeover Hub: Select an Apple Passwords export'
        $picker.Filter = 'Apple Passwords export (*.csv)|*.csv'
        $picker.CheckFileExists = $true
        $picker.Multiselect = $false
        $response = if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
          'path:' + $picker.FileName
        } else { 'cancelled' }
      } finally {
        $picker.Dispose()
      }
      $bytes = [Text.Encoding]::UTF8.GetBytes($response)
      $stream = [Console]::OpenStandardOutput()
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush()
    } catch {
      exit 1
    }
  `, Buffer.alloc(0), 120_000);
  const selection = response.toString('utf8');
  return selection.startsWith('path:') ? selection.slice(5) : null;
}
