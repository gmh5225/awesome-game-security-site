import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

type Step = { name?: string; id?: string; uses?: string; run?: string; if?: string; with?: Record<string, string> };
type Cache = { id: number; key: string; ref: string; created_at: string };
const workflow = parse(readFileSync(new URL('../.github/workflows/sync-catalog.yml', import.meta.url), 'utf8'));
const steps: Step[] = workflow.jobs.sync.steps;
const cleanup = steps.find(step => step.name === 'Bound wiki cache snapshots before creating another')!;
// Execute the actual workflow script with a fake provider, never real GitHub APIs.
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const runCleanup = new AsyncFunction('github', 'context', 'core', 'process', cleanup.with!.script);
const branch = 'release/site';
const ref = `refs/heads/${branch}`;
const repo = { owner: 'fixture-owner', repo: 'fixture-site' };
const contentKey = (id: number) => `wiki-blobs-v2-${id.toString(16).padStart(64, '0')}`;
const cache = (id: number, overrides: Partial<Cache> = {}): Cache => ({
  id, key: `wiki-blobs-v1-${id}`, ref,
  created_at: new Date(Date.UTC(2026, 0, 1) + id * 1000).toISOString(), ...overrides,
});

function provider(initial: Cache[], options: { listFailure?: boolean; deleteFailure?: number } = {}) {
  let entries = initial.slice();
  const deleted: number[] = [];
  const pageSizes: number[] = [];
  const messages: string[] = [];
  let enumerated = false;
  const github = {
    async paginate(route: string, parameters: Record<string, unknown>) {
      expect(route).toBe('GET /repos/{owner}/{repo}/actions/caches');
      expect(parameters).toEqual({ ...repo, ref, key: 'wiki-blobs-', per_page: 100, sort: 'created_at', direction: 'desc' });
      if (options.listFailure) throw new Error('fixture list failure');
      // Model Octokit's complete pagination including unsorted/unrelated results,
      // so client filtering and collection-before-deletion are independently tested.
      const all: Cache[] = [];
      for (let start = 0; start < entries.length; start += 100) {
        const page = entries.slice(start, start + 100);
        pageSizes.push(page.length);
        all.push(...page);
      }
      enumerated = true;
      return all;
    },
    rest: { actions: { async deleteActionsCacheById(parameters: { owner: string; repo: string; cache_id: number }) {
      expect(enumerated).toBe(true);
      expect(parameters.owner).toBe(repo.owner);
      expect(parameters.repo).toBe(repo.repo);
      if (parameters.cache_id === options.deleteFailure) throw new Error('fixture delete failure');
      deleted.push(parameters.cache_id);
      entries = entries.filter(entry => entry.id !== parameters.cache_id);
    } } },
  };
  return {
    deleted, pageSizes, messages,
    entries: () => entries,
    run: (restored = '', currentRef = ref) => runCleanup(github, { repo, ref: currentRef }, { info: (message: string) => messages.push(message) }, {
      env: { TARGET_BRANCH: branch, RESTORED_WIKI_CACHE_KEY: restored },
    }),
  };
}

