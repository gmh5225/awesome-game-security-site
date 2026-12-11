import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withDataLifecycle } from './data-lifecycle';

export const DEV_TRACE_LIMIT = 1024 * 1024;
type ReaderState = 'idle' | 'active' | 'unknown';
type TraceResult = 'missing' | 'unchanged' | 'trimmed' | 'active' | 'unverified' | 'changed' | 'unsafe';
type ReaderProbe = (directory: string) => Promise<ReaderState>;

/** Include the Next lock and other open dev files, not only an already-open trace. */
export function devReaderState(directory: string): Promise<ReaderState> {
  return new Promise(resolve => {
    execFile('lsof', ['-nP', '-F', 'p', '+D', directory], { timeout: 3000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (/^p\d+$/m.test(stdout)) resolve('active');
      else if (error && 'code' in error && error.code === 1 && !error.killed && !stdout.trim() && !stderr.trim()) resolve('idle');
      else resolve('unknown');
    });
  });
}

function jsonLinesTail(bytes: Buffer, startsInsideFile: boolean, maximum: number): Buffer {
  const marker = JSON.stringify([{ name: 'ags-dev-trace-retention', args: { maxBytes: maximum, note: 'Older, oversized, or incomplete records omitted.' } }]) + '\n';
  if (Buffer.byteLength(marker) > maximum) throw new Error('The dev trace limit is too small for its retention notice.');
  const start = startsInsideFile ? bytes.indexOf(10) + 1 : 0;
  const end = bytes.lastIndexOf(10);
  const lines = start > 0 || !startsInsideFile ? bytes.subarray(start, Math.max(start, end)).toString('utf8').split('\n') : [];
  const selected: string[] = [];
  let size = Buffer.byteLength(marker);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line) continue;
    try {
      const value: unknown = JSON.parse(line);
      // One current notice is sufficient, even after many sessions.
      if (Array.isArray(value) && value.length === 1 && value[0]?.name === 'ags-dev-trace-retention') continue;
    } catch { continue; }
    const length = Buffer.byteLength(line) + 1;
    if (size + length > maximum) break;
    selected.push(line + '\n');
    size += length;
  }
  return Buffer.from(marker + selected.reverse().join(''));
}

/** Only replace an idle dev trace; never inspect or clear build output or caches. */
export async function retainDevTrace(
  project: string,
  workDirectory: string,
  options: { maximum?: number; readerProbe?: ReaderProbe } = {},
): Promise<TraceResult> {
  const maximum = options.maximum ?? DEV_TRACE_LIMIT;
  if (!Number.isSafeInteger(maximum) || maximum < 256) throw new Error('Invalid dev trace size limit.');
  const directory = path.join(project, '.next', 'dev');
  const filename = path.join(directory, 'trace');
  const temporary = path.join(workDirectory, 'dev-trace-tail');
  const probe = options.readerProbe ?? devReaderState;
  try {
    for (const parent of [path.join(project, '.next'), directory]) {
      const info = await lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) return 'unsafe';
    }
    const before = await lstat(filename);
    if (!before.isFile() || before.isSymbolicLink()) return 'unsafe';
    if (before.size <= maximum) return 'unchanged';
    const readers = await probe(directory);
    if (readers !== 'idle') return readers === 'active' ? 'active' : 'unverified';
    const sameFile = (info: typeof before) => info.isFile() && !info.isSymbolicLink() && info.dev === before.dev
      && info.ino === before.ino && info.size === before.size && info.mtimeMs === before.mtimeMs && info.ctimeMs === before.ctimeMs;
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    let tail: Buffer;
    try {
      if (!sameFile(await handle.stat())) return 'changed';
      const length = Math.min(before.size, maximum + 1);
      const position = before.size - length;
      const bytes = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const result = await handle.read(bytes, offset, length - offset, position + offset);
        if (!result.bytesRead) return 'changed';
        offset += result.bytesRead;
      }
      if (!sameFile(await handle.stat())) return 'changed';
      tail = jsonLinesTail(bytes, position > 0, maximum);
    } finally { await handle.close(); }
    // The lifecycle lock owns this one fixed temporary file and reclaims it
    // after interruption. A failed replacement leaves the original trace intact.
    await writeFile(temporary, tail, { mode: before.mode & 0o777 });
    const finalReaders = await probe(directory);
    if (finalReaders !== 'idle') return finalReaders === 'active' ? 'active' : 'unverified';
    if (!sameFile(await lstat(filename))) return 'changed';
    await rename(temporary, filename);
    return 'trimmed';
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 'missing';
    throw error;
  } finally { await rm(temporary, { force: true }); }
}

export async function runDev(project: string, args: string[]): Promise<void> {
  // This wrapper only owns package.json's dev entry. Direct `next dev` calls
  // bypass retention, so lsof must also rule out readers outside our lock.
  await withDataLifecycle(path.join(project, 'node_modules', '.cache', 'ags-dev-lifecycle'), async job => {
    const retain = async () => {
      try {
        const result = await retainDevTrace(project, job.directory);
        if (['active', 'unverified', 'changed', 'unsafe'].includes(result)) {
          console.warn(`Dev trace retention skipped (${result}); the existing trace was preserved.`);
        }
      } catch (error) {
        console.warn(`Dev trace retention skipped: ${error instanceof Error ? error.message : String(error)}.`);
      }
    };
    await retain();
    try {
      await job.execFile('node', [path.join(project, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', ...args], { cwd: project, stdio: 'inherit' });
    } finally { await retain(); }
  });
}

if (import.meta.main) {
  runDev(process.cwd(), process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    const code = error && typeof error === 'object' && 'code' in error ? Number(error.code) : 1;
    process.exitCode = Number.isInteger(code) && code > 0 && code < 256 ? code : 1;
  });
}
