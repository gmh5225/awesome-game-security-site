import { spawn, execFile as nodeExecFile } from 'node:child_process';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const inspect = promisify(nodeExecFile);
const VERSION = 1;

export interface DataCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  stdio?: 'pipe' | 'inherit';
}

export interface DataJob {
  /** A fixed, exclusively owned directory. Never put durable inputs here. */
  directory: string;
  signal: AbortSignal;
  directoryFor(name: string): Promise<string>;
  /** Stages in directory, then renames; destination must be on the same filesystem. */
  writeAtomic(destination: string, contents: string | Uint8Array): Promise<void>;
  execFile(command: string, args: string[], options?: DataCommandOptions): Promise<{ stdout: string; stderr: string }>;
}

interface Owner {
  version: number;
  host: string;
  pid: number;
  token: string;
  phase: 'running' | 'idle';
  startedAt: string;
}

function failure(message: string, code?: number, signal?: NodeJS.Signals) {
  return Object.assign(new Error(message), { code, signal });
}

async function exists(filename: string): Promise<boolean> {
  try { await lstat(filename); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

async function ordinaryPath(filename: string, directory = false) {
  try {
    const stat = await lstat(filename);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error(`Refusing non-regular lifecycle path: ${filename}`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function atomicState(filename: string, value: unknown) {
  const temporary = `${filename}.next`;
  await ordinaryPath(filename);
  await ordinaryPath(temporary);
  const file = await open(temporary, 'w', 0o600);
  try { await file.writeFile(`${JSON.stringify(value)}\n`); await file.sync(); }
  finally { await file.close(); }
  await rename(temporary, filename);
}

/** Readers and orphaned Git helpers keep their cwd/open files after a parent SIGKILL. */
async function assertUnused(directory: string) {
  if (!await exists(directory)) return;
  await ordinaryPath(directory, true);
  try {
    const result = await inspect(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof', ['-nP', '-F', 'p', '+D', directory], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    if (result.stdout.trim() || result.stderr.trim()) throw new Error(`Lifecycle work still has a reader; preserved: ${directory}`);
  } catch (error) {
    const result = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
    // lsof uses 1 for an empty match. Any diagnostic, timeout, or missing tool is unknown.
    if (String(result.code) === '1' && !result.stdout?.trim() && !result.stderr?.trim() && !result.killed) return;
    throw new Error(`Cannot prove lifecycle work is unused; preserved: ${directory}`, { cause: error });
  }
}

/** Keep the inode forever: unlinking an advisory lock can create two independent locks. */
async function acquireLock(root: string, controller: AbortController) {
  if (!['darwin', 'linux', 'freebsd'].includes(process.platform)) throw new Error('Data lifecycle requires Unix lockf/flock and lsof.');
  const filename = path.join(root, 'lock');
  await ordinaryPath(filename);
  const keeper = 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume();process.stdout.write("locked\\n");';
  const command = process.platform === 'linux' ? 'flock' : '/usr/bin/lockf';
  const arguments_ = process.platform === 'linux' ? ['-n', filename] : ['-k', '-t', '0', filename];
  // Terminal Ctrl-C must reach our handler before the keeper releases its lock.
  const child = spawn(command, [...arguments_, process.execPath, '-e', keeper], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let releasing = false;
  let acquired = false;
  let held = false;
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-1024); });
  const closed = new Promise<void>(resolve => child.once('close', () => {
    held = false;
    if (acquired && !releasing) controller.abort(new Error('Lifecycle operating-system lock was lost.'));
    resolve();
  }));
  try {
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Lifecycle lock helper did not start.')), 10_000);
      child.once('error', error => { clearTimeout(timer); reject(new Error(`Lifecycle requires ${command}.`, { cause: error })); });
      child.once('close', () => { clearTimeout(timer); reject(new Error(`Another lifecycle job holds the lock, or its helper failed: ${root}${diagnostic ? ` (${diagnostic.trim()})` : ''}`)); });
      child.stdout.on('data', chunk => {
        output += chunk.toString();
        if (output === 'locked\n') { acquired = true; held = true; clearTimeout(timer); resolve(); }
      });
    });
  } catch (error) {
    releasing = true;
    child.stdin.end();
    if (child.pid) groupSignal(child.pid, 'SIGTERM');
    await closed;
    throw error;
  }
  return { isHeld: () => held, release: async () => { releasing = true; child.stdin.end(); await closed; } };
}

function groupSignal(pid: number, signal: NodeJS.Signals | 0) {
  try { process.kill(-pid, signal); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}

function execute(command: string, args: string[], options: DataCommandOptions, signal: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: options.stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let problem: unknown;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: unknown) => {
      problem ??= reason;
      if (child.pid) {
        try { groupSignal(child.pid, 'SIGTERM'); }
        catch (error) { problem = error; }
        escalation ??= setTimeout(() => { if (child.pid) { try { groupSignal(child.pid, 'SIGKILL'); } catch (error) { problem = error; } } }, 1000);
      }
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const timeout = options.timeout ? setTimeout(() => stop(failure(`Command timed out: ${command}`)), options.timeout) : undefined;
    const collect = (which: 'stdout' | 'stderr', chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxBuffer ?? 1024 * 1024)) { stop(new Error(`Command output exceeds limit: ${command}`)); return; }
      if (which === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString();
    };
    child.stdout?.on('data', chunk => collect('stdout', chunk));
    child.stderr?.on('data', chunk => collect('stderr', chunk));
    child.once('error', error => { problem ??= error; });
    child.once('exit', () => {
      // A helper inheriting stdout can prevent `close` even after the command exits.
      try { if (child.pid && groupSignal(child.pid, 0)) stop(undefined); }
      catch (error) { stop(error); }
    });
    child.once('close', (code, terminatedBy) => {
      void (async () => {
        signal.removeEventListener('abort', abort);
        clearTimeout(timeout);
        // A successful parent can leave a helper behind, including with inherited stdio.
        try {
          if (child.pid && groupSignal(child.pid, 0)) {
            groupSignal(child.pid, 'SIGTERM');
            await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
            if (groupSignal(child.pid, 0)) groupSignal(child.pid, 'SIGKILL');
          }
        } finally { clearTimeout(escalation); }
        if (problem) throw problem;
        if (code !== 0) throw failure(`${command} exited ${code ?? terminatedBy}${stderr.trim() ? `: ${stderr.trim().slice(-1024)}` : ''}`, code ?? undefined, terminatedBy ?? undefined);
        return { stdout, stderr };
      })().then(resolve, reject);
    });
  });
}

