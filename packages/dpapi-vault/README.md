# Windows DPAPI vault

`EncryptedDpapiVaultStore` stores the Apple Passwords export in an authenticated, versioned Windows DPAPI file. Run the Hub under the same Windows user that imported the file. The default protector uses DPAPI CurrentUser. Windows controls how it protects that user's DPAPI master key.

`importApplePasswordsCsv(path, true)` explicitly requests overwrite and deletion of the original after the encrypted snapshot is synced and installed. Filesystem snapshots, backups, journaled copies and SSD wear leveling can retain prior data. Use a locally encrypted volume for the export and handle any existing copies separately. The method defaults to retaining the export.

Use `importOperatorClipboard` from the local interactive Windows host and select the destination credential first. Copy the intended password after confirming that Windows clipboard history and cross-device sync are disabled, then invoke the action. Windows displays a local confirmation. If the clipboard changes, privacy settings are enabled, or the clipboard cannot be cleared, the helper rejects the import. The bridge reads one item under the clipboard lock, clears it and sets private formats before releasing the lock. It cannot retroactively alter history created by the application that produced the item.

Secrets from `resolveSecret` are for an in-process vault consumer. Metadata reads return a masked username hint and a flag indicating whether an OTP URI was imported. The test-only AES-GCM protector has a separate format and is available only in the test suite.
