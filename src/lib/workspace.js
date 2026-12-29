'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_COMMAND_OUTPUT = 60_000;
const AUTO_PROGRAMS = new Set(['node', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'pnpm', 'pnpm.cmd', 'python', 'python.exe', 'py', 'git', 'git.exe']);

function resolveInside(root, relativePath = '.') {
  if (typeof relativePath !== 'string' || relativePath.includes('\0')) {
    throw new Error('Ungültiger Pfad.');
  }
  if (path.isAbsolute(relativePath)) throw new Error('Nur relative Pfade sind erlaubt.');
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relativePath || '.');
  const comparisonRoot = `${resolvedRoot.toLowerCase()}${path.sep}`;
  const comparison = resolved.toLowerCase();
  if (comparison !== resolvedRoot.toLowerCase() && !comparison.startsWith(comparisonRoot)) {
    throw new Error('Der Pfad verlässt den Aufgabenordner.');
  }
  return resolved;
}

function sanitizeProgram(program, unattended = false) {
  if (typeof program !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(program)) {
    throw new Error('Das Programm muss ein einfacher Programmname ohne Pfad sein.');
  }
  if (unattended && !AUTO_PROGRAMS.has(program.toLowerCase())) {
    throw new Error(`Unbeaufsichtigt nicht erlaubt: ${program}`);
  }
  return program;
}

async function listFiles(root, relativePath = '.') {
  const directory = resolveInside(root, relativePath);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries.slice(0, 200)) {
    const itemPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(`${entry.name}/`);
    } else {
      const stat = await fs.stat(itemPath);
      result.push(`${entry.name} (${stat.size} Bytes)`);
    }
  }
  return result.join('\n') || '(leer)';
}

async function readFile(root, relativePath) {
  const filename = resolveInside(root, relativePath);
  const stat = await fs.stat(filename);
  if (stat.size > MAX_FILE_BYTES) throw new Error('Datei ist größer als 2 MB.');
  return fs.readFile(filename, 'utf8');
}

async function writeFile(root, relativePath, content, append = false) {
  const filename = resolveInside(root, relativePath);
  const body = String(content ?? '');
  if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new Error('Inhalt ist größer als 2 MB.');
  await fs.mkdir(path.dirname(filename), { recursive: true });
  if (append) await fs.appendFile(filename, body, 'utf8');
  else await fs.writeFile(filename, body, 'utf8');
  return `${relativePath} gespeichert (${Buffer.byteLength(body)} Bytes).`;
}

async function replaceInFile(root, relativePath, search, replacement) {
  if (!String(search || '')) throw new Error('Der Suchtext darf nicht leer sein.');
  const current = await readFile(root, relativePath);
  const index = current.indexOf(String(search));
  if (index < 0) throw new Error('Der exakte Suchtext wurde nicht gefunden.');
  if (current.indexOf(String(search), index + String(search).length) >= 0) {
    throw new Error('Der Suchtext kommt mehrfach vor; bitte mehr Kontext angeben.');
  }
  const updated = current.slice(0, index) + String(replacement ?? '') + current.slice(index + String(search).length);
  await writeFile(root, relativePath, updated);
  return `${relativePath} gezielt geändert.`;
}

function runCommand(root, action, unattended = false) {
  const program = sanitizeProgram(action.program, unattended);
  const args = Array.isArray(action.args) ? action.args.map(String) : [];
  if (args.length > 100 || args.some((arg) => arg.length > 4000 || arg.includes('\0'))) {
    throw new Error('Ungültige oder zu lange Argumentliste.');
  }
  const cwd = resolveInside(root, action.cwd || '.');

  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(path|systemroot|windir|comspec|temp|tmp|pathext|userprofile|home|localappdata|appdata|programfiles|programfiles\(x86\))$/i.test(name)
        )),
        CI: '1', NO_COLOR: '1'
      }
    });
    let output = '';
    let clipped = false;
    const append = (chunk) => {
      if (output.length >= MAX_COMMAND_OUTPUT) {
        clipped = true;
        return;
      }
      output += chunk.toString().slice(0, MAX_COMMAND_OUTPUT - output.length);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', reject);
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        output: `${output.trim()}${clipped ? '\n… Ausgabe gekürzt' : ''}`,
        signal: signal || null
      });
    });
  });
}

async function snapshotWorkspace(root) {
  const lines = [];
  let used = 0;
  async function walk(directory, prefix = '') {
    if (lines.length >= 60 || used >= 35_000) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (lines.length >= 60 || used >= 35_000) break;
      const absolute = path.join(directory, entry.name);
      const relative = path.join(prefix, entry.name).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (!['node_modules', '.git', 'dist', 'build'].includes(entry.name)) await walk(absolute, relative);
      } else {
        const stat = await fs.stat(absolute);
        if (stat.size > 100_000) {
          lines.push(`--- ${relative} (${stat.size} Bytes, nicht eingeblendet) ---`);
          continue;
        }
        try {
          const content = await fs.readFile(absolute, 'utf8');
          const excerpt = content.slice(0, 6000);
          used += excerpt.length;
          lines.push(`--- ${relative} ---\n${excerpt}`);
        } catch {
          lines.push(`--- ${relative} (binär) ---`);
        }
      }
    }
  }
  await walk(root);
  return lines.join('\n\n').slice(0, 35_000) || '(Arbeitsordner leer)';
}

module.exports = {
  AUTO_PROGRAMS,
  listFiles,
  readFile,
  replaceInFile,
  resolveInside,
  runCommand,
  sanitizeProgram,
  snapshotWorkspace,
  writeFile
};
