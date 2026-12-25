/**
 * Recomputes the change-detection `hash` for every product in `data.json`
 * in place, using the current `getHash` implementation. Run this once after
 * changing the hashing logic (e.g. the order-independent `taste` canonicalization
 * or adding hashed columns to the schema) so that stored hashes match what the
 * next sync produces and no product is needlessly re-fetched.
 *
 * Gated by `HASH_VERSION`: hashes are only rewritten when the dataset's stored
 * `metadata.HashVersion` differs from `HASH_VERSION`. This matters because the
 * sync stores hashes derived from *search* payloads, while rehash only has the
 * stored *detail-merged* values; for hashed columns that diverge between the two
 * sources (e.g. `name`), recomputing every run would make those products look
 * changed forever. Bump `HASH_VERSION` when the hashing logic changes; the sync
 * persists the matching version so rehash becomes a no-op again.
 *
 * The fetch-data workflow and `seed.ts` run this on the seeded dataset right before the sync,
 * so the first run after a hashing change degrades gracefully to only re-fetching
 * products whose data actually differs.
 *
 * Stored `values` are aligned to the current schema length (new columns are
 * padded with null) on every run, and the recomputed `hash` is written back
 * only when the version gate allows it; everything else is left untouched.
 *
 * Hashes are stored in hashes.json next to data.json (see dataset-file.ts).
 *
 * Usage:
 *   bun run scripts/data/rehash.ts          # rewrites ./data.json and ./hashes.json
 *   bun run scripts/data/rehash.ts --dev    # rewrites ./static/data.json and ./static/hashes.json
 */

import { HASH_VERSION, alignValues, getHash, getHashValues } from './constants.ts';
import type { MigratedProduct } from './types.ts';
import { isMigratedProduct } from './guards.ts';
import { DATA_PATH, HASHES_PATH, readDataset, writeDataset } from './dataset-file.ts';

export async function rehash(): Promise<void> {
	// Hashes are kept in a separate file; readDataset merges them back in
	const data = await readDataset(DATA_PATH, HASHES_PATH);
	if (!data) {
		throw new Error(`Dataset not found: ${DATA_PATH}`);
	}
	const products = data.products ?? {};

	// Only rewrite hashes when the hash algorithm/field set has changed. Those
	// hashes are produced from search payloads by the sync, while rehash can only
	// see the stored detail-merged values — for hashed columns where the two
	// sources differ (e.g. `name` gaining a packaging suffix in search), blindly
	// recomputing every run makes the sync re-fetch those products forever.
	const shouldRehash = data.metadata?.HashVersion !== HASH_VERSION;

	let changed = 0;
	let aligned = 0;
	let unchanged = 0;

	for (const product of Object.values(products)) {
		if (!isMigratedProduct(product)) continue;

		const values = alignValues(product.values);
		if (values !== product.values) {
			product.values = values;
			aligned++;
		}

		if (!shouldRehash) continue;

		const newHash = getHash(getHashValues(product.values));
		if (newHash !== product.hash) {
			product.hash = newHash;
			changed++;
		} else {
			unchanged++;
		}
	}

	if (shouldRehash) data.metadata = { ...data.metadata, HashVersion: HASH_VERSION };

	// Values may have been realigned, so the precomputed filter index is rebuilt too
	await writeDataset(data, DATA_PATH, HASHES_PATH);
	console.log(
		shouldRehash
			? `✅ Rehash valmis (${DATA_PATH}): ${changed} hashia päivitetty, ${aligned} riviä täsmäytetty, ${unchanged} ennallaan.`
			: `ℹ️  Rehash ohitettu (${DATA_PATH}): hashversio ${HASH_VERSION} ajantasalla, ${aligned} riviä täsmäytetty.`
	);
}

if (import.meta.main) {
	rehash().catch((err) => {
		console.error('Error during rehash:', err);
		process.exit(1);
	});
}
