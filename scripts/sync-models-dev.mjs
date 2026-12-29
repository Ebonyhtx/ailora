#!/usr/bin/env node
/**
 * Offline-safe developer utility to compare Ailora's static model catalog pricing/context windows
 * against `https://models.dev/api.json` (ADR-0115).
 *
 * Usage:
 *   node scripts/sync-models-dev.mjs --dry-run
 *   node scripts/sync-models-dev.mjs --check
 *   node scripts/sync-models-dev.mjs --input ./models-dev-snapshot.json
 *
 * Never invoked by `pnpm test` or `pnpm verify` so offline CI stays deterministic.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODELS_DEV_API_URL = 'https://models.dev/api.json';
const ROOT = process.cwd();

export function extractModelsDevIndex(payload) {
  const index = new Map();
  if (!payload || typeof payload !== 'object') return index;
  for (const [providerId, providerData] of Object.entries(payload)) {
    if (!providerData || typeof providerData !== 'object') continue;
    const models = providerData.models;
    if (!models || typeof models !== 'object') continue;
    for (const [modelKey, modelVal] of Object.entries(models)) {
      if (!modelVal || typeof modelVal !== 'object') continue;
      const id = typeof modelVal.id === 'string' ? modelVal.id : modelKey;
      const record = {
        provider: providerId,
        id,
        context: typeof modelVal.limit?.context === 'number' ? modelVal.limit.context : null,
        maxOutput: typeof modelVal.limit?.output === 'number' ? modelVal.limit.output : null,
        inputPer1M: typeof modelVal.cost?.input === 'number' ? modelVal.cost.input : null,
        outputPer1M: typeof modelVal.cost?.output === 'number' ? modelVal.cost.output : null,
      };
      index.set(`${providerId}/${id}`, record);
      if (!index.has(id)) index.set(id, record);
    }
  }
  return index;
}

/**
 * Loads Ailora's real built pricing + context-window catalogs from `@ailora/model-option-map`.
 */
export async function loadLocalCatalogModels(root = ROOT) {
  const distEntry = join(root, 'packages', 'model-option-map', 'dist', 'index.js');
  if (!existsSync(distEntry)) {
    throw new Error(
      'packages/model-option-map/dist/index.js is missing; run `pnpm --filter @ailora/model-option-map build` first.',
    );
  }
  const mod = await import(pathToFileURL(distEntry).href);
  const priceRules = Array.isArray(mod.MODEL_PRICE_CATALOG) ? mod.MODEL_PRICE_CATALOG : [];
  const bundledModels = Array.isArray(mod.BUNDLED_MODEL_CATALOG) ? mod.BUNDLED_MODEL_CATALOG : [];
  const contextByModel = new Map();
  for (const entry of bundledModels) {
    if (entry && typeof entry.id === 'string' && typeof entry.contextWindow === 'number') {
      contextByModel.set(entry.id, entry.contextWindow);
    }
  }
  const seen = new Set();
  const models = [];
  for (const rule of priceRules) {
    if (!rule || typeof rule.model !== 'string' || seen.has(rule.model)) continue;
    seen.add(rule.model);
    models.push({
      id: rule.model,
      provider: typeof rule.provider === 'string' ? rule.provider : '',
      contextWindow: contextByModel.get(rule.model) ?? null,
      inputPer1M: typeof rule.inputPer1M === 'number' ? rule.inputPer1M : null,
      outputPer1M: typeof rule.outputPer1M === 'number' ? rule.outputPer1M : null,
    });
  }
  return models;
}

export function diffCatalogAgainstModelsDev(localModels, modelsDevIndex) {
  const drifts = [];
  let matched = 0;
  for (const local of localModels) {
    const remote =
      (local.provider ? modelsDevIndex.get(`${local.provider}/${local.id}`) : undefined) ??
      modelsDevIndex.get(local.id);
    if (!remote) continue;
    matched += 1;
    const changes = [];
    if (
      local.contextWindow !== null &&
      remote.context !== null &&
      remote.context !== local.contextWindow
    ) {
      changes.push(`contextWindow: ${local.contextWindow} -> ${remote.context}`);
    }
    if (
      local.inputPer1M !== null &&
      remote.inputPer1M !== null &&
      Math.abs(remote.inputPer1M - local.inputPer1M) > 0.001
    ) {
      changes.push(`inputPer1M: ${local.inputPer1M} -> ${remote.inputPer1M}`);
    }
    if (
      local.outputPer1M !== null &&
      remote.outputPer1M !== null &&
      Math.abs(remote.outputPer1M - local.outputPer1M) > 0.001
    ) {
      changes.push(`outputPer1M: ${local.outputPer1M} -> ${remote.outputPer1M}`);
    }
    if (changes.length > 0) {
      drifts.push({ id: local.id, provider: remote.provider, changes });
    }
  }
  return { matched, drifts };
}

async function loadModelsDevPayload(inputPath) {
  if (inputPath) {
    return JSON.parse(readFileSync(resolve(ROOT, inputPath), 'utf8'));
  }
  const response = await fetch(MODELS_DEV_API_URL, {
    headers: { Accept: 'application/json', 'User-Agent': 'Ailora-ModelSync/0.2' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`models.dev API returned HTTP ${response.status}`);
  }
  return response.json();
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const inputIdx = args.indexOf('--input');
  let inputPath;
  if (inputIdx >= 0) {
    const candidate = args[inputIdx + 1];
    if (!candidate || candidate.startsWith('--')) {
      throw new Error('--input requires a JSON file path argument');
    }
    inputPath = candidate;
  }

  const localModels = await loadLocalCatalogModels(ROOT);
  if (localModels.length === 0) {
    throw new Error('No local models found in @ailora/model-option-map catalog');
  }
  const payload = await loadModelsDevPayload(inputPath);
  const remoteIndex = extractModelsDevIndex(payload);
  const { matched, drifts } = diffCatalogAgainstModelsDev(localModels, remoteIndex);

  console.log(
    `[sync-models-dev] scanned ${localModels.length} local models, matched ${matched} in models.dev (${drifts.length} drift(s)).`,
  );
  for (const drift of drifts) {
    console.log(`- ${drift.id} (${drift.provider}): ${drift.changes.join(', ')}`);
  }
  if (checkOnly && drifts.length > 0) {
    process.exitCode = 1;
  }
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`[sync-models-dev] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
