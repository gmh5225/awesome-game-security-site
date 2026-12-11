import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gitBlobSha, type WikiFile } from '../scripts/wiki-core';
import { loadWikiBlobs } from '../scripts/wiki-sync';

const commit = 'a'.repeat(40);
function blob(content: string): WikiFile {
  return { path: 'wiki/entities/demo.md', sha: gitBlobSha(Buffer.from(content)), size: Buffer.byteLength(content), mode: '100644' };
}
async function checkout(content: string, files: WikiFile[], directory: string) {
  for (const file of files) {
    await mkdir(path.dirname(path.join(directory, file.path)), { recursive: true });
    await writeFile(path.join(directory, file.path), content);
  }
}

describe('Wiki cache lifecycle through its actual loader', () => {
  test('six changed attempts retain published + current blobs, reuse hits, and preserve foreign files', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ags-cache-test-'));
    try {
      const baseline = blob('baseline');
      await writeFile(path.join(directory, `${baseline.sha}.md`), 'baseline');
      await writeFile(path.join(directory, 'keep-user-note.md'), 'source input');
      await writeFile(path.join(directory, `${'b'.repeat(40)}.md`), 'not a verified producer output');
      await symlink('keep-user-note.md', path.join(directory, `${'c'.repeat(40)}.md`));
      const samples: {files:number;bytes:number}[] = [];
      let downloads = 0;
      for (let round = 0; round < 6; round++) {
        const content = `round-${round}`;
        const current = blob(content);
        const options = { retainShas: [baseline.sha], checkout: async (files: WikiFile[], scratch: string) => { downloads++; await checkout(content, files, scratch); } };
        const result = await loadWikiBlobs([current], commit, directory, options);
        expect(result.get(current.path)).toBe(content);
        await loadWikiBlobs([current], commit, directory, { ...options, checkout: async () => { throw new Error('Cache hit must not download'); } });
        const managed = (await readdir(directory)).filter(name => /^[a-f0-9]{40}\.md$/.test(name) && !name.startsWith('b'.repeat(40)) && !name.startsWith('c'.repeat(40)));
        samples.push({files:managed.length, bytes:(await Promise.all(managed.map(async name => (await readFile(path.join(directory, name))).length))).reduce((a,b)=>a+b,0)});
      }
      expect(downloads).toBe(6);
      expect(samples).toEqual(Array(6).fill({files:2, bytes:15}));
      expect(await readFile(path.join(directory, 'keep-user-note.md'), 'utf8')).toBe('source input');
      expect(await readFile(path.join(directory, `${'b'.repeat(40)}.md`), 'utf8')).toBe('not a verified producer output');
      expect(await readdir(path.join(directory, '.lifecycle'))).not.toContain('work');
      console.log(`Wiki cache fixture: ${JSON.stringify(samples)}`);
    } finally { await rm(directory, { recursive:true, force:true }); }
  }, 30_000);

  test('failed partial checkout is removed, while published cache and diagnostic survive', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ags-cache-test-'));
    try {
      const baseline = blob('baseline');
      await writeFile(path.join(directory, `${baseline.sha}.md`), 'baseline');
      for (let round = 0; round < 3; round++) {
        await expect(loadWikiBlobs([blob(`bad-${round}`)], commit, directory, {
          retainShas:[baseline.sha], checkout:async (_files, scratch) => {
            await writeFile(path.join(scratch, 'partial-fetch'), 'small partial input');
            throw new Error('fixture checkout failed');
          },
        })).rejects.toThrow('fixture checkout failed');
        expect(await readFile(path.join(directory, `${baseline.sha}.md`), 'utf8')).toBe('baseline');
        expect((await readdir(directory)).filter(name => name.endsWith('.md'))).toHaveLength(1);
        expect(await readdir(path.join(directory, '.lifecycle'))).not.toContain('work');
      }
      const recovered = blob('recovery');
      await loadWikiBlobs([recovered], commit, directory, {retainShas:[baseline.sha], checkout:(files,scratch)=>checkout('recovery', files,scratch)});
      expect(await readFile(path.join(directory, `${recovered.sha}.md`), 'utf8')).toBe('recovery');
    } finally { await rm(directory, {recursive:true,force:true}); }
  }, 20_000);
});
