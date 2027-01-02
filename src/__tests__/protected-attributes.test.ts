import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlytixClient } from '../client.js';
import { PROTECTED_ATTRIBUTES_ENV } from '../protected-attributes.js';

let dir: string;
let list: string;
let sent: string[];

const client = () =>
  new PlytixClient({
    apiKey: 'k',
    apiPassword: 'p',
    baseUrl: 'https://pim.example.com',
    authUrl: 'https://auth.example.com/get-token',
    rateLimit: { limit: 10_000, windowMs: 1000 },
  });

const protect = (...labels: string[]) =>
  writeFileSync(list, JSON.stringify({ attributes: Object.fromEntries(labels.map((l) => [l, {}])) }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'protected-'));
  list = join(dir, 'list.json');
  protect('key_specs');
  vi.stubEnv(PROTECTED_ATTRIBUTES_ENV, list);
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = url.startsWith('https://auth.');
      if (!auth) sent.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      return new Response(JSON.stringify({ data: [auth ? { access_token: 't', expires_in: 900 } : { id: 'p1' }] }), { status: 200 });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('protected attributes', () => {
  const writes: [string, (c: PlytixClient, label: string) => Promise<unknown>][] = [
    ['update', (c, l) => c.updateProduct('p1', { attributes: { [l]: 'x', color: 'red' } })],
    ['clear', (c, l) => c.updateProduct('p1', { attributes: { [l]: null } })],
    ['create', (c, l) => c.createProduct({ sku: 'A', attributes: { [l]: 'x' } })],
    ['variant create', (c, l) => c.createVariant('p1', { sku: 'A', attributes: { [l]: 'x' } })],
    ['resync', (c, l) => c.resyncVariants('p1', [l], ['v1'])],
    ['bulk job', (c, l) => c.submitBulkProductUpdate([{ id: 'p2', data: { label: 'ok' } }, { id: 'p1', data: { attributes: { [l]: 'x' } } }])],
    ['generic call', (c, l) => c.call('/api/v1/products/p1/', { method: 'PATCH', body: JSON.stringify({ attributes: { [l]: 'x' } }) })],
  ];

  it.each(writes)('refuses a %s that carries one, and sends nothing', async (_name, write) => {
    await expect(write(client(), 'key_specs')).rejects.toThrow(/Write refused.*key_specs/);
    await expect(write(client(), 'attributes.Key_Specs')).rejects.toThrow(/Write refused/);
    expect(sent).toEqual([]);
  });

  it.each(writes)('allows a %s of other attributes', async (_name, write) => {
    await write(client(), 'material');
    expect(sent).toHaveLength(1);
  });

  it.each([true, false])('refuses a whole batch when one row carries one (dry run %s)', async (dryRun) => {
    const items = [
      { product_id: 'p2', attributes: { material: 'PVC' } },
      { product_id: 'p1', attributes: { key_specs: 'x' } },
    ];
    await expect(client().batchUpdateProducts(items, { dryRun })).rejects.toThrow(/Write refused/);
    await expect(client().bulkUpdateProducts(items, { dryRun })).rejects.toThrow(/Write refused/);
    expect(sent).toEqual([]);
  });

  it('never gets in the way of reads, or of writes with no attributes', async () => {
    writeFileSync(list, 'not json');
    await client().getProduct('p1');
    await client().searchProducts({ attributes: ['attributes.key_specs'], pagination: { page: 1, page_size: 1 } });
    await client().updateProduct('p1', { label: 'New label' });
    expect(sent).toHaveLength(3);
  });

  it('picks up a changed list without a restart', async () => {
    const c = client();
    await c.updateProduct('p1', { attributes: { faq: 'x' } });
    protect('key_specs', 'faq');
    await expect(c.updateProduct('p1', { attributes: { faq: 'x' } })).rejects.toThrow(/faq/);
  });

  it('checks again before a retry, so a list changed while waiting still applies', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const response = await answer(input, init);
      if (String(input).startsWith('https://auth.')) return response;
      protect('faq');
      return new Response('{}', { status: 429, headers: { 'Retry-After': '0' } });
    });
    await expect(client().updateProduct('p1', { attributes: { faq: 'x' } })).rejects.toThrow(/Write refused.*faq/);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['missing', () => rmSync(list)],
    ['not JSON', () => writeFileSync(list, '{')],
    ['the wrong shape', () => writeFileSync(list, '{"attributes": ["key_specs"]}')],
  ])('refuses attribute writes when the list is %s', async (_name, damage) => {
    damage();
    await expect(client().updateProduct('p1', { attributes: { material: 'PVC' } })).rejects.toThrow(/Write refused/);
    expect(sent).toEqual([]);
  });

  it('protects nothing when the variable is not set', async () => {
    vi.stubEnv(PROTECTED_ATTRIBUTES_ENV, '');
    await client().updateProduct('p1', { attributes: { key_specs: 'x' } });
    expect(sent).toEqual(['PATCH /api/v2/products/p1']);
  });
});
