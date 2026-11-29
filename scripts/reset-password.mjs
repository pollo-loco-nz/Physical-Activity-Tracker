#!/usr/bin/env node
// Reset a user's password in the local or live (--remote) Cloudflare D1 database.
// Usage:
//   node scripts/reset-password.mjs --remote --username alice
//   node scripts/reset-password.mjs --remote --username alice --generate
//   node scripts/reset-password.mjs --local --username alice --password "newpassword"

import { randomBytes, pbkdf2Sync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_JS = resolve(ROOT, 'node_modules/wrangler/bin/wrangler.js');

function readWranglerConfig() {
  const tomlPath = resolve(ROOT, 'wrangler.toml');
  const defaults = { databaseName: 'move-club', iterations: 10000 };
  if (!existsSync(tomlPath)) return defaults;
  const text = readFileSync(tomlPath, 'utf8');
  const dbMatch = text.match(/database_name\s*=\s*"([^"]+)"/);
  const iterMatch = text.match(/PBKDF2_ITERATIONS\s*=\s*"(\d+)"/);
  return {
    databaseName: dbMatch?.[1] || defaults.databaseName,
    iterations: Math.min(Number(iterMatch?.[1]) || defaults.iterations, 100000),
  };
}

function printHelp() {
  console.log(`Usage: npm run reset-password -- (--local | --remote) --username <name> [options]

Options:
  --local               Target the local Wrangler D1 database
  --remote              Target the live Cloudflare D1 database
  -u, --username <name> Username to reset (case-insensitive)
  -p, --password <pw>   New password (min 8 chars; prompted if omitted)
  -g, --generate        Generate a random 16-character temporary password
  -y, --yes             Skip confirmation prompt for --remote
  -h, --help            Show this help message`);
}

function parseArgs(argv) {
  const opts = { local: false, remote: false, username: '', password: '', generate: false, yes: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--local') opts.local = true;
    else if (a === '--remote') opts.remote = true;
    else if (a === '--generate' || a === '-g') opts.generate = true;
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--username' || a === '-u') opts.username = argv[++i] ?? '';
    else if (a === '--password' || a === '-p') opts.password = argv[++i] ?? '';
    else if (!a.startsWith('-') && !opts.username) opts.username = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function hashPassword(password, iterations) {
  const salt = randomBytes(16);
  const derived = pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex');
  return `pbkdf2$${iterations}$${salt.toString('hex')}$${derived}`;
}

function generateTempPassword() {
  // URL-safe, unambiguous characters (avoiding l/1/I and 0/O).
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%';
  const bytes = randomBytes(16);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

function runD1(databaseName, targetFlag, sql) {
  const args = ['d1', 'execute', databaseName, targetFlag, '--yes', '--json', '--command', sql];
  const res = existsSync(WRANGLER_JS)
    ? spawnSync(process.execPath, [WRANGLER_JS, ...args], { cwd: ROOT, encoding: 'utf8' })
    : spawnSync('npx', ['wrangler', ...args], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });

  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(detail || `wrangler exited with status ${res.status}`);
  }

  const out = res.stdout || '';
  const start = out.indexOf('[');
  const end = out.lastIndexOf(']');
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Unexpected wrangler JSON output:\n${out}`);
  }
  return JSON.parse(out.slice(start, end + 1));
}

async function promptLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.local === opts.remote) {
    throw new Error('Specify exactly one of --local or --remote.');
  }
  const username = opts.username.trim().toLowerCase();
  if (!username || !/^[a-z0-9_]+$/.test(username)) {
    throw new Error('Provide a valid --username (letters, numbers, and _ only).');
  }
  if (opts.password && opts.generate) {
    throw new Error('Use either --password or --generate, not both.');
  }

  let password = opts.password;
  if (opts.generate) {
    password = generateTempPassword();
  } else if (!password) {
    password = await promptLine(`New password for "${username}" (min 8 chars): `);
  }
  if (password.length < 8) {
    throw new Error('Password must be at least 8 characters.');
  }

  const { databaseName, iterations } = readWranglerConfig();
  const targetFlag = opts.remote ? '--remote' : '--local';

  const lookup = runD1(
    databaseName,
    targetFlag,
    `SELECT id, username, display_name FROM users WHERE username = '${username}' LIMIT 1;`
  );
  const user = lookup[0]?.results?.[0];
  if (!user) {
    throw new Error(`User "${username}" was not found in the ${opts.remote ? 'remote' : 'local'} database.`);
  }

  if (opts.remote && !opts.yes) {
    const answer = await promptLine(
      `Reset password and log out active sessions for "${user.username}" (${user.display_name}) on LIVE (${databaseName})? (y/N) `
    );
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log('Aborted.');
      return;
    }
  }

  const hash = hashPassword(password, iterations);
  const userId = Number(user.id);
  runD1(
    databaseName,
    targetFlag,
    `UPDATE users SET password_hash = '${hash}' WHERE id = ${userId}; DELETE FROM sessions WHERE user_id = ${userId};`
  );

  console.log(`Password updated and active sessions cleared for "${user.username}" (${targetFlag}).`);
  if (opts.generate) {
    console.log(`Temporary password: ${password}`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