/**
 * root must be a dedicated local state directory, shared by every writer of the same data.
 * Persistent owner records + a fixed work directory bound crash debris without age-based GC.
 * Callers must await their work and pass job.signal to network operations.
 */
export async function withDataLifecycle<T>(root: string, task: (job: DataJob) => Promise<T>): Promise<T> {
  root = path.resolve(root);
  await ordinaryPath(root, true);
  await mkdir(root, { recursive: true });
  const controller = new AbortController();
  const interrupt = (signal: 'SIGINT' | 'SIGTERM') => controller.abort(failure(`Data job interrupted by ${signal}.`, signal === 'SIGINT' ? 130 : 143, signal));
  const onInterrupt = () => interrupt('SIGINT');
  const onTerminate = () => interrupt('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  let lock: Awaited<ReturnType<typeof acquireLock>> | undefined;
  let owner: Owner | undefined;
  let outcome = 'error';
  let taskError: unknown;
  let didThrow = false;
  const pending = new Set<Promise<unknown>>();
  const directory = path.join(root, 'work');
  const ownerPath = path.join(root, 'owner.json');
  try {
    lock = await acquireLock(root, controller);
    controller.signal.throwIfAborted();
    await ordinaryPath(ownerPath);
    if (await exists(ownerPath)) {
      const previous = JSON.parse(await readFile(ownerPath, 'utf8')) as Owner;
      if (previous.version !== VERSION || previous.host !== os.hostname() || !Number.isSafeInteger(previous.pid) || previous.pid <= 0 || typeof previous.token !== 'string' || !['running', 'idle'].includes(previous.phase)) throw new Error('Unknown lifecycle owner; work preserved.');
      if (previous.phase === 'running') {
        try { process.kill(previous.pid, 0); throw new Error(`Lifecycle owner ${previous.pid} is still alive; work preserved.`); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    } else if (await exists(directory)) throw new Error('Lifecycle work has no ownership record; preserved.');
    await assertUnused(directory);
    await rm(directory, { recursive: true, force: true });
    owner = { version: VERSION, host: os.hostname(), pid: process.pid, token: randomUUID(), phase: 'running', startedAt: new Date().toISOString() };
    await atomicState(ownerPath, owner);
    await mkdir(directory);
    let sequence = 0;
    const job: DataJob = {
      directory,
      signal: controller.signal,
      async directoryFor(name) {
        controller.signal.throwIfAborted();
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Job directory names must be a single simple component.');
        const destination = path.join(directory, name);
        await ordinaryPath(destination, true);
        await mkdir(destination, { recursive: true });
        return destination;
      },
      async writeAtomic(destination, contents) {
        controller.signal.throwIfAborted();
        const temporary = path.join(directory, `write-${sequence++}`);
        const file = await open(temporary, 'wx', 0o600);
        try { await file.writeFile(contents); await file.sync(); }
        finally { await file.close(); }
        controller.signal.throwIfAborted();
        await rename(temporary, destination);
      },
      execFile(command, args, options = {}) {
        const running = execute(command, args, { cwd: directory, ...options }, controller.signal);
        pending.add(running);
        void running.then(() => pending.delete(running), () => pending.delete(running));
        return running;
      },
    };
    const result = await task(job);
    controller.signal.throwIfAborted();
    outcome = 'success';
    return result;
  } catch (error) {
    didThrow = true;
    taskError = error;
    if (controller.signal.aborted) outcome = 'interrupted';
    controller.abort(error);
    throw error;
  } finally {
    try {
      // Callers occasionally throw while a command is outstanding. Do not clean its cwd.
      if (pending.size) controller.abort(new Error('Data task finished with commands still running.'));
      await Promise.allSettled(pending);
      // If a keeper was externally killed, another process may already hold its lock.
      // Keep our running record and work intact instead of racing a new owner.
      if (owner && lock?.isHeld()) {
        owner.phase = 'idle';
        await atomicState(ownerPath, owner);
        let cleanupError: unknown;
        try { await assertUnused(directory); await rm(directory, { recursive: true, force: true }); }
        catch (error) { cleanupError = error; }
        await atomicState(path.join(root, 'last-run.json'), { version: VERSION, outcome: cleanupError ? 'retained' : controller.signal.aborted && !didThrow ? 'interrupted' : outcome, startedAt: owner.startedAt, finishedAt: new Date().toISOString(), error: didThrow ? String(taskError).slice(0, 512) : cleanupError ? String(cleanupError).slice(0, 512) : undefined });
        if (cleanupError && !didThrow) throw cleanupError;
      }
    } finally {
      await lock?.release();
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTerminate);
      if (!didThrow) controller.signal.throwIfAborted();
    }
  }
}
