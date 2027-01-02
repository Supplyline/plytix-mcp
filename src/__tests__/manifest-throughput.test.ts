import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlytixClient } from '../client.js';
import {
  executeManifestUpdate,
  manifestPacing,
  type ManifestResult,
  type ManifestSubmitOptions,
} from '../batch/manifest-submit.js';
import {
  DEFAULT_BATCH_CONCURRENCY,
  DEFAULT_BATCH_REQUEST_DELAY_MS,
  MANIFEST_BATCH_CONCURRENCY,
  MANIFEST_BATCH_REQUEST_DELAY_MS,
} from '../batch/helpers.js';
import { DEFAULT_DRY_RUN_LIVE_GAP_MS, executeBatchUpdate, type BatchUpdateOperations } from '../batch/runner.js';
import { PlytixError, type BatchUpdateResult, type PlytixProduct, type PlytixResult } from '../types.js';

// A simulated Plytix behind a mocked fetch, driven on fake timers, so a manifest call can be timed
// and its requests counted without touching the network. The real PlytixClient, TokenBucket (fed
// the account windows from a JWT, as in production) and batch runner are under test.
//
// Latencies (a guard GET or the SKU search 0.5 s, a PATCH 1.2 s) are fitted so the old pacing
// reproduces the uncontended manifest calls in the 2026-07..12 transcripts (25th percentile: dry
// 10 rows 5.2 s, dry 20 rows 10.7 s, live 10 rows 7.6 s, live 20 rows 12.8 s; simulated 5.5,
// 10.5, 7.3 and 12.9 s). Contended calls (other sessions' 429s) are the long tail on top.

const AUTH_URL = 'https://auth.sim.test/get-token';
const BASE_URL = 'https://pim.sim.test';
const LATENCY_MS = { search: 500, get: 500, patch: 1200 };
const OLD_PACING = { concurrency: DEFAULT_BATCH_CONCURRENCY, requestDelayMs: DEFAULT_BATCH_REQUEST_DELAY_MS };
const FAKE = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const };
const realSetTimeout = globalThis.setTimeout;
const yieldReal = () => new Promise<void>((resolve) => realSetTimeout(resolve, 1));

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
// The production account advertises 50 / 10 s and 15,000 / h; the client paces at 80 % of each.
const TOKEN = `${b64url({ alg: 'none' })}.${b64url({
  user_claims: { account: { rate_limit: [{ limit: 50, window_size: 10 }, { limit: 15000, window_size: 3600 }] } },
})}.sig`;

interface SimProduct {
  id: string;
  sku: string;
  modified: string;
  attributes: Record<string, unknown>;
  label?: string;
  status?: string;
}
interface SimRequest {
  method: string;
  path: string;
  id?: string;
  at: number;
}

