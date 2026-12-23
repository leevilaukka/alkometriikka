import { describe, expect, it } from 'bun:test';
import { AllColumns } from '$lib/utils/constants/columns';
import type { PriceListItem } from '$lib/types';
import {
	DAILY_POOL_SIZE,
	DAILY_THEMED_POOL_SIZE,
	generateDailyGameManifest,
	reconstructDailyGame
} from '$lib/daily/manifest';
import { themeForDate } from '$lib/daily/themes';

const product = (i: number, name: string, removed = false) =>
	({
		[AllColumns.Number]: String(i),
		[AllColumns.Name]: `${name} ${i}`,
		[AllColumns.Price]: 5 + i / 10,
		[AllColumns.BottleSize]: i % 2 ? 0.75 : 0.5,
		[AllColumns.PricePerLiter]: 10 + i,
		[AllColumns.AlcoholPercentage]: 5 + (i % 30),
		[AllColumns.Manufacturer]: `Maker ${i}`,
		[AllColumns.Country]: `Country ${i}`,
		[AllColumns.Type]: `Type ${i % 6}`,
		[AllColumns.Sugar]: i,
		[AllColumns.Energy]: 100 + i,
		...(removed && { [AllColumns.RemovedFromSelection]: true })
	}) as unknown as PriceListItem;

const ordinary = Array.from({ length: 60 }, (_, i) => product(i + 1, 'Lager'));
const glogi = Array.from({ length: 20 }, (_, i) => product(i + 101, 'Glögi'));
const removed = Array.from({ length: 20 }, (_, i) => product(i + 201, 'Jouluolut', true));

const seasonalCount = (names: string[]) => names.filter((name) => name.startsWith('Glögi')).length;

describe('holiday dailies', () => {
	it('knows the holidays', () => {
		expect(themeForDate('2026-12-24')).toBe('christmas');
		expect(themeForDate('2031-12-26')).toBe('christmas');
		expect(themeForDate('2026-12-31')).toBe('newYear');
		expect(themeForDate('2026-12-23')).toBeNull();
	});

	it('draws most of a holiday pool from seasonal products still on sale', async () => {
		const manifest = await generateDailyGameManifest('2026-12-24', [
			...ordinary,
			...glogi,
			...removed
		]);
		const names = manifest.products.map((p) => p[AllColumns.Name]);
		expect(manifest.theme).toBe('christmas');
		expect(names).toHaveLength(DAILY_POOL_SIZE);
		expect(seasonalCount(names)).toBeGreaterThanOrEqual(DAILY_THEMED_POOL_SIZE);
		expect(names.some((name) => name.startsWith('Jouluolut'))).toBe(false);
		expect(new Set(manifest.products.map((p) => p[AllColumns.Number])).size).toBe(DAILY_POOL_SIZE);
		expect(await reconstructDailyGame(manifest)).not.toBeNull();
	});

	it('bakes an ordinary day when there are too few seasonal products', async () => {
		const manifest = await generateDailyGameManifest('2026-12-24', [
			...ordinary,
			...glogi.slice(0, 3)
		]);
		expect(manifest.theme).toBeUndefined();
	});
});
