/**
 * Attributes this server must not write, because another system owns them.
 *
 * `PLYTIX_PROTECTED_ATTRIBUTES_FILE` names a JSON file whose `attributes` object is keyed by
 * attribute label, for example `{"attributes": {"key_specs": {...}}}`. It is read again before every
 * write, so a change applies without a restart. When the variable is set and the file cannot be
 * read, writes that carry attributes are refused. Unset means nothing is protected.
 */

import { readFileSync } from 'node:fs';
import { PlytixError } from './types.js';

export const PROTECTED_ATTRIBUTES_ENV = 'PLYTIX_PROTECTED_ATTRIBUTES_FILE';

const normalise = (label: string) => label.trim().toLowerCase().replace(/^attributes\./, '');

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadProtected(path: string): Set<string> {
  let attributes: unknown;
  try {
    attributes = (JSON.parse(readFileSync(path, 'utf8')) as { attributes?: unknown } | null)?.attributes;
  } catch (error) {
    throw new PlytixError(`Write refused: cannot read the protected attribute list ${path} (${error})`);
  }
  if (!isObject(attributes)) {
    throw new PlytixError(`Write refused: ${path} has no "attributes" object`);
  }
  return new Set(Object.keys(attributes).map(normalise));
}

/** Attribute labels one product body sets, clears, resyncs or links media to. */
function labelsIn(body: unknown): string[] {
  if (!isObject(body)) return [];
  const labels = isObject(body.attributes) ? Object.keys(body.attributes) : [];
  if (Array.isArray(body.attribute_labels)) labels.push(...body.attribute_labels.map(String));
  if (typeof body.attribute_label === 'string') labels.push(body.attribute_label);
  return labels;
}

/** Throws when any of these product bodies carries a protected attribute. Call before writing. */
export function assertNoProtectedAttributes(
  bodies: unknown[],
  path: string | undefined = process.env[PROTECTED_ATTRIBUTES_ENV]
): void {
  if (!path?.trim()) return;
  const labels = new Set(bodies.flatMap(labelsIn));
  if (labels.size === 0) return;
  const protectedLabels = loadProtected(path.trim());
  const refused = [...labels].filter((label) => protectedLabels.has(normalise(label))).sort();
  if (refused.length > 0) {
    throw new PlytixError(
      `Write refused, nothing was sent: ${refused.join(', ')} ${refused.length === 1 ? 'is' : 'are'} owned by another ` +
        `system and must not be written to Plytix directly (see ${path.trim()})`
    );
  }
}

/** The product bodies inside one API request, or none when it is not a product write. */
export function productWriteBodies(method: string, endpoint: string, body: unknown): unknown[] {
  if (method === 'GET' || method === 'DELETE' || typeof body !== 'string') return [];
  const path = endpoint.split('?')[0].replace(/\/+$/, '');
  if (!/^\/api\/v\d+\/(bulk\/)?products(\/|$)/.test(path) || path.endsWith('/products/search')) return [];
  const parsed = JSON.parse(body) as unknown;
  if (!isObject(parsed) || !Array.isArray(parsed.products)) return [parsed];
  return parsed.products.map((row) => (isObject(row) ? row.data : row));
}
