import type { VerifiedAuthTarget } from '@omni-hub/shared-types';

export function verifiedTargetIdentifier(target: VerifiedAuthTarget): string | null {
  if (target.kind === 'mobile') {
    return /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(target.appId) ? target.appId : null;
  }
  if (target.kind !== 'web') {
    return null;
  }
  try {
    const url = new URL(target.origin);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === target.origin
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
