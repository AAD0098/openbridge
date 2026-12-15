// src/version.js — single source of truth for the CLI/UI version.
// Always read package.json at runtime so `--version`, the preflight badge and
// user-agent strings can never drift from package.json.

import { readFileSync } from 'node:fs';

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    return version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const PACKAGE_VERSION = readPackageVersion();
export const VERSION = PACKAGE_VERSION;
