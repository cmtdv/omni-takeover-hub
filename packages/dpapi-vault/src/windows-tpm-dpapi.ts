import { runWindowsHelper, type VaultProtector } from './windows-dpapi.js';

export class WindowsTpmDpapiProtector implements VaultProtector {
  readonly format = 'windows-dpapi-current-user-tpm';

  constructor() {
    if (process.platform !== 'win32') throw new Error('Windows TPM-backed DPAPI is unavailable');
  }

  protect(plain: Buffer): Promise<Buffer> {
    return runWindowsHelper(tpmScript(true), plain);
  }

  unprotect(ciphertext: Buffer): Promise<Buffer> {
    return runWindowsHelper(tpmScript(false), ciphertext);
  }
}

function tpmScript(writing: boolean): string {
  return `
$ErrorActionPreference = 'Stop'
$writing = ${writing ? '$true' : '$false'}
$key = $null
$rsa = $null
$memory = [System.IO.MemoryStream]::new()
$inputBytes = $null
$entropy = $null
$verifiedEntropy = $null
$result = $null
$wrappedLength = 256
try {
  Add-Type -AssemblyName System.Security
  $provider = [System.Security.Cryptography.CngProvider]::new('Microsoft Platform Crypto Provider')
  $keyName = 'OmniTakeoverHub.Vault.Tpm.v1'
  $openOptions = [System.Security.Cryptography.CngKeyOpenOptions]::Silent
  if ($writing -and ![System.Security.Cryptography.CngKey]::Exists($keyName, $provider, $openOptions)) {
    $params = [System.Security.Cryptography.CngKeyCreationParameters]::new()
    $params.Provider = $provider
    $params.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None
    $params.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Decryption
    $params.Parameters.Add([System.Security.Cryptography.CngProperty]::new(
      'Length', [BitConverter]::GetBytes(2048), [System.Security.Cryptography.CngPropertyOptions]::None
    ))
    try {
      $key = [System.Security.Cryptography.CngKey]::Create([System.Security.Cryptography.CngAlgorithm]::Rsa, $keyName, $params)
    } catch {
      # Another process may have provisioned the same user key.
      $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider, $openOptions)
    }
  } else {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider, $openOptions)
  }
  if ($key.IsMachineKey -or $key.KeySize -ne 2048 -or $key.ExportPolicy -ne [System.Security.Cryptography.CngExportPolicies]::None) {
    throw 'Invalid vault key'
  }
  $rsa = [System.Security.Cryptography.RSACng]::new($key)
  $padding = [System.Security.Cryptography.RSAEncryptionPadding]::OaepSHA256
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  [Console]::OpenStandardInput().CopyTo($memory)
  $inputBytes = $memory.ToArray()
  $output = [Console]::OpenStandardOutput()
  if ($writing) {
    $entropy = [byte[]]::new(32)
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($entropy) } finally { $rng.Dispose() }
    $wrapped = $rsa.Encrypt($entropy, $padding)
    if ($wrapped.Length -ne $wrappedLength) { throw 'Invalid wrapped entropy' }
    $verifiedEntropy = $rsa.Decrypt($wrapped, $padding)
    if ($verifiedEntropy.Length -ne $entropy.Length) { throw 'Invalid vault entropy' }
    $different = 0
    for ($i = 0; $i -lt $entropy.Length; $i++) {
      $different = $different -bor ($entropy[$i] -bxor $verifiedEntropy[$i])
    }
    if ($different -ne 0) { throw 'Vault key round trip failed' }
    $result = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $entropy, $scope)
    $output.Write($wrapped, 0, $wrapped.Length)
  } else {
    if ($inputBytes.Length -le $wrappedLength) { throw 'Invalid vault data' }
    $wrapped = [byte[]]::new($wrappedLength)
    $dpapi = [byte[]]::new($inputBytes.Length - $wrappedLength)
    [Buffer]::BlockCopy($inputBytes, 0, $wrapped, 0, $wrapped.Length)
    [Buffer]::BlockCopy($inputBytes, $wrappedLength, $dpapi, 0, $dpapi.Length)
    $entropy = $rsa.Decrypt($wrapped, $padding)
    if ($entropy.Length -ne 32) { throw 'Invalid vault entropy' }
    $result = [System.Security.Cryptography.ProtectedData]::Unprotect($dpapi, $entropy, $scope)
  }
  $output.Write($result, 0, $result.Length)
  $output.Flush()
} catch {
  exit 1
} finally {
  if ($entropy) { [Array]::Clear($entropy, 0, $entropy.Length) }
  if ($verifiedEntropy) { [Array]::Clear($verifiedEntropy, 0, $verifiedEntropy.Length) }
  if ($inputBytes) { [Array]::Clear($inputBytes, 0, $inputBytes.Length) }
  if ($result) { [Array]::Clear($result, 0, $result.Length) }
  [Array]::Clear($memory.GetBuffer(), 0, $memory.Capacity)
  $memory.Dispose()
  if ($rsa) { $rsa.Dispose() }
  if ($key) { $key.Dispose() }
}
`;
}
