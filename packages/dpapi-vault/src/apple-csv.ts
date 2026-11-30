import { parse } from 'csv-parse/sync';

export interface AppleCredential {
  label: string;
  origins: string[];
  username: string;
  password: string;
  otpAuth?: string;
}

export function normalizeWebOrigins(urls: string): string[] {
  const origins = new Set<string>();
  for (const value of urls.trim().split(/[\s,]+(?=https?:\/\/)/i)) {
    try {
      if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) {
        throw new Error();
      }
      const url = new URL(value);
      if (url.username || url.password) {
        throw new Error();
      }
      origins.add(url.origin);
    } catch {
      throw new Error('Apple Passwords export contains an invalid web URL');
    }
  }
  return Array.from(origins).sort();
}

function parseRows(csv: Buffer): string[][] {
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(csv);
    return parse(source, { skip_empty_lines: true, max_record_size: 1024 * 1024 }) as string[][];
  } catch {
    throw new Error('Invalid Apple Passwords CSV format');
  }
}

export function parseApplePasswordsCsv(csv: Buffer): AppleCredential[] {
  const [header = [], ...rows] = parseRows(csv);
  const names = header.map((column) => column.trim().toLowerCase());
  const indexes = Object.fromEntries(names.map((name, index) => [name, index]));
  if (new Set(names).size !== names.length ||
      !['title', 'url', 'username', 'password'].every((name) => Object.hasOwn(indexes, name))) {
    throw new Error('Invalid Apple Passwords CSV header');
  }

  return rows.map((row) => {
    const label = row[indexes.title];
    const username = row[indexes.username];
    const password = row[indexes.password];
    const otpAuth = row[indexes.otpauth]?.trim() || undefined;
    const origins = normalizeWebOrigins(row[indexes.url]);
    if (!password || (otpAuth && !/^otpauth:\/\/totp\//i.test(otpAuth))) {
      throw new Error('Invalid Apple Passwords credential record');
    }
    return { label: label || origins[0], origins, username, password, otpAuth };
  });
}
