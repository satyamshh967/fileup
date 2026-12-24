#!/usr/bin/env node
/**
 * Starts the signaling server and the web client together, on any OS.
 *
 *   npm run dev                      server (3001) + client (5173)
 *   npm run dev -- --compression     also the optional Python service (5050)
 *
 * Ctrl+C stops everything. If one process exits, the others are stopped too.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const withCompression = process.argv.includes('--compression');

const missing = ['server', 'client'].filter((dir) => !fs.existsSync(path.join(ROOT, dir, 'node_modules')));
if (missing.length) {
  console.error(`Dependencies are not installed for: ${missing.join(', ')}.\nRun "npm run setup" first.`);
  process.exit(1);
}

const COLORS = { server: 36, client: 35, compression: 33 };
const services = [
  { name: 'server', cmd: process.execPath, args: [path.join(ROOT, 'server', 'src', 'server.js')], cwd: ROOT },
  {
    name: 'client',
    cmd: process.execPath,
    args: [path.join(ROOT, 'client', 'node_modules', 'vite', 'bin', 'vite.js')],
    cwd: path.join(ROOT, 'client')
  }
];
if (withCompression) {
  services.push({
    name: 'compression',
    cmd: process.platform === 'win32' ? 'python' : 'python3',
    args: [path.join(ROOT, 'python-compression', 'compression_service.py')],
    cwd: ROOT
  });
}

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const tag = (name) => {
  const label = `[${name}]`.padEnd(14);
  return useColor ? `\x1b[${COLORS[name]}m${label}\x1b[0m` : label;
};

function pipe(stream, name, out) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) out.write(`${tag(name)} ${line}\n`);
  });
  stream.on('end', () => {
    if (buffer) out.write(`${tag(name)} ${buffer}\n`);
  });
}

const children = [];
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && !child.killed) child.kill();
  }
  setTimeout(() => process.exit(code), 500).unref();
}

for (const svc of services) {
  const child = spawn(svc.cmd, svc.args, {
    cwd: svc.cwd,
    // Children write to a pipe, so tell them explicitly whether to use colour.
    // (Some libraries treat any FORCE_COLOR value, even "0", as "on".)
    env: useColor ? { ...process.env, FORCE_COLOR: '1' } : { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(child);
  pipe(child.stdout, svc.name, process.stdout);
  pipe(child.stderr, svc.name, process.stderr);
  child.on('error', (err) => {
    console.error(`${tag(svc.name)} failed to start: ${err.message}`);
    shutdown(1);
  });
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    console.error(`${tag(svc.name)} exited (${signal || `code ${code}`}); stopping the others.`);
    shutdown(code || 1);
  });
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
