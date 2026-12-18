#!/usr/bin/env node
// Regenerate the README contributors block from the GitHub contributors API.
//
// The README block is delimited by HTML comments so this script can be run
// locally or by the Contributors GitHub Actions workflow without touching the
// rest of the file. Output is deterministic so an up-to-date README produces no
// diff or commit.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..', '..');
const README_PATH = process.env.CONTRIBUTORS_README || join(ROOT_DIR, 'README.md');
const REPO = process.env.GITHUB_REPOSITORY || 'd-kavinraja/openbridge';
const START_MARKER = '<!-- contributors:start -->';
const END_MARKER = '<!-- contributors:end -->';
const MAX_PAGES = 10;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function contributionLabel(count) {
  return `${count} contribution${count === 1 ? '' : 's'}`;
}

export function renderContributorsBlock(contributors) {
  if (!contributors.length) {
    throw new Error('GitHub contributors API returned no contributors');
  }
  const lines = ['<p align="center">'];
  for (const contributor of contributors) {
    const login = escapeHtml(contributor.login);
    const href = escapeHtml(contributor.html_url || `https://github.com/${contributor.login}`);
    const avatar = escapeHtml(contributor.avatar_url);
    const title = escapeHtml(`${contributor.login} (${contributionLabel(contributor.contributions)})`);
    lines.push(`  <a href="${href}" title="${title}">`);
    lines.push(`    <img src="${avatar}" width="64" height="64" alt="${login}" loading="lazy">`);
    lines.push('  </a>');
  }
  lines.push('</p>');
  return lines.join('\n');
}

export function replaceContributorsBlock(readme, block) {
  const start = readme.indexOf(START_MARKER);
  const end = readme.indexOf(END_MARKER);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`README is missing the ${START_MARKER} / ${END_MARKER} markers`);
  }
  return `${readme.slice(0, start + START_MARKER.length)}\n${block}\n${readme.slice(end)}`;
}

async function fetchContributors() {
  const token = String(process.env.GITHUB_TOKEN || '').trim();
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'openbridge-contributors-readme',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const byLogin = new Map();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `https://api.github.com/repos/${REPO}/contributors?per_page=100&page=${page}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 300);
      throw new Error(`GitHub contributors API failed (${res.status}): ${detail}`);
    }
    const payload = await res.json();
    if (!Array.isArray(payload)) {
      throw new Error('GitHub contributors API returned an unexpected response');
    }
    for (const item of payload) {
      if (!item || !item.login || item.type === 'Bot' || /\[bot\]$/i.test(item.login)) continue;
      const contributions = Number(item.contributions) || 0;
      if (contributions <= 0) continue;
      const key = item.login.toLowerCase();
      const previous = byLogin.get(key);
      if (!previous || contributions > previous.contributions) {
        byLogin.set(key, {
          login: String(item.login),
          contributions,
          avatar_url: String(item.avatar_url || ''),
          html_url: String(item.html_url || `https://github.com/${item.login}`),
        });
      }
    }
    if (payload.length < 100) break;
  }

  return [...byLogin.values()].sort(
    (a, b) => b.contributions - a.contributions || a.login.localeCompare(b.login),
  );
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const contributors = await fetchContributors();
  const block = renderContributorsBlock(contributors);
  const readme = await readFile(README_PATH, 'utf8');
  const next = replaceContributorsBlock(readme, block);

  if (next === readme) {
    console.log(`Contributors block is up to date (${contributors.length} contributors).`);
    return;
  }
  if (checkOnly) {
    console.error(`Contributors block is out of date (${contributors.length} contributors).`);
    process.exitCode = 1;
    return;
  }
  await writeFile(README_PATH, next);
  console.log(`Updated contributors block (${contributors.length} contributors).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message || String(err));
    process.exitCode = 1;
  });
}