/** A body-only Response stand-in: pure promises, so fake-timer steps measure only simulated latency. */
function reply(status: number, body: unknown) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => text,
    json: async () => JSON.parse(text),
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as Response;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class SimPlytix {
  readonly products = new Map<string, SimProduct>();
  readonly log: SimRequest[] = [];
  readonly getStatus = new Map<string, number>();
  readonly patchStatus = new Map<string, number>();
  /** [from, to) in simulated ms: every PIM request inside it is answered 429. */
  storm?: [number, number];
  private versions = new Map<string, number>();

  constructor(count: number) {
    for (let i = 0; i < count; i += 1) {
      const id = `pid-${String(i).padStart(3, '0')}`;
      this.versions.set(id, 0);
      this.products.set(id, {
        id,
        sku: `SKU-${i}`,
        modified: `${id}@0`,
        attributes: { description: 'old', list_price: 10 },
      });
    }
  }

  readonly fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === AUTH_URL) return reply(200, { data: [{ access_token: TOKEN, expires_in: 900 }] });
    if (!url.startsWith(BASE_URL)) throw new Error(`Unmatched fetch in test: ${url}`);
    const path = url.slice(BASE_URL.length);
    const id = /^\/api\/v2\/products\/([^/?]+)$/.exec(path)?.[1];
    this.log.push({ method, path, ...(id ? { id: decodeURIComponent(id) } : {}), at: Date.now() });

    if (this.storm && Date.now() >= this.storm[0] && Date.now() < this.storm[1]) {
      await wait(50);
      return reply(429, { message: 'API rate limit exceeded', limit: 50, window_size: 10 });
    }
    if (method === 'POST' && path === '/api/v2/products/search') {
      await wait(LATENCY_MS.search);
      const skus = JSON.parse(String(init?.body)).filters[0][0].value as string[];
      const data = [...this.products.values()]
        .filter((p) => skus.includes(p.sku))
        .map((p) => ({ id: p.id, sku: p.sku }));
      return reply(200, { data, pagination: { page: 1, page_size: 100, pages: 1, total_count: data.length } });
    }
    if (id && method === 'GET') {
      await wait(LATENCY_MS.get);
      const status = this.getStatus.get(id);
      if (status) return reply(status, { error: { msg: `simulated ${status}` } });
      const product = this.products.get(id);
      return product ? reply(200, { data: [structuredClone(product)] }) : reply(404, { error: { msg: 'not found' } });
    }
    if (id && method === 'PATCH') {
      await wait(LATENCY_MS.patch);
      const status = this.patchStatus.get(id);
      if (status) return reply(status, { error: { msg: `simulated ${status}` } });
      const product = this.products.get(id)!;
      const body = JSON.parse(String(init?.body)) as Partial<SimProduct>;
      for (const [key, value] of Object.entries(body.attributes ?? {})) {
        if (value === null) delete product.attributes[key];
        else product.attributes[key] = value;
      }
      if (body.label !== undefined) product.label = body.label;
      if (body.status !== undefined) product.status = body.status;
      const version = this.versions.get(id)! + 1;
      this.versions.set(id, version);
      product.modified = `${id}@${version}`; // deterministic, so old and new pacing compare equal
      return reply(200, { data: [structuredClone(product)] });
    }
    throw new Error(`Unmatched fetch in test: ${method} ${url}`);
  });

  count(method: string, prefix = '/api/v2/products/'): number {
    return this.log.filter((r) => r.method === method && r.path.startsWith(prefix)).length;
  }

  /** Most PIM requests dispatched inside any window of `windowMs`. */
  maxInWindow(windowMs = 10_000): number {
    let best = 0;
    for (let i = 0, j = 0; j < this.log.length; j += 1) {
      while (this.log[j].at - this.log[i].at >= windowMs) i += 1;
      best = Math.max(best, j - i + 1);
    }
    return best;
  }
}

/** The manifest shape the ETL transport writes: sku + product_id, if_match and expected_attributes. */
function manifestItems(sim: SimPlytix, count: number) {
  return [...sim.products.values()].slice(0, count).map((p, i) => ({
    sku: p.sku,
    product_id: p.id,
    attributes: { description: `new-${i}` },
    if_match: { id: p.id, sku: p.sku, modified: p.modified, 'attributes.description': 'old' },
    expected_attributes: { list_price: 10 },
  }));
}

const dirs: string[] = [];
async function writeManifest(items: unknown[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'manifest-throughput-'));
  dirs.push(dir);
  const path = join(dir, 'chunk-001.json');
  await writeFile(path, JSON.stringify({ schema_version: 1, series_id: 'SIM', items }));
  return path;
}

function makeClient(): PlytixClient {
  return new PlytixClient({ apiKey: 'sim-key', apiPassword: 'sim-password', baseUrl: BASE_URL, authUrl: AUTH_URL });
}

/**
 * Drive a call on fake timers. Real time passes only until the first request or timer (the
 * manifest read is real file I/O); from then on every jump lands on the next scheduled timer, so
 * the elapsed figure is the simulated latency plus whatever pacing the code under test imposed.
 */
async function drive<T>(sim: SimPlytix, run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const before = sim.fetch.mock.calls.length;
  let settled = false;
  let value: T | undefined;
  let error: unknown;
  run().then(
    (v) => { value = v; settled = true; },
    (e) => { error = e; settled = true; }
  );
  // A paced live submit sleeps (a fake timer) before its first request.
  for (let i = 0; i < 5000 && !settled && sim.fetch.mock.calls.length === before && vi.getTimerCount() === 0; i += 1) {
    await yieldReal();
  }
  const start = Date.now();
  for (let i = 0; i < 100_000 && !settled; i += 1) await vi.advanceTimersToNextTimerAsync();
  if (!settled) throw new Error('simulated call did not settle');
  if (error) throw error;
  return { value: value as T, ms: Date.now() - start };
}

async function submit(
  sim: SimPlytix,
  client: PlytixClient,
  path: string,
  options: ManifestSubmitOptions
): Promise<{ result: ManifestResult; ms: number }> {
  const { value, ms } = await drive(sim, () =>
    executeManifestUpdate(client, path, { writeReceipt: false, ...options })
  );
  return { result: value, ms };
}

