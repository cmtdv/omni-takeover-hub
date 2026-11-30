import { runWindowsHelper } from './windows-dpapi.js';

/**
 * Starts only from a local operator action. The helper requires confirmation on
 * the Windows desktop before it accesses the one clipboard item already present.
 */
export function captureConfirmedClipboard(targetOrigin: string): Promise<Buffer> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Operator clipboard import requires Windows'));
  }
  return runWindowsHelper(script, Buffer.from(targetOrigin, 'utf8'), 30_000);
}

const script = `
$ErrorActionPreference = 'Stop'
$secret = $null
try {
  if (![Environment]::UserInteractive) { exit 1 }
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Security
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class OmniOperatorClipboard {
  [DllImport("user32")] private static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32")] private static extern bool CloseClipboard();
  [DllImport("user32")] private static extern bool EmptyClipboard();
  [DllImport("user32")] private static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32")] private static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("user32", CharSet = CharSet.Unicode)]
  private static extern uint RegisterClipboardFormat(string name);
  [DllImport("user32")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("kernel32")] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32")] private static extern IntPtr GlobalLock(IntPtr handle);
  [DllImport("kernel32")] private static extern UIntPtr GlobalSize(IntPtr handle);
  [DllImport("kernel32")] private static extern bool GlobalUnlock(IntPtr handle);
  [DllImport("kernel32")] private static extern IntPtr GlobalFree(IntPtr handle);

  public static byte[] TakeUnicodeText(IntPtr owner, uint expectedSequence) {
    uint excludeFormat = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
    uint historyFormat = RegisterClipboardFormat("CanIncludeInClipboardHistory");
    IntPtr excludeData = GlobalAlloc(0x42, (UIntPtr)4);
    IntPtr historyData = GlobalAlloc(0x42, (UIntPtr)4);
    try {
      if (excludeFormat == 0 || historyFormat == 0 ||
          excludeData == IntPtr.Zero || historyData == IntPtr.Zero ||
          !OpenClipboard(owner)) {
        throw new InvalidOperationException();
      }
      byte[] text = null;
      try {
        if (GetClipboardSequenceNumber() != expectedSequence) {
          throw new InvalidOperationException();
        }
        IntPtr unicode = GetClipboardData(13); // CF_UNICODETEXT
        if (unicode == IntPtr.Zero) {
          throw new InvalidOperationException();
        }
        ulong size = GlobalSize(unicode).ToUInt64();
        if (size < 2 || size > 65536) {
          throw new InvalidOperationException();
        }
        IntPtr chars = GlobalLock(unicode);
        if (chars == IntPtr.Zero) {
          throw new InvalidOperationException();
        }
        Stopwatch elapsed = Stopwatch.StartNew();
        try {
          int length = 0;
          while (length + 1 < (int)size && Marshal.ReadInt16(chars, length) != 0) {
            length += 2;
          }
          if (length == 0 || length + 1 >= (int)size) {
            throw new InvalidOperationException();
          }
          text = new byte[length];
          Marshal.Copy(chars, text, 0, length);
        } finally {
          GlobalUnlock(unicode);
        }
        if (!EmptyClipboard()) {
          throw new InvalidOperationException();
        }
        if (SetClipboardData(excludeFormat, excludeData) != IntPtr.Zero) {
          excludeData = IntPtr.Zero;
        }
        if (SetClipboardData(historyFormat, historyData) != IntPtr.Zero) {
          historyData = IntPtr.Zero;
        }
        if (elapsed.ElapsedMilliseconds > 100 || excludeData != IntPtr.Zero || historyData != IntPtr.Zero) {
          throw new InvalidOperationException();
        }
        return text;
      } catch {
        if (text != null) Array.Clear(text, 0, text.Length);
        throw;
      } finally {
        CloseClipboard();
      }
    } finally {
      if (excludeData != IntPtr.Zero) GlobalFree(excludeData);
      if (historyData != IntPtr.Zero) GlobalFree(historyData);
    }
  }
}
'@
  $clipboard = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime]
  if ($clipboard::IsHistoryEnabled() -or $clipboard::IsRoamingEnabled()) {
    exit 1
  }
  $sequence = [OmniOperatorClipboard]::GetClipboardSequenceNumber()
  if (!$sequence) { exit 1 }
  $target = [Console]::In.ReadToEnd()
  $choice = [System.Windows.Forms.MessageBox]::Show(
    "Did you just copy the password for the selected credential at $($target)? Importing it will clear the current clipboard item.",
    'OmniTakeover Hub: Import current clipboard',
    [System.Windows.Forms.MessageBoxButtons]::YesNo,
    [System.Windows.Forms.MessageBoxIcon]::Question,
    [System.Windows.Forms.MessageBoxDefaultButton]::Button2
  )
  if ($choice -ne [System.Windows.Forms.DialogResult]::Yes -or
      $clipboard::IsHistoryEnabled() -or $clipboard::IsRoamingEnabled()) {
    exit 1
  }
  $owner = [System.Windows.Forms.Form]::new()
  try {
    $secret = [OmniOperatorClipboard]::TakeUnicodeText($owner.Handle, $sequence)
  } finally {
    $owner.Dispose()
  }
  $encrypted = [System.Security.Cryptography.ProtectedData]::Protect(
    $secret, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  $output = [Console]::OpenStandardOutput()
  $output.Write($encrypted, 0, $encrypted.Length)
  $output.Flush()
} catch {
  exit 1
} finally {
  if ($secret) { [Array]::Clear($secret, 0, $secret.Length) }
}
`;
