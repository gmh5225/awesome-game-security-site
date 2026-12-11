import { describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEV_TRACE_LIMIT, devReaderState, retainDevTrace } from '../scripts/dev-lifecycle';

const script = path.resolve('scripts/dev-lifecycle.ts');
const record = (name: string, size = 120) => JSON.stringify([{ name, args: { text: 'x'.repeat(size) } }]) + '\n';
const idle = async () => 'idle' as const;
const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

async function fixture(task: (root: string, trace: string, work: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ags-dev-lifecycle-test-'));
  const trace = path.join(root, '.next/dev/trace');
  const work = path.join(root, 'work');
  try {
    await mkdir(path.join(root, '.next/dev/cache/turbopack'), { recursive: true });
    await mkdir(work);
    await writeFile(path.join(root, '.next/BUILD_ID'), 'current-production-build');
    await writeFile(path.join(root, '.next/dev/cache/turbopack/current'), 'current-development-cache');
    await writeFile(trace, record('previous-session').repeat(10));
    await task(root, trace, work);
    expect(await readFile(path.join(root, '.next/BUILD_ID'), 'utf8')).toBe('current-production-build');
    expect(await readFile(path.join(root, '.next/dev/cache/turbopack/current'), 'utf8')).toBe('current-development-cache');
  } finally { await rm(root, { recursive: true, force: true }); }
}

function completeRecords(text: string): unknown[] {
  expect(text.endsWith('\n')).toBe(true);
  return text.trimEnd().split('\n').map(line => JSON.parse(line));
}

describe('bounded development trace retention', () => {
  test('many sessions keep complete recent JSONL within the limit without archives', async () => {
    await fixture(async (root, trace, work) => {
      const sizes: number[] = [];
      for (let round = 0; round < 8; round++) {
        await appendFile(trace, record(`session-${round}`).repeat(5));
        expect(await retainDevTrace(root, work, { maximum: 512, readerProbe: idle })).toBe('trimmed');
        const result = await readFile(trace, 'utf8');
        expect(Buffer.byteLength(result)).toBeLessThanOrEqual(512);
        expect(completeRecords(result).length).toBeGreaterThan(1);
        expect(result).toContain(`session-${round}`);
        expect(result.match(/ags-dev-trace-retention/g)).toHaveLength(1);
        expect(await readdir(work)).toEqual([]);
        expect((await readdir(path.dirname(trace))).sort()).toEqual(['cache', 'trace']);
        sizes.push(Buffer.byteLength(result));
      }
      console.log(`Dev trace fixture bytes: ${JSON.stringify(sizes)}`);
    });
  });

  test('oversized records and an interrupted JSONL write become a bounded diagnostic', async () => {
    await fixture(async (root, trace, work) => {
      await writeFile(trace, record('oversized', 4096) + '[{"incomplete":');
      expect(await retainDevTrace(root, work, { maximum: 512, readerProbe: idle })).toBe('trimmed');
      const result = await readFile(trace, 'utf8');
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(512);
      expect(completeRecords(result)).toHaveLength(1);
      expect(result).toContain('Older, oversized, or incomplete records omitted');
    });
  });

  test('an active reader or an inconclusive reader check preserves all existing bytes', async () => {
    await fixture(async (root, trace, work) => {
      const before = await readFile(trace);
      expect(await retainDevTrace(root, work, { maximum: 512, readerProbe: async () => 'active' })).toBe('active');
      expect(await readFile(trace)).toEqual(before);
      expect(await retainDevTrace(root, work, { maximum: 512, readerProbe: async () => 'unknown' })).toBe('unverified');
      expect(await readFile(trace)).toEqual(before);
      expect(await readdir(work)).toEqual([]);
    });
  });

  test('a real open descriptor outside the wrapper prevents retention', async () => {
    await fixture(async (root, trace, work) => {
      const child = spawn('node', ['-e', 'require("node:fs").openSync(process.argv[1], "r"); process.stdout.write("ready"); setInterval(() => {}, 1000);', trace], { stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject);
          child.stdout!.once('data', () => resolve());
        });
        const before = await readFile(trace);
        const state = await devReaderState(path.dirname(trace));
        // Missing lsof also conservatively preserves the trace.
        expect(['active', 'unknown']).toContain(state);
        expect(['active', 'unverified']).toContain(await retainDevTrace(root, work, { maximum: 512 }));
        expect(await readFile(trace)).toEqual(before);
      } finally {
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        child.kill('SIGKILL');
        await closed;
      }
    });
  }, 15_000);

  test('a file that changes during inspection is preserved and the temporary copy is removed', async () => {
    await fixture(async (root, trace, work) => {
      let checks = 0;
      const probe = async () => {
        if (++checks === 2) await appendFile(trace, record('concurrent-write'));
        return 'idle' as const;
      };
      expect(await retainDevTrace(root, work, { maximum: 512, readerProbe: probe })).toBe('changed');
      expect(await readFile(trace, 'utf8')).toContain('concurrent-write');
      expect((await stat(trace)).size).toBeGreaterThan(512);
      expect(await readdir(work)).toEqual([]);
    });
  });

  test('a symlinked trace is never followed or replaced', async () => {
    await fixture(async (root, trace, work) => {
      const outside = path.join(root, 'unrelated-trace');
      const original = record('unrelated').repeat(10);
      await writeFile(outside, original);
      await rm(trace);
      await symlink(outside, trace);
      expect(await retainDevTrace(root, work, { maximum: 512, readerProbe: idle })).toBe('unsafe');
      expect(await readFile(outside, 'utf8')).toBe(original);
    });
  });
});