/** Request schedules (`<S|G|P><row>@<ms from first request>`) captured on origin/main e4957ba. */
const ORIGIN_MAIN_SCHEDULE: Record<string, string> = {
  'dry-20': [
    'S@0 G000@500 G001@1000 G002@1500 G003@2000 G004@2500 G005@3000 G006@3500 G007@4000 G008@4500',
    'G009@5000 G010@5500 G011@6000 G012@6500 G013@7000 G014@7500 G015@8000 G016@8500 G017@9000',
    'G018@9500 G019@10000',
  ].join(' '),
  'dry-10': [
    'S@0 G000@500 G001@1000 G002@1500 G003@2000 G004@2500 G005@3000 G006@3500 G007@4000 G008@4500',
    'G009@5000',
  ].join(' '),
  'live-20': [
    'S@0 G000@500 G001@1000 P000@1000 G002@1500 P001@1500 P002@2000 G003@2200 G004@2700 P003@2700',
    'G005@3200 P004@3200 P005@3700 G006@3900 G007@4400 P006@4400 G008@4900 P007@4900 P008@5400',
    'G009@5600 G010@6100 P009@6100 G011@6600 P010@6600 P011@7100 G012@7300 G013@7800 P012@7800',
    'G014@8300 P013@8300 P014@8800 G015@9000 G016@9500 P015@9500 G017@10000 P016@10000 P017@10500',
    'G018@10700 G019@11200 P018@11200 P019@11700',
  ].join(' '),
  'live-19': [
    'S@0 G000@500 G001@1000 P000@1000 G002@1500 P001@1500 P002@2000 G003@2200 G004@2700 P003@2700',
    'G005@3200 P004@3200 P005@3700 G006@3900 G007@4400 P006@4400 G008@4900 P007@4900 P008@5400',
    'G009@5600 G010@6100 P009@6100 G011@6600 P010@6600 P011@7100 G012@7300 G013@7800 P012@7800',
    'G014@8300 P013@8300 P014@8800 G015@9000 G016@9500 P015@9500 G017@10000 P016@10000 P017@10500',
    'G018@10700 P018@11200',
  ].join(' '),
  'live-10': [
    'S@0 G000@500 G001@1000 P000@1000 G002@1500 P001@1500 P002@2000 G003@2200 G004@2700 P003@2700',
    'G005@3200 P004@3200 P005@3700 G006@3900 G007@4400 P006@4400 G008@4900 P007@4900 P008@5400',
    'G009@5600 P009@6100',
  ].join(' '),
};

/** `<S|G|P><row>@<ms from the call's first request>`: S is the SKU search. */
function schedule(sim: SimPlytix): string {
  const t0 = sim.log[0].at;
  return sim.log
    .map((r) => `${r.path.endsWith('/search') ? 'S' : `${r.method[0]}${r.id!.slice(4)}`}@${r.at - t0}`)
    .join(' ');
}

/** What origin/main returned for a clean live submit of `rows` rows (no receipt file). */
function cleanLiveReceipt(rows: number, returnSuccesses: boolean) {
  return expect.objectContaining({
    status: 'finished',
    summary: { total: rows, succeeded: rows, failed: 0, skipped: 0 },
    failures: [],
    ...(returnSuccesses
      ? {
          successes: Array.from({ length: rows }, (_, i) => {
            const id = `pid-${String(i).padStart(3, '0')}`;
            return { index: i, key: `SKU-${i}`, product_id: id, modified: `${id}@1` };
          }),
        }
      : {}),
    metadata: { manifest_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), series_id: 'SIM' },
  });
}

interface Scenario {
  name: string;
  golden: string;
  rows: number;
  dryRun: boolean;
  returnSuccesses?: boolean;
}
const DRY: Scenario[] = [
  { name: 'dry run, 20 rows', golden: 'dry-20', rows: 20, dryRun: true },
  { name: 'dry run, 10 rows', golden: 'dry-10', rows: 10, dryRun: true },
];
const LIVE: Scenario[] = [
  { name: 'live, 20 rows', golden: 'live-20', rows: 20, dryRun: false },
  { name: 'live + return_successes, 20 rows', golden: 'live-20', rows: 20, dryRun: false, returnSuccesses: true },
  { name: 'live + return_successes, 19 rows', golden: 'live-19', rows: 19, dryRun: false, returnSuccesses: true },
  { name: 'live + return_successes, 10 rows', golden: 'live-10', rows: 10, dryRun: false, returnSuccesses: true },
];

async function runScenario(s: Scenario, pacing?: { concurrency: number; requestDelayMs: number }) {
  const sim = new SimPlytix(s.rows);
  vi.stubGlobal('fetch', sim.fetch);
  const path = await writeManifest(manifestItems(sim, s.rows));
  const { result, ms } = await submit(sim, makeClient(), path, {
    dryRun: s.dryRun,
    returnSuccesses: s.returnSuccesses,
    ...(pacing ?? {}),
  });
  return { sim, result, ms, path };
}

