import { expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const scripts = path.resolve('scripts');

test('all three real data entrypoints use bounded lifecycle state without network or a site build', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ags-data-entrypoints-'));
  const state = path.join(root, 'node_modules/.cache/ags-data-lifecycle');
  const catalog = path.join(root, 'src/data/catalog.json');
  const empty = {version:1,sourceCommit:'a'.repeat(40),syncedAt:'2026-11-08T00:00:00.000Z',baselineAt:'2026-11-08T00:00:00.000Z',resources:[],changes:[],sourceEntryCount:0};
  try {
    await mkdir(path.dirname(catalog), {recursive:true});
    // Repeat 100 resources to meet the existing importer's 1,000-source-entry guard.
    // No GitHub repositories, downloads, source trees, or server are involved.
    await writeFile(path.join(root, 'README-fixture.md'), '## Game Engine\n' + Array.from({length:1000}, (_, i)=>`- https://example.com/project-${i % 100}`).join('\n'));
    const cases: [string,string[]][] = [
      ['sync-catalog.ts',['--commit','a'.repeat(40),'--readme',path.join(root,'README-fixture.md'),'--no-descriptions','--no-wiki']],
      ['check-links.ts',['--limit','1']],
      ['check-metadata.ts',['--limit','1']],
    ];
    for (const [entry, args] of cases) {
      for (let round = 0; round < 2; round++) {
        await writeFile(catalog, JSON.stringify(empty));
        await execute(process.execPath, [path.join(scripts,entry), ...args], {cwd:root,timeout:15_000});
        expect((await readdir(state)).sort()).toEqual(['last-run.json','lock','owner.json']);
        expect(JSON.parse(await readFile(path.join(state,'last-run.json'),'utf8')).outcome).toBe('success');
        expect(await readdir(path.dirname(catalog))).toEqual(['catalog.json']);
      }
      const before = await readFile(catalog,'utf8');
      const invalid = entry === 'sync-catalog.ts' ? ['--commit','invalid'] : ['--limit','0'];
      await expect(execute(process.execPath, [path.join(scripts,entry), ...invalid], {cwd:root,timeout:15_000})).rejects.toThrow();
      expect(await readFile(catalog,'utf8')).toBe(before);
      expect((await readdir(state)).sort()).toEqual(['last-run.json','lock','owner.json']);
      expect(JSON.parse(await readFile(path.join(state,'last-run.json'),'utf8')).outcome).toBe('error');
    }
  } finally { await rm(root, {recursive:true,force:true}); }
}, 30_000);
