#!/usr/bin/env node
// Fails (exit 1) when the repo contains signs of injected or obfuscated code.
// Runs before `npm start` / `npm run build` and in CI. Plain Node, no dependencies.
// The patterns below are written as regexes so this file does not match itself.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename, extname } from 'node:path';

const SELF = 'scripts/check-integrity.mjs';
const MAX_LINE = 1000;
const SKIP_EXT = new Set(['.md', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg', '.bmp', '.avif',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const PATTERNS = [
  [/parseInt\s*\(\s*0x/, 'parseInt of a hex literal'],
  [/String\s*\.\s*fromCharCode/, 'fromCharCode call'],
  [/\beval\s*\(/, 'eval call'],
  [/\bnew\s+Function\s*\(/, 'new Function call'],
  [/child[_]process/, 'child process module', SELF], // the third item: the one file allowed to use it
  [/[0-9a-fA-F]{201,}/, 'hex string over 200 characters']
];

// Tracked files; without git (e.g. a Vercel/Render build with no .git) scan the folder instead.
function listFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return { files: out.split('\0').filter(Boolean), fromGit: true };
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const rel = dir === '.' ? name : `${dir}/${name}`;
        if (statSync(rel).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(rel); } else files.push(rel);
      }
    };
    walk('.');
    return { files, fromGit: false };
  }
}

const problems = [];
const report = (file, line, msg) => problems.push(`${file}${line ? `:${line}` : ''}  ${msg}`);
const { files, fromGit } = listFiles();

for (const file of files) {
  const name = basename(file);
  if (fromGit && /^\.env(\..+)?$/.test(name) && name !== '.env.example') report(file, 0, 'environment file is tracked by git');
  if (file === 'init') report(file, 0, 'unexpected file "init" at the repo root');
  if (name === 'package-lock.json' || SKIP_EXT.has(extname(name).toLowerCase()) || !existsSync(file)) continue;

  const text = readFileSync(file, 'utf8');
  if (text.includes('\0')) continue; // binary
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.length > MAX_LINE) report(file, i + 1, `line is ${line.length} characters (max ${MAX_LINE}): ${line.trim().slice(0, 80)}`);
    for (const [re, label, allowedIn] of PATTERNS) {
      if (file !== allowedIn && re.test(line)) report(file, i + 1, `${label}: ${line.trim().slice(0, 80)}`);
    }
  });

  if (name === 'package.json') {
    const scripts = JSON.parse(text).scripts || {};
    for (const [key, cmd] of Object.entries(scripts)) {
      if (['preinstall', 'install', 'postinstall', 'prepare'].includes(key)) report(file, 0, `install-time script "${key}": ${cmd}`);
      if (/\binit\b/.test(cmd)) report(file, 0, `script "${key}" references init: ${cmd}`);
    }
  }
}

if (problems.length) {
  console.error(`Integrity check FAILED (${problems.length} problem${problems.length > 1 ? 's' : ''}):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`Integrity check passed (${files.length} files${fromGit ? '' : ', no git: scanned the folder'}).`);