async function fakeNext(root: string) {
  const filename = path.join(root, 'node_modules/next/dist/bin/next');
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, `
const fs = require('node:fs');
const trace = '.next/dev/trace';
fs.writeFileSync('startup-bytes', String(fs.statSync(trace).size));
fs.writeFileSync('arguments.json', JSON.stringify(process.argv.slice(2)));
const line = JSON.stringify([{name: 'fake-next-only', args: {text: 'x'.repeat(1024)}}]) + '\\n';
fs.appendFileSync(trace, line.repeat(1200));
if (process.argv.includes('--fixture-wait')) {
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  fs.writeFileSync('fixture-ready', String(process.pid));
  setInterval(() => {}, 1000);
} else process.exit(process.argv.includes('--fixture-fail') ? 7 : 0);
`);
}

function launch(root: string, args: string[] = []) {
  const child = spawn(process.execPath, [script, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', chunk => { output = (output + chunk).slice(-4000); });
  child.stderr!.on('data', chunk => { output = (output + chunk).slice(-4000); });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, output }));
  });
  return { child, closed };
}

async function ready(root: string, child: ChildProcess) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await stat(path.join(root, 'fixture-ready')); return; } catch { /* The fixture child is starting. */ }
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('The fixture wrapper exited before readiness.');
    await pause(30);
  }
  throw new Error('The fixture child did not become ready.');
}

async function boundedTrace(root: string, trace: string) {
  expect(Number(await readFile(path.join(root, 'startup-bytes'), 'utf8'))).toBeLessThanOrEqual(DEV_TRACE_LIMIT);
  expect((await stat(trace)).size).toBeLessThanOrEqual(DEV_TRACE_LIMIT);
  completeRecords(await readFile(trace, 'utf8'));
  const work = path.join(root, 'node_modules/.cache/ags-dev-lifecycle/work');
  expect(await readdir(work).catch(() => [])).toEqual([]);
}

describe('development wrapper with a tiny fake Next executable', () => {
  test('normal and error exits retain diagnostics and preserve the child exit code and arguments', async () => {
    await fixture(async (root, trace) => {
      await fakeNext(root);
      await writeFile(trace, record('stale-trace', 1024).repeat(1200));
      for (const fail of [false, true]) {
        const args = ['--port', '3999', ...(fail ? ['--fixture-fail'] : [])];
        const result = await launch(root, args).closed;
        expect(result.code, result.output).toBe(fail ? 7 : 0);
        expect(await readFile(path.join(root, 'arguments.json'), 'utf8')).toBe(JSON.stringify(['dev', ...args]));
        await boundedTrace(root, trace);
      }
    });
  }, 30_000);

  test('SIGINT and SIGTERM wait for the child and then retain the trace', async () => {
    await fixture(async (root, trace) => {
      await fakeNext(root);
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        await rm(path.join(root, 'fixture-ready'), { force: true });
        const running = launch(root, ['--fixture-wait']);
        try {
          await ready(root, running.child);
          running.child.kill(signal);
          const result = await running.closed;
          expect(result.code, result.output).toBe(signal === 'SIGINT' ? 130 : 143);
          await boundedTrace(root, trace);
        } finally {
          if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGKILL');
          await running.closed;
        }
      }
    });
  }, 30_000);

  test('the next invocation recovers a trace left by a forcibly killed wrapper and child', async () => {
    await fixture(async (root, trace) => {
      await fakeNext(root);
      const running = launch(root, ['--fixture-wait']);
      let fakePid: number | undefined;
      try {
        await ready(root, running.child);
        fakePid = Number(await readFile(path.join(root, 'fixture-ready'), 'utf8'));
        running.child.kill('SIGKILL');
        process.kill(fakePid, 'SIGKILL');
        await running.closed;
        expect((await stat(trace)).size).toBeGreaterThan(DEV_TRACE_LIMIT);
        const result = await launch(root).closed;
        expect(result.code, result.output).toBe(0);
        await boundedTrace(root, trace);
      } finally {
        if (fakePid) { try { process.kill(fakePid, 'SIGKILL'); } catch { /* Already exited. */ } }
        if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGKILL');
        await running.closed;
      }
    });
  }, 30_000);
});
