import { unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { PlytixClient } from '../client.js';
import type { BatchUpdateResult, MutationGuard } from '../types.js';
import {
  MANIFEST_BATCH_CONCURRENCY,
  MANIFEST_BATCH_REQUEST_DELAY_MS,
  MANIFEST_MAX_CONCURRENCY,
  MANIFEST_MAX_ITEMS,
} from './helpers.js';
import { readBatchManifest, writeBatchReceipt, writeExclusiveFile } from './manifest.js';

export type ManifestResult = BatchUpdateResult & { receipt_path?: string; receipt_error?: string };
export interface ManifestSubmitOptions {
  dryRun?: boolean;
  returnSuccesses?: boolean;
  writeReceipt?: boolean;
  compact?: boolean;
  /** Only for a trusted caller that already owns the submission attempt. */
  beforeMutation?: MutationGuard;
  expectedSha256?: string;
  requireReceipt?: boolean;
  /** Rows in flight at once; see manifestPacing. */
  concurrency?: number;
  /** Fixed gap between row starts; see manifestPacing. */
  requestDelayMs?: number;
}

export interface ManifestPacing {
  concurrency: number;
  requestDelayMs: number;
}

interface PacingMode extends ManifestPacing {
  /** Environment variables that override this mode's defaults, when it has any. */
  concurrencyEnv?: string;
  requestDelayEnv?: string;
}

/**
 * Dry runs and live submits are both paced by the client's token bucket alone:
 * MANIFEST_BATCH_CONCURRENCY rows in flight and no fixed row gap. Each mode has its own pair of
 * environment variables, so one can go back to the runner defaults (DEFAULT_BATCH_CONCURRENCY
 * rows, DEFAULT_BATCH_REQUEST_DELAY_MS between row starts) without the other.
 */
export const MANIFEST_PACING: Readonly<Record<'dryRun' | 'live', Readonly<PacingMode>>> = {
  dryRun: {
    concurrency: MANIFEST_BATCH_CONCURRENCY,
    requestDelayMs: MANIFEST_BATCH_REQUEST_DELAY_MS,
    concurrencyEnv: 'PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY',
    requestDelayEnv: 'PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS',
  },
  live: {
    concurrency: MANIFEST_BATCH_CONCURRENCY,
    requestDelayMs: MANIFEST_BATCH_REQUEST_DELAY_MS,
    concurrencyEnv: 'PLYTIX_MANIFEST_LIVE_CONCURRENCY',
    requestDelayEnv: 'PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS',
  },
};

/**
 * Row pacing for one manifest submit. An explicit option wins; otherwise the mode's environment
 * variables (concurrency 1 to MANIFEST_MAX_CONCURRENCY, delay 0 to 10000 ms) and then its
 * defaults apply. `3` and `500` in `PLYTIX_MANIFEST_DRY_RUN_CONCURRENCY` /
 * `PLYTIX_MANIFEST_DRY_RUN_REQUEST_DELAY_MS`, or in `PLYTIX_MANIFEST_LIVE_CONCURRENCY` /
 * `PLYTIX_MANIFEST_LIVE_REQUEST_DELAY_MS`, restore that mode's earlier pacing (DEFAULT_BATCH_*)
 * with a server restart and no rebuild. A value out of range or not an integer is ignored.
 */
export function manifestPacing(
  dryRun: boolean,
  options: Pick<ManifestSubmitOptions, 'concurrency' | 'requestDelayMs'> = {},
  env: Record<string, string | undefined> = process.env
): ManifestPacing {
  const mode = MANIFEST_PACING[dryRun ? 'dryRun' : 'live'];
  const fromEnv = (name: string | undefined, min: number, max: number) =>
    name ? boundedInteger(env[name], min, max) : undefined;
  return {
    concurrency:
      options.concurrency ?? fromEnv(mode.concurrencyEnv, 1, MANIFEST_MAX_CONCURRENCY) ?? mode.concurrency,
    requestDelayMs:
      options.requestDelayMs ?? fromEnv(mode.requestDelayEnv, 0, 10_000) ?? mode.requestDelayMs,
  };
}

function boundedInteger(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  return value >= min && value <= max ? value : undefined;
}

/** One maintained manifest executor, shared by the MCP tool and deployment adapters. */
export async function executeManifestUpdate(
  client: Pick<PlytixClient, 'batchUpdateProducts'>,
  manifestPath: string,
  options: ManifestSubmitOptions = {}
): Promise<ManifestResult> {
  const manifest = await readBatchManifest(manifestPath);
  if (options.expectedSha256 && manifest.metadata.manifest_sha256 !== options.expectedSha256) {
    throw new Error('Manifest hash differs from the reserved submission');
  }
  if (options.compact && options.writeReceipt === false) {
    throw new Error('Compact response requires retained full receipt');
  }
  if (options.requireReceipt) {
    // Fail before API work when the evidence directory is already unwritable. A later disk
    // failure remains possible; it must return the full result and an explicit receipt_error.
    const probe = `${manifestPath}.receipt-probe.${randomUUID()}`;
    await writeExclusiveFile(probe, 'receipt preflight\n');
    await unlink(probe);
  }
  // A receipt always carries the success rows: a caller's ledger reconciles from it, and a
  // receipt without them leaves a fully landed chunk unknown. `returnSuccesses` only decides
  // whether the rows are also echoed in the response (see manifestResponse).
  const keepsReceipt = options.writeReceipt !== false || options.requireReceipt === true;
  const pacing = manifestPacing(options.dryRun === true, options);
  const result: ManifestResult = await client.batchUpdateProducts(manifest.items, {
    dryRun: options.dryRun === true,
    returnSuccesses: options.returnSuccesses === true || keepsReceipt,
    maxItems: MANIFEST_MAX_ITEMS,
    metadata: manifest.metadata,
    beforeMutation: options.beforeMutation,
    concurrency: pacing.concurrency,
    requestDelayMs: pacing.requestDelayMs,
  });
  if (keepsReceipt) {
    try {
      result.receipt_path = await writeBatchReceipt(manifestPath, result, {
        dryRun: options.dryRun === true,
        manifestSha256: manifest.metadata.manifest_sha256,
      });
    } catch (error) {
      // Never discard already-landed outcomes merely because persistence failed.
      result.receipt_error = error instanceof Error ? error.message : String(error);
    }
  }
  return result;
}

/**
 * Elide successes only after the complete result is durable; failure falls back to full.
 * `echoSuccesses: false` is a caller that did not ask for the rows: they stay in the receipt
 * and out of the response, as before receipts always carried them.
 */
export function manifestResponse(result: ManifestResult, compact = false, echoSuccesses = true): unknown {
  if ((!compact && echoSuccesses) || !result.receipt_path || result.receipt_error) return result;
  const { successes: _successes, ...summary } = result as ManifestResult & { successes?: unknown };
  return compact
    ? { ...summary, response_mode: 'compact', full_result_retained: true }
    : { ...summary, full_result_retained: true };
}