describe('CI wiki cache retention', () => {
  test('enumerates all 3 pages before deleting 250 owned entries and protects other keys/branches', async () => {
    const owned = Array.from({ length: 251 }, (_, index) => cache(index + 1));
    const protectedEntries = [
      cache(1001, { key: 'npm-build-cache' }),
      cache(1002, { key: 'wiki-blobs-v1-not-this-workflow' }),
      cache(1003, { key: 'wiki-blobs-v2-not-a-content-hash' }),
      cache(1004, { key: 'wiki-blobs-v3-future-owner' }),
      cache(1005, { ref: 'refs/heads/another-branch' }),
      cache(1006, { ref: 'refs/pull/42/merge' }),
    ];
    const fixture = provider([...owned, ...protectedEntries]);
    await fixture.run(owned[24].key);
    expect(fixture.pageSizes).toEqual([100, 100, 57]);
    expect(fixture.deleted).toHaveLength(250);
    expect(fixture.entries()).toEqual([owned[24], ...protectedEntries]);
    expect(fixture.messages[0]).toContain('251 owned snapshots -> 1');
  });

  test('preserves the restored content key even when a newer snapshot exists', async () => {
    const current = cache(1, { key: contentKey(1) });
    const fixture = provider([current, cache(3, { key: contentKey(3) }), cache(2)]);
    await fixture.run(current.key);
    expect(fixture.entries()).toEqual([current]);
  });

  test('cache misses keep the latest fallback; cold starts permit one first save', async () => {
    const fixture = provider([cache(2), cache(1), cache(3)]);
    await fixture.run();
    expect(fixture.entries()).toEqual([cache(3)]);
    const empty = provider([]);
    await empty.run();
    expect(empty.deleted).toEqual([]);
    expect(empty.messages[0]).toContain('0 owned snapshots -> 0');
  });

  test('ref mismatch, unknown restored key, missing inventory and list failure delete nothing', async () => {
    const wrongRef = provider([cache(1)]);
    await expect(wrongRef.run('', 'refs/heads/another-branch')).rejects.toThrow('default branch');
    expect(wrongRef.pageSizes).toEqual([]);
    const unknown = provider([cache(1)]);
    await expect(unknown.run('wiki-blobs-v2-other-owner')).rejects.toThrow('Unexpected restored');
    expect(unknown.deleted).toEqual([]);
    const missing = provider([cache(1)]);
    await expect(missing.run(contentKey(99))).rejects.toThrow('absent from the inventory');
    expect(missing.deleted).toEqual([]);
    const failed = provider([cache(1)], { listFailure: true });
    await expect(failed.run()).rejects.toThrow('fixture list failure');
    expect(failed.deleted).toEqual([]);
  });

  test('a partial delete failure leaves the restored snapshot and prevents proceeding to save', async () => {
    const current = cache(1, { key: contentKey(1) });
    const fixture = provider([current, cache(2), cache(3)], { deleteFailure: 2 });
    let saved = false;
    await expect((async () => {
      await fixture.run(current.key);
      saved = true;
    })()).rejects.toThrow('fixture delete failure');
    expect(saved).toBe(false);
    expect(fixture.deleted).toEqual([3]);
    expect(fixture.entries()).toEqual([current, cache(2)]);
  });

  test('changed contents, unchanged runs and interruptions remain bounded over 30 runs', async () => {
    let snapshots = Array.from({ length: 230 }, (_, index) => cache(index + 1));
    const counts: number[] = [];
    for (let run = 1; run <= 30; run++) {
      const restored = snapshots.at(-1)?.key || '';
      const fixture = provider(snapshots);
      await fixture.run(restored);
      snapshots = fixture.entries();
      expect(snapshots.length).toBeLessThanOrEqual(1);
      // Every fifth run stops after cleanup; every third run has identical
      // contents. Stops immediately after the single save need no post-cleanup.
      const nextKey = run % 3 === 0 ? restored : contentKey(run);
      if (run % 5 !== 0 && nextKey !== restored) snapshots.push(cache(1000 + run, { key: nextKey }));
      expect(snapshots.length).toBeLessThanOrEqual(2);
      counts.push(snapshots.length);
    }
    console.log(`CI cache fixture snapshot counts: ${JSON.stringify(counts)}`);
  });

  test('workflow holds the default-branch lock and cannot save after failed cleanup or validation', () => {
    const restore = steps.find(step => step.uses === 'actions/cache/restore@v4')!;
    const save = steps.find(step => step.uses === 'actions/cache/save@v4')!;
    expect(workflow.concurrency).toEqual({ group: 'maintenance-default-branch', 'cancel-in-progress': false });
    expect(workflow.jobs.sync.if).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(workflow.permissions.actions).toBe('write');
    expect(steps.some(step => step.uses === 'actions/cache@v4')).toBe(false);
    expect(restore.with!.path).toBe('node_modules/.cache/ags-wiki-blobs/*.md');
    expect(save.with!.path).toBe(restore.with!.path);
    expect(save.with!.key).toBe("wiki-blobs-v2-${{ hashFiles('node_modules/.cache/ags-wiki-blobs/*.md') }}");
    expect(save.if).toContain('cache-matched-key !=');
    expect(save.if).not.toMatch(/always\(|cancelled\(|failure\(/);
    expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(cleanup));
    expect(steps.indexOf(cleanup)).toBeLessThan(steps.findIndex(step => step.run === 'bun run sync:data'));
    expect(steps.indexOf(save)).toBe(steps.length - 1);
    expect(steps.indexOf(save)).toBeGreaterThan(steps.findIndex(step => step.name === 'Commit validated snapshot'));
  });
});