const PACING_ENV = [
  'PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY',
  'PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS',
  'PLYTIX_MANIFEST_LIVE_CONCURRENCY',
  'PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS',
];

beforeEach(() => {
  vi.useFakeTimers(FAKE);
  // The defaults under test, not whatever the developer's shell exports.
  for (const name of PACING_ENV) vi.stubEnv(name, '');
  vi.stubEnv('PLYTIX_RATE_LIMIT', '');
  vi.stubEnv('PLYTIX_DRY_RUN_LIVE_GAP_MS', '');
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const report: string[] = [];
afterEach(() => {
  if (process.env.PLYTIX_SIM_REPORT && report.length) console.log(report.splice(0).join('\n'));
});
const line = (name: string, requests: number, oldMs: number, newMs: number) =>
  `${name.padEnd(34)} requests ${String(requests).padStart(2)}  origin/main ${(oldMs / 1000).toFixed(1)} s  ` +
  `this branch ${(newMs / 1000).toFixed(1)} s`;

describe('dry runs: same requests, paced by the bucket alone', () => {
  for (const s of DRY) {
    it(`${s.name}: identical requests and result, a fraction of the time`, async () => {
      const old = await runScenario(s, OLD_PACING);
      const now = await runScenario(s);

      // One SKU search and one guard GET per row, however the rows are paced.
      for (const run of [old, now]) {
        expect(run.sim.count('POST', '/api/v2/products/search')).toBe(1);
        expect(run.sim.count('GET')).toBe(s.rows);
        expect(run.sim.count('PATCH')).toBe(0);
        // The client's bucket (80 % of 50 / 10 s) still bounds every window.
        expect(run.sim.maxInWindow()).toBeLessThanOrEqual(40);
      }
      expect(now.sim.fetch.mock.calls.filter(([u]) => String(u) === AUTH_URL)).toHaveLength(1);
      expect(schedule(old.sim)).toBe(ORIGIN_MAIN_SCHEDULE[s.golden]);
      expect(now.result).toEqual(old.result);
      expect(now.result).toMatchObject({ status: 'finished', dry_run: true, would_patch: s.rows });

      report.push(line(s.name, now.sim.log.length, old.ms, now.ms));
      expect(now.ms).toBeLessThanOrEqual(s.rows > 10 ? 1_500 : 1_000);
      expect(old.ms).toBeGreaterThanOrEqual(s.rows > 10 ? 10_000 : 5_000);
    });
  }

  it('the dry-run environment pair restores the origin/main schedule exactly', async () => {
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY', '3');
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS', '500');
    const run = await runScenario(DRY[0]);
    expect(schedule(run.sim)).toBe(ORIGIN_MAIN_SCHEDULE['dry-20']);
    expect(run.ms).toBe(10_500);
  });
});

describe('live submits: same requests, paced by the bucket alone', () => {
  for (const s of LIVE) {
    it(`${s.name}: identical requests and receipt, less idle time`, async () => {
      const old = await runScenario(s, OLD_PACING);
      const now = await runScenario(s);

      // One SKU search, one guard GET and one PATCH per row: no readback, no attribute lookup.
      for (const run of [old, now]) {
        expect(run.sim.count('POST', '/api/v2/products/search')).toBe(1);
        expect(run.sim.count('GET')).toBe(s.rows);
        expect(run.sim.count('PATCH')).toBe(s.rows);
        expect(run.sim.maxInWindow()).toBeLessThanOrEqual(40);
      }
      expect(schedule(old.sim)).toBe(ORIGIN_MAIN_SCHEDULE[s.golden]);
      expect(now.result).toEqual(old.result);
      expect(now.result).toEqual(cleanLiveReceipt(s.rows, s.returnSuccesses === true));
      expect([...now.sim.products.values()]).toEqual([...old.sim.products.values()]);

      report.push(line(s.name, now.sim.log.length, old.ms, now.ms));
      if (now.sim.log.length > 40) {
        // 41 requests cannot fit in one 40-request window: the last PATCH waits for the first
        // request to age out, so a 20-row live call is bounded by the bucket, not by pacing.
        expect(now.ms).toBeGreaterThanOrEqual(10_000);
        expect(now.ms).toBeLessThan(old.ms);
      } else {
        expect(now.ms * 3).toBeLessThan(old.ms);
      }
    });
  }

  it('the live environment pair restores the origin/main schedule exactly', async () => {
    vi.stubEnv('PLYTIX_MANIFEST_LIVE_CONCURRENCY', '3');
    vi.stubEnv('PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS', '500');
    for (const s of [LIVE[1], LIVE[3]]) {
      const run = await runScenario(s);
      expect(schedule(run.sim)).toBe(ORIGIN_MAIN_SCHEDULE[s.golden]);
    }
  });

  it('each mode reads only its own environment pair', async () => {
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY', '3');
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS', '500');
    const live = await runScenario(LIVE[3]);
    expect(live.ms).toBeLessThanOrEqual(2_500);
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY', '');
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS', '');
    vi.stubEnv('PLYTIX_MANIFEST_LIVE_CONCURRENCY', '3');
    vi.stubEnv('PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS', '500');
    const dry = await runScenario(DRY[0]);
    expect(dry.ms).toBeLessThanOrEqual(1_500);
  });

  it('the default dry-to-live gap is one window: no 10 s window holds requests from both', async () => {
    expect(DEFAULT_DRY_RUN_LIVE_GAP_MS).toBe(10_000);
    const sim = new SimPlytix(20);
    vi.stubGlobal('fetch', sim.fetch);
    const client = makeClient();
    const path = await writeManifest(manifestItems(sim, 20));
    const dry = await submit(sim, client, path, { dryRun: true });
    const dryRequests = sim.log.length;
    const live = await submit(sim, client, path, { returnSuccesses: true });
    // Submitted at once, the live call waits out the whole gap before its first request.
    expect(live.result).toMatchObject({ status: 'finished', paced_ms: 10_000 });
    const lastDry = sim.log[dryRequests - 1].at;
    const firstLive = sim.log[dryRequests].at;
    expect(firstLive - lastDry).toBeGreaterThanOrEqual(10_000);
    expect(sim.maxInWindow()).toBeLessThanOrEqual(40);
    report.push(`dry + live back to back, default gap: dry ${(dry.ms / 1000).toFixed(1)} s, live ${(live.ms / 1000).toFixed(1)} s incl. the 10 s gap`);
  });

  it('a dry run then its live submit with no gap: the bucket, not a sleep, keeps the window', async () => {
    const sim = new SimPlytix(20);
    vi.stubGlobal('fetch', sim.fetch);
    vi.stubEnv('PLYTIX_DRY_RUN_LIVE_GAP_MS', '0');
    const client = makeClient();
    const path = await writeManifest(manifestItems(sim, 20));
    const dry = await submit(sim, client, path, { dryRun: true });
    const live = await submit(sim, client, path, { returnSuccesses: true });
    expect(dry.result).toMatchObject({ status: 'finished', would_patch: 20 });
    expect(live.result).toEqual(cleanLiveReceipt(20, true));
    expect(sim.log).toHaveLength(62);
    expect(sim.maxInWindow()).toBeLessThanOrEqual(40);
    report.push(`dry + live back to back, no gap: dry ${(dry.ms / 1000).toFixed(1)} s, live ${(live.ms / 1000).toFixed(1)} s`);
  });
});

describe('manifest pacing: guard and receipt semantics are unchanged', () => {
  async function mixed(pacing?: { concurrency: number; requestDelayMs: number }) {
    const sim = new SimPlytix(20);
    vi.stubGlobal('fetch', sim.fetch);
    const items = manifestItems(sim, 20);
    // Drift after the manifest was built: an if_match field and an expected_attributes value.
    sim.products.get('pid-003')!.attributes.description = 'edited by someone else';
    sim.products.get('pid-007')!.attributes.list_price = 11;
    sim.getStatus.set('pid-012', 404); // guard read fails at the transport: never patched
    sim.patchStatus.set('pid-015', 502); // PATCH outcome unknown: not "unwritten"
    const path = await writeManifest(items);
    const dry = await submit(sim, makeClient(), path, { dryRun: true, ...(pacing ?? {}) });
    const live = await submit(sim, makeClient(), path, { returnSuccesses: true, ...(pacing ?? {}) });
    return { sim, dry: dry.result, live: live.result };
  }

  it('conflict, read and patch failures come back exactly as before', async () => {
    const old = await mixed(OLD_PACING);
    const now = await mixed();
    expect(now.dry).toEqual(old.dry);
    expect(now.live).toEqual(old.live);
    expect([...now.sim.products.values()]).toEqual([...old.sim.products.values()]);

    expect(now.dry.failures.map((f) => [f.key, f.stage, f.errors[0].field])).toEqual([
      ['SKU-3', 'conflict', 'if_match.attributes.description'],
      ['SKU-7', 'conflict', 'expected_attributes.list_price'],
      ['SKU-12', 'read', undefined],
    ]);
    expect(now.live).toMatchObject({
      status: 'partial',
      summary: { total: 20, succeeded: 16, failed: 4, skipped: 3 },
      unwritten: [{ index: 12, key: 'SKU-12' }],
    });
    expect(now.live.failures.map((f) => [f.key, f.stage])).toEqual([
      ['SKU-3', 'conflict'],
      ['SKU-7', 'conflict'],
      ['SKU-12', 'read'],
      ['SKU-15', 'patch'],
    ]);
    const successes = 'successes' in now.live ? now.live.successes ?? [] : [];
    expect(successes.map((s) => s.index)).toEqual([0, 1, 2, 4, 5, 6, 8, 9, 10, 11, 13, 14, 16, 17, 18, 19]);
    expect(successes[0]).toEqual({ index: 0, key: 'SKU-0', product_id: 'pid-000', modified: 'pid-000@1' });
  });

  it('every PATCH follows its own guard read, and rows start in manifest order', async () => {
    const { sim } = await mixed();
    const live = sim.log.slice(sim.log.findLastIndex((r) => r.method === 'POST'));
    const firstGet = new Map<string, number>();
    const patches: Array<[string, number]> = [];
    live.forEach((r, i) => {
      if (r.method === 'GET' && r.id && !firstGet.has(r.id)) firstGet.set(r.id, i);
      if (r.method === 'PATCH' && r.id) patches.push([r.id, i]);
    });
    // Only rows whose guard passed were patched, each after its own read.
    expect(patches.map(([id]) => id).sort()).toEqual(
      [...firstGet.keys()].filter((id) => !['pid-003', 'pid-007', 'pid-012'].includes(id)).sort()
    );
    for (const [id, at] of patches) expect(firstGet.get(id)!).toBeLessThan(at);
    // Guard reads are dispatched in manifest order (FIFO bucket), so a row's read always goes out
    // before any later row's PATCH: "children before their parent" ordering still protects them.
    const getOrder = [...firstGet.keys()];
    expect(getOrder).toEqual([...getOrder].sort());
    for (const [id, at] of patches) {
      for (const [earlier, readAt] of firstGet) if (earlier < id) expect(readAt).toBeLessThan(at);
    }
  });

  async function storm(rows: number, dryRun: boolean, fromMs: number, pacing?: { concurrency: number; requestDelayMs: number }) {
    vi.spyOn(console, 'error').mockImplementation(() => undefined); // the client's retry log lines
    const sim = new SimPlytix(rows);
    vi.stubGlobal('fetch', sim.fetch);
    const path = await writeManifest(manifestItems(sim, rows));
    // Another session blows the account window `fromMs` into the call, for longer than any retry.
    const start = Date.now();
    sim.storm = [start + fromMs, start + 600_000];
    const { result, ms } = await submit(sim, makeClient(), path, { dryRun, returnSuccesses: true, ...(pacing ?? {}) });
    return { sim, result, ms, rejected: sim.log.filter((r) => r.at >= start + fromMs).length };
  }

  const STORMS = [
    [20, true, 1_000],
    [20, false, 1_000],
    [20, false, 2_500],
    [10, false, 600],
  ] as const;
  for (const [rows, dryRun, fromMs] of STORMS) {
    const kind = dryRun ? 'dry run' : 'live';
    it(`a 429 storm (${kind}, ${rows} rows, from ${fromMs} ms) leaves every row landed or safe to resubmit`, async () => {
      const old = await storm(rows, dryRun, fromMs, OLD_PACING);
      const now = await storm(rows, dryRun, fromMs);
      for (const { sim, result } of [old, now]) {
        const successes = 'successes' in result ? result.successes ?? [] : [];
        const unwritten = new Set(('unwritten' in result ? result.unwritten ?? [] : []).map((u) => u.index));
        expect(result.summary.total).toBe(rows);
        const clean = dryRun ? (result as { would_patch: number }).would_patch : successes.length;
        expect(clean + result.failures.length).toBe(rows);
        for (const failure of result.failures) {
          expect(['read', 'patch', 'deferred']).toContain(failure.stage);
          if (failure.stage !== 'deferred') expect(failure.errors[0].msg).toMatch(/429|rate limit/);
          // Every 429 failure wrote nothing in its request and is safe to resubmit unchanged.
          if (!dryRun) expect(unwritten.has(failure.index)).toBe(true);
        }
        expect(result.status).toBe(successes.length > 0 ? 'partial' : 'finished');
        // Exactly the rows reported landed were written.
        const patched = new Set(successes.map((s) => s.product_id));
        for (const product of sim.products.values()) {
          expect(product.attributes.description === 'old').toBe(!patched.has(product.id));
        }
        expect(sim.maxInWindow()).toBeLessThanOrEqual(40);
      }
      // Requests sent into the blown window: each row in flight spends its client-level budget
      // (4 attempts), then only the row holding the retry lane retries (3 x 4 more) before the
      // batch halts. origin/main had no lane: 3 rows in flight sent 48 here, and 10 would send 160.
      const inFlight = (pacing: { concurrency: number }) => Math.min(rows, pacing.concurrency);
      const bound = (n: number) => 4 * n + 3 * 4;
      expect(old.rejected).toBeLessThanOrEqual(bound(inFlight(OLD_PACING)));
      expect(now.rejected).toBeLessThanOrEqual(bound(inFlight(manifestPacing(dryRun, {}, {}))));
      if (process.env.PLYTIX_SIM_REPORT) {
        const fmt = (r: typeof now) =>
          `landed ${r.result.summary.succeeded}, requests into the storm ${r.rejected}, ${(r.ms / 1000).toFixed(1)} s`;
        console.log(`storm ${kind} ${rows} rows from ${fromMs} ms: 3 rows ${fmt(old)} | default ${fmt(now)}`);
      }
    });
  }
});

describe('retry lane: rows in flight retry one at a time', () => {
  const rateLimited = () =>
    new PlytixError(
      '429 rate limited after 4 attempts: {"message":"API rate limit exceeded","limit":50,"window_size":10}',
      429,
      '{"message":"API rate limit exceeded","limit":50,"window_size":10}',
      { limit: 50, windowSeconds: 10 }
    );
  const guarded = (sku: string) => ({ sku, attributes: { list_price: 2 }, expected_attributes: { list_price: 1 } });

  function ops(get: (id: string, call: number) => Promise<PlytixResult<PlytixProduct>>) {
    const calls: string[] = [];
    const o: BatchUpdateOperations = {
      getProduct: vi.fn(async (id: string) => {
        calls.push(`GET ${id}`);
        return get(id, calls.filter((c) => c === `GET ${id}`).length);
      }),
      resolveProductIdsBySku: vi.fn(async (skus: string[]) => new Map(skus.map((s) => [s, [{ id: `id-${s}`, sku: s }]]))),
      updateProduct: vi.fn(async (id: string) => {
        calls.push(`PATCH ${id}`);
        return { data: [{ id, modified: 'm' }] };
      }),
    };
    return { o, calls };
  }
  const live = { data: [{ id: 'x', attributes: { list_price: 1 } }] };
  async function settle<T>(pending: Promise<T>): Promise<T> {
    await vi.advanceTimersByTimeAsync(120_000);
    return pending;
  }

  it("a second row's retry waits for the first row's retries to finish", async () => {
    // A and B both meet a 429 on their first read; A lands on its first retry.
    const { o, calls } = ops(async (id, n) => {
      if (n === 1) throw rateLimited();
      return { data: [{ ...live.data[0], id }] };
    });
    const result = await settle(
      executeBatchUpdate(o, [guarded('A'), guarded('B')], { maxItems: 20, concurrency: 2, requestDelayMs: 0 })
    );
    expect(result).toMatchObject({ status: 'finished', summary: { succeeded: 2, failed: 0 } });
    expect(calls).toEqual(['GET id-A', 'GET id-B', 'GET id-A', 'PATCH id-A', 'GET id-B', 'PATCH id-B']);
  });

  it('once the row holding the lane gives up on a 429, queued rows stop without another request', async () => {
    const { o, calls } = ops(async () => {
      throw rateLimited();
    });
    const rows = ['A', 'B', 'C', 'D'].map(guarded);
    const result = await settle(executeBatchUpdate(o, rows, { maxItems: 20, concurrency: 4, requestDelayMs: 0 }));
    // A: first read + 3 retries. B, C and D: their first read only (without the lane, 4 each).
    expect(calls.filter((c) => c === 'GET id-A')).toHaveLength(4);
    for (const id of ['id-B', 'id-C', 'id-D']) expect(calls.filter((c) => c === `GET ${id}`)).toHaveLength(1);
    expect(o.updateProduct).not.toHaveBeenCalled();
    expect(result.failures.map((f) => [f.key, f.stage])).toEqual([
      ['A', 'read'],
      ['B', 'read'],
      ['C', 'read'],
      ['D', 'read'],
    ]);
    for (const failure of result.failures) expect(failure.errors[0].msg).toMatch(/^429 rate limited/);
    expect('unwritten' in result && result.unwritten?.map((u) => u.key)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('a concurrency of 0 or NaN still runs every row instead of reporting it patched', async () => {
    for (const concurrency of [0, Number.NaN]) {
      const { o } = ops(async (id) => ({ data: [{ ...live.data[0], id }] }));
      const result = await settle(
        executeBatchUpdate(o, ['A', 'B'].map(guarded), { maxItems: 20, concurrency, requestDelayMs: 0, returnSuccesses: true })
      );
      expect(o.updateProduct).toHaveBeenCalledTimes(2);
      expect('successes' in result && result.successes?.map((s) => s.key)).toEqual(['A', 'B']);
    }
  });

  it('a dry run uses the same lane', async () => {
    const { o, calls } = ops(async () => {
      throw rateLimited();
    });
    const result = await settle(
      executeBatchUpdate(o, ['A', 'B', 'C'].map(guarded), { maxItems: 20, concurrency: 3, requestDelayMs: 0, dryRun: true })
    );
    expect(calls).toHaveLength(4 + 1 + 1);
    expect(result.failures.map((f) => f.stage)).toEqual(['read', 'read', 'read']);
    expect(result).toMatchObject({ would_patch: 0 });
  });
});

describe('manifestPacing', () => {
  it('paces dry runs and live submits on the bucket alone', () => {
    const bucketOnly = { concurrency: MANIFEST_BATCH_CONCURRENCY, requestDelayMs: MANIFEST_BATCH_REQUEST_DELAY_MS };
    expect(manifestPacing(true, {}, {})).toEqual(bucketOnly);
    expect(manifestPacing(false, {}, {})).toEqual(bucketOnly);
    expect(MANIFEST_BATCH_REQUEST_DELAY_MS).toBe(0);
  });

  it('restores the old dry-run pacing from the environment, and an explicit option wins', () => {
    const env = { PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY: '3', PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS: '500' };
    expect(manifestPacing(true, {}, env)).toEqual({ concurrency: 3, requestDelayMs: 500 });
    expect(manifestPacing(true, { concurrency: 1, requestDelayMs: 0 }, env)).toEqual({ concurrency: 1, requestDelayMs: 0 });
    // Each pair reaches only its own mode.
    expect(manifestPacing(false, {}, env)).toEqual(manifestPacing(false, {}, {}));
    const live = { PLYTIX_MANIFEST_LIVE_CONCURRENCY: '3', PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS: '500' };
    expect(manifestPacing(false, {}, live)).toEqual(OLD_PACING);
    expect(manifestPacing(true, {}, live)).toEqual(manifestPacing(true, {}, {}));
  });

  it('ignores an unusable environment value instead of turning pacing off', () => {
    for (const bad of ['0', '-1', '21', '2.5', 'lots', '']) {
      expect(manifestPacing(true, {}, { PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY: bad }).concurrency).toBe(
        MANIFEST_BATCH_CONCURRENCY
      );
    }
    expect(manifestPacing(true, {}, { PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS: '99999' }).requestDelayMs).toBe(
      MANIFEST_BATCH_REQUEST_DELAY_MS
    );
    for (const bad of ['0', '21', 'x']) {
      expect(manifestPacing(false, {}, { PLYTIX_MANIFEST_LIVE_CONCURRENCY: bad }).concurrency).toBe(
        MANIFEST_BATCH_CONCURRENCY
      );
    }
  });

  it('is what the manifest executor hands the client', async () => {
    vi.useRealTimers();
    const path = await writeManifest([{ product_id: 'p1', attributes: { a: 1 } }]);
    const outcome: BatchUpdateResult = {
      status: 'finished',
      summary: { total: 1, succeeded: 1, failed: 0, skipped: 0 },
      failures: [],
    };
    const batch = vi.fn().mockResolvedValue(outcome);
    await executeManifestUpdate({ batchUpdateProducts: batch }, path, { dryRun: true, writeReceipt: false });
    await executeManifestUpdate({ batchUpdateProducts: batch }, path, { writeReceipt: false });
    expect(batch.mock.calls[0][1]).toMatchObject({ dryRun: true, ...manifestPacing(true, {}, {}) });
    expect(batch.mock.calls[1][1]).toMatchObject({ dryRun: false, ...manifestPacing(false, {}, {}) });
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY', '3');
    vi.stubEnv('PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS', '500');
    await executeManifestUpdate({ batchUpdateProducts: batch }, path, { dryRun: true, writeReceipt: false });
    expect(batch.mock.calls[2][1]).toMatchObject({ concurrency: 3, requestDelayMs: 500 });
  });
});
