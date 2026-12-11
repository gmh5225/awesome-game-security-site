import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withDataLifecycle } from '../scripts/data-lifecycle';

const temporary: string[] = [];
const processes: ChildProcess[] = [];
const orphans: number[] = [];
const handles: Awaited<ReturnType<typeof open>>[] = [];
const helper = path.resolve(import.meta.dir, '../scripts/data-lifecycle.ts');
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function fixtureRoot() {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'ags-lifecycle-test-'));
  temporary.push(parent);
  return { parent, root: path.join(parent, 'state') };
}

async function waitFor(filename: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    try { return await readFile(filename, 'utf8'); } catch { await delay(25); }
  }
  throw new Error(`Fixture did not become ready: ${filename}`);
}

function fixture(root: string, body: string) {
  const program = `import {withDataLifecycle} from ${JSON.stringify(helper)};
    import {writeFile} from 'node:fs/promises';
    await withDataLifecycle(${JSON.stringify(root)}, async job => {${body}})
      .catch(error => { console.error(String(error)); process.exitCode = typeof error.code === 'number' ? error.code : 1; });`;
  const child = spawn(process.execPath, ['-e', program], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  processes.push(child);
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, done };
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close().catch(() => {});
  for (const pid of orphans.splice(0)) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
  for (const child of processes.splice(0)) { if (child.exitCode === null && child.signalCode === null && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } }
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('persistent data lifecycle', () => {
  test('publishes atomically and keeps success/error rounds bounded', async () => {
    const { parent, root } = await fixtureRoot();
    const destination = path.join(parent, 'catalog.json');
    const unrelated = path.join(parent, 'user.tmp');
    await writeFile(unrelated, 'keep');
    for (let round = 0; round < 6; round++) {
      const run = withDataLifecycle(root, async job => {
        const checkout = await job.directoryFor('checkout');
        await writeFile(path.join(checkout, 'large-input'), Buffer.alloc(64 * 1024));
        await job.writeAtomic(destination, JSON.stringify({ round }));
        if (round % 2) throw new Error('fixture failure');
        return round;
      });
      if (round % 2) await expect(run).rejects.toThrow('fixture failure');
      else expect(await run).toBe(round);
      expect(JSON.parse(await readFile(destination, 'utf8'))).toEqual({ round });
      expect((await readdir(root)).sort()).toEqual(['last-run.json', 'lock', 'owner.json']);
      const sizes = await Promise.all((await readdir(root)).map(async file => (await stat(path.join(root, file))).size));
      expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThan(2048);
    }
    expect(await readFile(unrelated, 'utf8')).toBe('keep');
  }, 30_000);

  test('excludes an active job and retains its current checkout', async () => {
    const { parent, root } = await fixtureRoot();
    const ready = path.join(parent, 'ready');
    const active = fixture(root, `await writeFile(job.directory + '/source', 'active'); await writeFile(${JSON.stringify(ready)}, 'ready'); await job.execFile(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(()=>{},1000)']);`);
    await waitFor(ready);
    await expect(withDataLifecycle(root, async () => {})).rejects.toThrow('holds the lock');
    expect(await readFile(path.join(root, 'work/source'), 'utf8')).toBe('active');
    active.child.kill('SIGTERM');
    expect((await active.done).code).toBe(143);
    expect(await readdir(root)).not.toContain('work');
  }, 20_000);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`${signal} waits for the process group and runs cleanup`, async () => {
      const { parent, root } = await fixtureRoot();
      const ready = path.join(parent, 'ready');
      const command = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);`;
      const active = fixture(root, `await job.execFile(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(command)}]);`);
      const pid = Number(await waitFor(ready));
      // Like a terminal signal: the job's entire foreground group receives it.
      process.kill(-active.child.pid!, signal);
      const result = await active.done;
      expect(result.code).toBe(signal === 'SIGINT' ? 130 : 143);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await readdir(root)).not.toContain('work');
      expect(JSON.parse(await readFile(path.join(root, 'last-run.json'), 'utf8')).outcome).toBe('interrupted');
    }, 20_000);
  }

  test('recovers a killed owner only after its orphaned checkout reader exits', async () => {
    const { parent, root } = await fixtureRoot();
    const ready = path.join(parent, 'ready');
    const command = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(()=>{},1000);`;
    const active = fixture(root, `await writeFile(job.directory + '/source', 'unfinished'); await job.execFile(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(command)}]);`);
    const orphan = Number(await waitFor(ready));
    orphans.push(orphan);
    active.child.kill('SIGKILL');
    await active.done;
    // The keeper releases its OS lock after the killed parent's stdin closes.
    await delay(100);
    await expect(withDataLifecycle(root, async () => {})).rejects.toThrow('preserved');
    expect(await readFile(path.join(root, 'work/source'), 'utf8')).toBe('unfinished');
    process.kill(-orphan, 'SIGTERM');
    for (let attempt = 0; attempt < 100; attempt++) {
      try { process.kill(orphan, 0); await delay(25); } catch { break; }
    }
    await withDataLifecycle(root, async job => { expect(await readdir(job.directory)).toEqual([]); });
    expect((await readdir(root)).sort()).toEqual(['last-run.json', 'lock', 'owner.json']);
  }, 20_000);

  test('preserves an external reader after completion and retries after it closes', async () => {
    const { root } = await fixtureRoot();
    let reader: Awaited<ReturnType<typeof open>> | undefined;
    await expect(withDataLifecycle(root, async job => {
      await writeFile(path.join(job.directory, 'input'), 'reader');
      reader = await open(path.join(job.directory, 'input'), 'r');
      handles.push(reader);
    })).rejects.toThrow('preserved');
    expect(await readFile(path.join(root, 'work/input'), 'utf8')).toBe('reader');
    await reader!.close();
    handles.splice(handles.indexOf(reader!), 1);
    await withDataLifecycle(root, async () => {});
    expect(await readdir(root)).not.toContain('work');
  }, 20_000);

  test('fails closed for live owner PIDs, foreign hosts, and unowned directories', async () => {
    const { root } = await fixtureRoot();
    await mkdir(path.join(root, 'work'), { recursive: true });
    await writeFile(path.join(root, 'work/input'), 'unknown');
    await expect(withDataLifecycle(root, async () => {})).rejects.toThrow('no ownership');
    const owner = { version: 1, host: os.hostname(), pid: process.pid, token: 'fixture', phase: 'running', startedAt: '2026-01-01T00:00:00Z' };
    await writeFile(path.join(root, 'owner.json'), JSON.stringify(owner));
    await expect(withDataLifecycle(root, async () => {})).rejects.toThrow('still alive');
    await writeFile(path.join(root, 'owner.json'), JSON.stringify({ ...owner, host: 'different-machine' }));
    await expect(withDataLifecycle(root, async () => {})).rejects.toThrow('Unknown lifecycle owner');
    expect(await readFile(path.join(root, 'work/input'), 'utf8')).toBe('unknown');
  });

  test('command failures carry exit status and remove temporary checkout files', async () => {
    const { root } = await fixtureRoot();
    let failure: unknown;
    try { await withDataLifecycle(root, async job => { await job.execFile(process.execPath, ['-e', 'process.exit(23)']); }); }
    catch (error) { failure = error; }
    expect((failure as { code: number }).code).toBe(23);
    expect(await readdir(root)).not.toContain('work');
  });

  test('reaps helpers inheriting command pipes after their parent exits successfully', async () => {
    const { parent, root } = await fixtureRoot();
    const ready = path.join(parent, 'helper-ready');
    const helperProgram = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);`;
    const program = `const fs=require('node:fs'); const child=require('node:child_process').spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(helperProgram)}], {stdio:'inherit'}); child.unref(); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)})){clearInterval(timer);process.exit(0)}},10);`;
    await withDataLifecycle(root, async job => {
      await job.execFile(process.execPath, ['-e', program], { timeout: 4000 });
    });
    const helperPid = Number(await readFile(ready, 'utf8'));
    expect(() => process.kill(helperPid, 0)).toThrow();
    expect(await readdir(root)).not.toContain('work');
  }, 10_000);
});
