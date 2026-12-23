import { AllColumns } from '$lib/utils/constants/columns';
import type { PriceListItem } from '$lib/types';

/** Holiday editions of the Daily: on these days most of the pool is seasonal products. */
export type DailyTheme = 'christmas' | 'newYear';

export const DAILY_THEME_LABELS: Record<DailyTheme, string> = {
	christmas: 'Joulun Daily',
	newYear: 'Uudenvuoden Daily'
};

const CHRISTMAS_NAME = /glögi|glögg|glogg|joulu|christmas|xmas|\bjul(e|öl|bock)?\b/i;
const SPARKLING_TYPE = /kuohuviini|samppanja/i;

const THEMES: Record<DailyTheme, { days: string[]; matches: (p: PriceListItem) => boolean }> = {
	christmas: {
		days: ['12-24', '12-25', '12-26'],
		matches: (p) => CHRISTMAS_NAME.test(String(p[AllColumns.Name]))
	},
	newYear: {
		days: ['12-31'],
		matches: (p) => SPARKLING_TYPE.test(`${p[AllColumns.Type]} ${p[AllColumns.SubType]}`)
	}
};

/** The theme of an ISO date, or null on an ordinary day. */
export function themeForDate(date: string): DailyTheme | null {
	const monthDay = date.slice(5);
	const themes = Object.keys(THEMES) as DailyTheme[];
	return themes.find((theme) => THEMES[theme].days.includes(monthDay)) ?? null;
}

export function matchesTheme(product: PriceListItem, theme: DailyTheme): boolean {
	return THEMES[theme].matches(product);
}
