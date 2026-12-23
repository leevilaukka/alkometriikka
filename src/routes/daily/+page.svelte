<script lang="ts">
	import { AllColumns } from '$lib/utils/constants/columns';
	import { formatValue } from '$lib/utils/format/format';
	import { LocalStorageKeys } from '$lib/utils/constants/app';
	import { components } from '$lib/utils/ui/styles';
	import type { PriceListItem } from '$lib/types';
	import { createRng } from '$lib/daily/rng';
	import {
		reconstructDailyGame,
		type DailyGameManifest,
		type DailyProduct
	} from '$lib/daily/manifest';
	import { dayNumberForDate } from '$lib/daily/dayNumber';
	import { DAILY_THEME_LABELS, type DailyTheme } from '$lib/daily/themes';
	import {
		DAILY_GAME_VERSION,
		DAILY_QUESTION_COUNT,
		generateDailyGame,
		type GeneratedGame,
		type Question
	} from '$lib/daily/questions';
	import type { DailyStreak, SavedDailyGame, UnlimitedRunState } from '$lib/daily/types';
	import { questionPoints } from '$lib/daily/scoring';
	import {
		clearUnlimitedProgress,
		completeGame,
		loadSavedGame,
		loadStreak,
		loadUnlimitedProgress,
		resetDailyGame,
		saveGame,
		saveUnlimitedProgress
	} from '$lib/daily/storage';
	import { LocalStorageManager } from '$lib/utils/app/storage';
	import { tick } from 'svelte';
	import { dev } from '$app/environment';
	import { base, resolve } from '$app/paths';
	import { goto } from '$app/navigation';
	import { generateTitle, setSEO } from '$lib/utils/app/meta';
	import { handleShare } from '$lib/utils/app/share';
	import { showToast } from '$lib/utils/app/toast.svelte';
	import { sendAnalyticsEvent } from '$lib/utils/app/analytics';
	import ProductImage from '$lib/components/widgets/ProductImage.svelte';
	import { twMerge } from 'tailwind-merge';
	import type { PageProps } from './$types';
	import Icon from '$lib/components/widgets/Icon.svelte';
	import DailyFeedback from '$lib/components/widgets/DailyFeedback.svelte';

	let { data }: PageProps = $props();
	let products = $state<PriceListItem[]>([]);
	/** The day's frozen manifest pool; preferred over the live catalog for display. */
	let pool = $state<PriceListItem[]>([]);
	let game = $state<GeneratedGame | null>(null);
	let saved = $state<SavedDailyGame | null>(null);
	let streak = $state<DailyStreak>(loadStreak());
	let currentIndex = $state(0);
	let selectedAnswer = $state<string | number | null>(null);
	let answered = $state(false);
	let answerPoints = $state(0);
	let points = $state<number[]>([]);
	let correctAnswers = $state<boolean[]>([]);
	let runMode = $state<'daily' | 'unlimited'>('daily');
	let unlimitedEnabled = $state(true);
	let dailyError = $state<string | null>(null);
	const MANIFEST_ATTEMPTS = 3;

	const date = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Helsinki',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).format(new Date());

	const displayDate = new Intl.DateTimeFormat('fi-FI', {
		day: 'numeric',
		month: 'numeric',
		year: 'numeric'
	}).format(new Date(`${date}T12:00:00`));
	const question = $derived(game?.questions[currentIndex]);
	const currentProduct = $derived(question ? findProduct(productIdFor(question)) : undefined);
	const finished = $derived(saved?.completed === true);
	const totalScore = $derived(saved?.score ?? points.reduce((total, value) => total + value, 0));
	const totalCorrect = $derived(saved?.correct ?? correctAnswers.filter(Boolean).length);
	const showcasedProducts = $derived.by(() => {
		if (!game) return [];
		const ids = game.questions.flatMap((currentQuestion) =>
			currentQuestion.type === 'cheaper' ||
			currentQuestion.type === 'efficiency' ||
			currentQuestion.type === 'attribute'
				? currentQuestion.productIds
				: [currentQuestion.productId]
		);
		return [...new Set(ids)]
			.map((id) => findProduct(id))
			.filter((product): product is PriceListItem => Boolean(product));
	});

	function productIdFor(currentQuestion: Question): string {
		return currentQuestion.type === 'cheaper' ||
			currentQuestion.type === 'efficiency' ||
			currentQuestion.type === 'attribute'
			? currentQuestion.productIds[0]
			: currentQuestion.productId;
	}

	function findProduct(id: string): PriceListItem | undefined {
		const frozen =
			runMode === 'daily' ? pool.find((product) => product[AllColumns.Number] === id) : undefined;
		return frozen ?? products.find((product) => product[AllColumns.Number] === id);
	}

	function productName(id: string) {
		return findProduct(id)?.[AllColumns.Name] ?? 'Tuntematon tuote';
	}

	function price(value: number) {
		return new Intl.NumberFormat('fi-FI', { style: 'currency', currency: 'EUR' }).format(value);
	}

	function efficiency(value: number) {
		return `${value.toFixed(2).replace('.', ',')} ml/€`;
	}

	function estimateDetails(product: PriceListItem | undefined) {
		if (!product) return '';
		return [
			product[AllColumns.Manufacturer],
			product[AllColumns.Type],
			product[AllColumns.PackagingType]
		]
			.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
			.join(' · ');
	}

	function attributeTitle(metric: 'alcohol' | 'volume' | 'literPrice' | 'sugar' | 'energy') {
		return {
			alcohol: 'Kummassa on enemmän alkoholia?',
			volume: 'Kummassa on suurempi pakkaus?',
			literPrice: 'Kumpi on litrahinnaltaan halvempi?',
			sugar: 'Kummassa on enemmän sokeria?',
			energy: 'Kummassa on enemmän energiaa?'
		}[metric];
	}

	function attributeValueLabel(
		metric: 'alcohol' | 'volume' | 'literPrice' | 'sugar' | 'energy',
		value: number
	) {
		const decimals =
			metric === 'volume' || metric === 'literPrice' ? 2 : metric === 'alcohol' ? 1 : 0;
		const formatted = value.toFixed(decimals).replace('.', ',');
		switch (metric) {
			case 'alcohol':
				return `${formatted} %`;
			case 'volume':
				return `${formatted} l`;
			case 'literPrice':
				return `${formatted} €/l`;
			case 'sugar':
				return `${formatted} g/l`;
			case 'energy':
				return `${formatted} kcal/100 ml`;
		}
	}

	function choiceTitle(field: 'country' | 'manufacturer' | 'category') {
		return field === 'country'
			? 'Mistä maasta tämä tuote on?'
			: field === 'manufacturer'
				? 'Kuka valmistaa tämän tuotteen?'
				: 'Mihin kategoriaan tämä tuote kuuluu?';
	}

	function manufacturerParts(product: PriceListItem | undefined) {
		if (!product) return null;
		const name = product[AllColumns.Name];
		const manufacturer = product[AllColumns.Manufacturer];
		if (typeof name !== 'string' || typeof manufacturer !== 'string' || !manufacturer.trim())
			return null;
		const start = name.toLocaleLowerCase().indexOf(manufacturer.toLocaleLowerCase());
		if (start < 0) return null;
		return { before: name.slice(0, start), after: name.slice(start + manufacturer.length) };
	}

	function correctAnswerText(currentQuestion: Question) {
		switch (currentQuestion.type) {
			case 'cheaper':
			case 'efficiency':
			case 'attribute':
				return productName(currentQuestion.correctProductId);
			case 'choice':
				return currentQuestion.correctValue;
			case 'price':
			case 'estimate':
				return price(currentQuestion.correctPrice);
		}
	}

	function initialize(catalog: PriceListItem[]) {
		if (game) return;
		products = catalog;
		unlimitedEnabled =
			LocalStorageManager.getItem(LocalStorageKeys.DailyUnlimitedEnabled) !== false;
		const existing = loadSavedGame(date);
		if (existing) {
			runMode = 'daily';
			saved = existing;
			game = existing.game;
			pool = (existing.products ?? []) as unknown as PriceListItem[];
			currentIndex = existing.currentIndex ?? 0;
			points = existing.points ?? [];
			correctAnswers = existing.correctAnswers ?? [];
			selectedAnswer = existing.selectedAnswer ?? null;
			answered = existing.answered ?? false;
			answerPoints = existing.answerPoints ?? 0;
			streak = loadStreak();
			const unlimited = unlimitedEnabled && existing.completed ? loadUnlimitedProgress() : null;
			if (unlimited) restoreUnlimited(unlimited);
			return;
		}
		clearUnlimitedProgress();
		startDaily(catalog);
	}

	function startDaily(catalog: PriceListItem[]) {
		dailyError = null;
		loadDailyGame(date, catalog)
			.then(({ game: generated, products: frozen, theme }) => {
				game = generated;
				pool = frozen as unknown as PriceListItem[];
				saved = {
					date,
					game: generated,
					products: frozen,
					theme,
					currentIndex: 0,
					points: [],
					correctAnswers: [],
					answered: false
				};
				saveGame(saved);
			})
			.catch((error) => {
				dailyError = error instanceof Error ? error.message : 'Päivän peliä ei voitu ladata.';
			});
	}

	function isValidManifest(
		value: DailyGameManifest | null,
		date: string
	): value is DailyGameManifest {
		return (
			value !== null &&
			value.version === DAILY_GAME_VERSION &&
			value.date === date &&
			typeof value.seed === 'string' &&
			value.seed.length > 0 &&
			typeof value.gameHash === 'string' &&
			value.gameHash.length > 0 &&
			Array.isArray(value.products) &&
			value.products.length >= 2
		);
	}

	async function loadDailyGame(
		date: string,
		catalog: PriceListItem[]
	): Promise<{ game: GeneratedGame; products: DailyProduct[]; theme?: DailyTheme }> {
		// The day's questions are pre-baked by the data pipeline into
		// `/daily/<date>.json` so every visitor gets the exact same game and it
		// is already available the moment a new day starts. The file never
		// contains the answers — only a seed, the frozen product pool and the
		// hash of the canonical game — so the game is rebuilt and verified
		// here. Network errors are retried. In production a missing or
		// unverifiable manifest is an error, never a silent local fallback: that
		// fallback would be saved for the whole day and count toward streaks
		// while every other player sees a different game. Dev (no baked files
		// unless `bun run daily --dev`) still falls back to the local generator.
		for (let attempt = 1; attempt <= MANIFEST_ATTEMPTS; attempt++) {
			try {
				const response = await fetch(`${base}/daily/${date}.json`);
				if (response.ok) {
					const manifest = (await response.json()) as DailyGameManifest | null;
					if (isValidManifest(manifest, date)) {
						const game = await reconstructDailyGame(manifest);
						if (game) {
							if (dev) console.info(`[daily] pinned manifest → ${manifest.gameHash} (${date})`);
							return { game, products: manifest.products, theme: manifest.theme };
						}
					}
				}
				// A reachable but missing/invalid file will not fix itself on retry.
				if (dev) console.warn(`[daily] manifest rejected (HTTP ${response.status})`);
				break;
			} catch (error) {
				if (dev) console.warn(`[daily] manifest unavailable (attempt ${attempt})`, error);
				if (attempt < MANIFEST_ATTEMPTS)
					await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
			}
		}
		if (dev)
			return {
				game: generateDailyGame(date, catalog, createRng(`alkometriikka-daily-v1-${date}`)),
				products: []
			};
		throw new Error('Päivän peliä ei voitu ladata.');
	}

	function restoreUnlimited(state: UnlimitedRunState) {
		runMode = 'unlimited';
		game = state.game;
		saved = {
			date,
			game: state.game,
			currentIndex: state.currentIndex,
			points: state.points,
			correctAnswers: state.correctAnswers,
			selectedAnswer: state.selectedAnswer,
			answered: state.answered,
			answerPoints: state.answerPoints,
			completed: state.completed,
			score: state.score,
			correct: state.correct
		};
		currentIndex = state.currentIndex;
		selectedAnswer = state.selectedAnswer;
		answered = state.answered;
		answerPoints = state.answerPoints;
		points = state.points;
		correctAnswers = state.correctAnswers;
	}

	function persistUnlimitedProgress() {
		if (runMode !== 'unlimited' || !game || !saved) return;
		const state: UnlimitedRunState = {
			game,
			currentIndex,
			selectedAnswer,
			answered,
			answerPoints,
			points,
			correctAnswers,
			completed: saved.completed,
			score: saved.score,
			correct: saved.correct
		};
		saveUnlimitedProgress(state);
	}

	function exitUnlimited() {
		clearUnlimitedProgress();
		const existing = loadSavedGame(date);
		if (!existing) return;
		runMode = 'daily';
		saved = existing;
		game = existing.game;
		pool = (existing.products ?? []) as unknown as PriceListItem[];
		currentIndex = existing.currentIndex ?? 0;
		points = existing.points ?? [];
		correctAnswers = existing.correctAnswers ?? [];
		selectedAnswer = existing.selectedAnswer ?? null;
		answered = existing.answered ?? false;
		answerPoints = existing.answerPoints ?? 0;
		streak = loadStreak();
	}

	function startUnlimited() {
		if (!unlimitedEnabled || !saved?.completed || !products.length) return;
		const seed = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
		clearUnlimitedProgress();
		runMode = 'unlimited';
		game = generateDailyGame(`${date}-unlimited-${seed}`, products, createRng(seed));
		saved = { date, game, currentIndex: 0, points: [], correctAnswers: [], answered: false };
		currentIndex = 0;
		selectedAnswer = null;
		answered = false;
		answerPoints = 0;
		points = [];
		correctAnswers = [];
		persistUnlimitedProgress();
	}

	$effect(() => {
		data.alko.then(({ kaljakori }) => initialize(kaljakori.data));
	});

	function answer(value: string | number) {
		if (answered || !question) return;
		if (points.length === 0) {
			sendAnalyticsEvent(runMode === 'daily' ? 'daily_game' : 'unlimited_game', {
				state: 'started',
				date
			});
		}
		selectedAnswer = value;
		answerPoints = questionPoints(question, value);
		points = [...points, answerPoints];
		correctAnswers = [
			...correctAnswers,
			question.type === 'estimate' ? Number(value) === question.correctPrice : answerPoints === 100
		];
		answered = true;
		saved = {
			...saved!,
			currentIndex,
			points,
			correctAnswers,
			selectedAnswer,
			answered,
			answerPoints
		};
		// The answer buttons are now disabled, so move focus to the continue button instead of dropping it.
		tick().then(() => document.getElementById('daily-continue')?.focus());
		if (runMode === 'daily') saveGame(saved);
		else persistUnlimitedProgress();
	}

	function submitEstimate(event: SubmitEvent) {
		event.preventDefault();
		const form = event.currentTarget as HTMLFormElement;
		const value = Number(new FormData(form).get('estimate'));
		if (Number.isFinite(value)) answer(value);
	}

	function continueGame() {
		if (!game || !answered) return;
		if (currentIndex === game.questions.length - 1) {
			const score = points.reduce((total, value) => total + value, 0);
			const correct = correctAnswers.filter(Boolean).length;
			saved = { ...saved!, completed: true, score, correct };
			if (runMode === 'daily') {
				saveGame(saved);
				streak = completeGame(saved, score, correct);
				sendAnalyticsEvent('daily_game', {
					state: 'completed',
					date,
					score,
					questions_right: correct
				});
			} else {
				clearUnlimitedProgress();
				sendAnalyticsEvent('unlimited_game', {
					state: 'completed',
					date,
					score,
					questions_right: correct
				});
			}
			return;
		}
		currentIndex += 1;
		selectedAnswer = null;
		answerPoints = 0;
		answered = false;
		saved = {
			...saved!,
			currentIndex,
			points,
			correctAnswers,
			selectedAnswer: null,
			answered: false,
			answerPoints: 0
		};
		if (runMode === 'daily') saveGame(saved);
		else persistUnlimitedProgress();
	}

	function currentOptions(): (string | number)[] {
		if (!question) return [];
		if (question.type === 'price' || question.type === 'choice') return question.options;
		if (question.type === 'estimate') return [];
		return question.productIds;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest('input, textarea, select, dialog, [role="dialog"]')) return;

		if (runMode === 'unlimited' && event.key.toLowerCase() === 'l') {
			event.preventDefault();
			exitUnlimited();
			return;
		}

		if (finished) {
			const key = event.key.toLowerCase();
			if (key === 'enter' && target?.closest('a, button')) return;
			if (key === 'enter' || key === 'n' || key === 'u') {
				if (!unlimitedEnabled) return;
				event.preventDefault();
				startUnlimited();
			} else if (key === 'a') {
				event.preventDefault();
				goto(resolve('/daily/arkisto/'));
			} else if (key === 'escape' || key === 'b') {
				event.preventDefault();
				goto(resolve('/'));
			}
			return;
		}
		if (!game || !question) return;

		if (answered) {
			if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight') {
				event.preventDefault();
				continueGame();
			}
			return;
		}

		if (question.type === 'estimate') {
			if (/^[0-9]$/.test(event.key))
				document.querySelector<HTMLInputElement>('input[name="estimate"]')?.focus();
			return;
		}

		const options = currentOptions();
		let index = /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : -1;
		if (options.length === 2) {
			if (event.key === 'ArrowLeft') index = 0;
			else if (event.key === 'ArrowRight') index = 1;
		}
		if (index >= 0 && index < options.length) {
			event.preventDefault();
			answer(options[index]);
		}
	}

	function answerLabel(value: number) {
		return price(value);
	}

	function isCorrect(value: string | number) {
		if (!question) return false;
		switch (question.type) {
			case 'price':
				return Number(value) === question.correctPrice;
			case 'estimate':
				return false;
			case 'choice':
				return value === question.correctValue;
			case 'cheaper':
			case 'efficiency':
			case 'attribute':
				return value === question.correctProductId;
		}
	}

	function estimateWasExact() {
		return question?.type === 'estimate' && Number(selectedAnswer) === question.correctPrice;
	}

	function resultEmoji(value: number) {
		return value === 100 ? '🟩' : value > 0 ? '🟨' : '🟥';
	}

	function shareText() {
		const grid = points.map(resultEmoji).join('');
		const title = saved?.theme ? DAILY_THEME_LABELS[saved.theme] : 'Daily';
		return `🍺 Alkometriikka ${title} — ${displayDate}\n${grid}\n${totalCorrect}/${DAILY_QUESTION_COUNT} oikein · ${totalScore} pistettä · 🔥 ${streak.current} päivän putki`;
	}

	async function shareResult(event: MouseEvent) {
		const anchor = event.currentTarget as Element;
		const text = shareText();
		const shared = await handleShare({
			type: 'daily_game',
			title: 'Alkometriikka Daily',
			text,
			url: `${window.location.origin}/daily/`,
			includeSID: true
		});
		if (!shared) showToast({ text: 'Linkki kopioitu leikepöydälle', anchor });
	}

	function resetGame() {
		resetDailyGame();
		location.reload();
	}

	function getFinnishDate() {
		return new Intl.DateTimeFormat('en-CA', {
			timeZone: 'Europe/Helsinki',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit'
		}).format(new Date());
	}

	function helsinkiOffsetMinutes(at: Date) {
		const offset =
			new Intl.DateTimeFormat('en-US', {
				timeZone: 'Europe/Helsinki',
				timeZoneName: 'longOffset'
			})
				.formatToParts(at)
				.find((part) => part.type === 'timeZoneName')?.value ?? 'GMT+02:00';

		const match = offset.match(/GMT([+-])(\d{2}):(\d{2})/);

		return match ? (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1) : 120;
	}

	function timeTillNextDaily() {
		const now = new Date();

		const parts = new Intl.DateTimeFormat('en-CA', {
			timeZone: 'Europe/Helsinki',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit'
		}).formatToParts(now);

		const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);

		const year = get('year');
		const month = get('month');
		const day = get('day');

		// Finnish midnight at the start of tomorrow. Use the offset in effect
		// *at* that midnight, not now: on DST change days they differ.
		const nextMidnightUtc = Date.UTC(year, month - 1, day + 1);
		const guess = nextMidnightUtc - helsinkiOffsetMinutes(now) * 60_000;
		const nextDaily = nextMidnightUtc - helsinkiOffsetMinutes(new Date(guess)) * 60_000;
		const diff = Math.max(0, nextDaily - now.getTime());

		const hours = Math.floor(diff / 3_600_000);
		const minutes = Math.floor((diff % 3_600_000) / 60_000);
		const seconds = Math.floor((diff % 60_000) / 1_000);

		return `${String(hours).padStart(2, '0')}.${String(minutes).padStart(2, '0')}.${String(seconds).padStart(2, '0')}`;
	}

	let dailyDate = getFinnishDate();
	let dailyCountdown = $state(timeTillNextDaily());
	let newDayAvailable = $state(false);
	const dayNumber = dayNumberForDate(date);

	$effect(() => {
		const interval = setInterval(() => {
			const newDate = getFinnishDate();

			dailyCountdown = timeTillNextDaily();

			if (newDate !== dailyDate && !newDayAvailable) {
				// Never yank a half-played run away at midnight: let the player
				// finish (yesterday's game still scores for yesterday) and offer
				// the new day instead of reloading.
				if (points.length > 0 && !saved?.completed) newDayAvailable = true;
				else location.reload();
			}
		}, 1000);
		return () => clearInterval(interval);
	});

	$effect(() =>
		setSEO({
			description: `Alkometriikka Daily on seitsemän kysymyksen tietovisa Alkon valikoimasta. Testaa Alko(holi) tuntemuksesi!`,
			keywords:
				'alkometriikka, alkometriikka daily, alkometriikka unlimited, tietovisa, alkometriikka kysymykset, alkometriikka kysymys, daily, game, peli',
			og: {
				description:
					'Alkometriikka Daily on seitsemän kysymyksen tietovisa Alkon valikoimasta. Testaa Alko(holi) tuntemuksesi!',
				title: 'Alkometriikka Daily',
				url: window.location.href,
				type: 'website'
			},
			twitter: {
				description:
					'Alkometriikka Daily on seitsemän kysymyksen tietovisa Alkon valikoimasta. Testaa Alko(holi) tuntemuksesi!',
				title: 'Alkometriikka Daily'
			}
		})
	);
</script>

<svelte:head>
	<title>{generateTitle('Daily')}</title>
</svelte:head>

<svelte:window onkeydown={handleKeydown} />

{#await data.alko then alko}
	<div class="mx-auto flex w-full max-w-4xl flex-col gap-6 p-4 md:p-8 lg:gap-8 lg:p-10">
		<header class="flex flex-col gap-2 border-b border-primary pb-5">
			<div class="flex items-center justify-between gap-4">
				<div>
					<p class="text-sm font-bold tracking-widest text-brand-2 uppercase">
						Alkometriikka {runMode === 'unlimited' ? 'Daily' : ''}
					</p>
					<div class="flex items-center gap-2">
						<h1 class="text-3xl font-bold md:text-4xl">
							{runMode === 'daily' ? 'Daily' : 'Unlimited'}
						</h1>
						<span
							class="rounded border border-brand-2 px-1.5 py-0.5 text-xs font-bold tracking-wide text-brand-2 uppercase"
							>Beta</span
						>
						{#if runMode === 'daily' && saved?.theme}
							<span class="rounded bg-brand-2 px-1.5 py-0.5 text-xs font-bold text-white"
								>{DAILY_THEME_LABELS[saved.theme]}</span
							>
						{/if}
					</div>
				</div>
				<div class="flex items-center gap-2">
					{#if runMode === 'daily'}
						<span class="rounded bg-brand-4 px-3 py-2 text-sm font-bold text-white"
							>{displayDate}{#if dayNumber}{` · #${dayNumber}`}{/if}</span
						>
					{/if}
					{#if runMode === 'unlimited'}
						<button class={twMerge(components.button(), 'px-3 py-2')} onclick={exitUnlimited}>
							<span class="flex items-center gap-2">
								<Icon name="exit" />Lopeta<kbd
									class="ms-2 hidden h-5 items-center justify-center rounded border border-current px-1 text-[11px] leading-none font-semibold opacity-60 lg:inline-flex"
									>L</kbd
								></span
							>
						</button>
					{/if}
					{#if dev}
						<button
							class={twMerge(components.button({ size: 'xs' }), 'border-red-300 px-2 py-1 text-xs')}
							onclick={resetGame}>Nollaa peli</button
						>
					{/if}
					<DailyFeedback {date} {runMode} {dayNumber} questionIndex={currentIndex} {game} />
				</div>
			</div>
			<p class="text-secondary">
				Seitsemän kysymystä Alkon valikoimasta. Testaa Alko(holi)tuntemuksesi!
			</p>
		</header>

		{#if newDayAvailable}
			<section
				class="flex flex-col items-center justify-between gap-3 rounded border border-brand-2 bg-secondary p-4 sm:flex-row"
			>
				<p class="font-bold">Uusi päivän peli on saatavilla.</p>
				<button
					class={twMerge(components.button({ type: 'negative', size: 'md' }), 'px-4 py-2')}
					onclick={() => location.reload()}>Siirry uuteen peliin</button
				>
			</section>
		{/if}

		{#if finished && saved}
			<section
				class="flex flex-col gap-5 rounded border border-primary bg-secondary p-5 text-center md:p-8 lg:p-10"
			>
				<p class="text-sm font-bold tracking-widest text-brand-2 uppercase">
					{runMode === 'daily' ? 'Alkometriikka Daily' : 'Alkometriikka Unlimited'}
				</p>
				<div>
					<p class="text-5xl font-bold">{saved.correct} / {DAILY_QUESTION_COUNT}</p>
					<p class="mt-2 text-2xl font-bold">{saved.score} pistettä</p>
				</div>
				{#if runMode === 'daily'}
					<p class="text-lg font-bold">🔥 {streak.current} päivän putki</p>
					<p class="text-secondary">Päivän peli on jo suoritettu. Tule takaisin huomenna.</p>
					{#if !newDayAvailable}
						<div>
							<p class="text-sm text-secondary">Seuraava peli aukeaa:</p>
							<p class="text-lg font-bold">{dailyCountdown}</p>
						</div>
					{/if}
					<p class="text-secondary">
						Voit myös harjoitella Unlimited-tilassa tai pelata aiempien päivien pelejä alta.
					</p>
				{:else}
					<p class="text-secondary">Rajattoman pelin tuloksia ei tallenneta.</p>
				{/if}
				<section class="border-t border-primary pt-5 text-left">
					<h2 class="text-lg font-bold">
						{runMode === 'daily' ? 'Tämän päivän tuotteet' : 'Tämän kierroksen tuotteet'}
					</h2>
					<div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
						{#each showcasedProducts as product (product[AllColumns.Number])}
							<a
								href={resolve(`/tuotteet/${product[AllColumns.Number]}/`)}
								class="flex min-w-0 items-center gap-2 rounded border border-primary bg-primary p-2 hover:border-brand-2"
							>
								<div class="h-20 w-14 shrink-0 rounded bg-white p-1">
									<ProductImage
										number={product[AllColumns.Number]}
										name={product[AllColumns.Name]}
										transform="small"
									/>
								</div>
								<span class="min-w-0 text-sm">{product[AllColumns.Name]}</span>
							</a>
						{/each}
					</div>
				</section>
				<div class="flex flex-col items-center gap-3">
					{#if runMode === 'daily'}
						<button
							class={twMerge(components.button({ type: 'positive', size: 'md' }), 'px-4 py-2')}
							onclick={shareResult}
						>
							<span class="flex items-center gap-2"> <Icon name="share" />Jaa tulos</span>
						</button>
					{/if}
					<div class="flex w-full max-w-md flex-col items-center gap-2">
						{#if unlimitedEnabled}
							<button
								class={twMerge(
									components.button({ type: 'negative', size: 'md' }),
									'w-full px-4 py-2'
								)}
								onclick={startUnlimited}
							>
								<span class="flex items-center gap-2">
									<Icon name="repeat_alt_2" />{runMode === 'daily'
										? 'Pelaa rajattomasti'
										: 'Uusi kierros'}<kbd
										class="ms-2 hidden h-5 items-center justify-center rounded border border-current px-1 text-[11px] leading-none font-semibold opacity-60 lg:inline-flex"
										>↵</kbd
									></span
								>
							</button>
						{/if}
						<div class="grid w-full grid-cols-2 gap-2">
							<a
								href={resolve('/daily/arkisto/')}
								class={twMerge(components.button({ size: 'md' }), 'w-full px-4 py-2')}
							>
								<span class="flex items-center gap-2">
									<Icon name="archive" />Arkisto<kbd
										class="ms-2 hidden h-5 items-center justify-center rounded border border-current px-1 text-[11px] leading-none font-semibold opacity-60 lg:inline-flex"
										>A</kbd
									></span
								>
							</a>
							<a
								href={resolve('/')}
								class={twMerge(components.button({ size: 'md' }), 'w-full px-4 py-2')}
								><span class="flex items-center gap-2"
									>Takaisin Alkometriikkaan<kbd
										class="ms-2 hidden h-5 items-center justify-center rounded border border-current px-1 text-[11px] leading-none font-semibold opacity-60 lg:inline-flex"
										>Esc</kbd
									></span
								></a
							>
						</div>
					</div>
				</div>
			</section>
		{:else if game && question}
			{#snippet answerMark(value: string | number)}
				{#if answered && isCorrect(value)}
					<span class="ms-2 inline-flex items-center"
						><Icon name="check_circle" /><span class="sr-only">(oikea vastaus)</span></span
					>
				{:else if answered && selectedAnswer === value}
					<span class="ms-2 inline-flex items-center"
						><Icon name="block" /><span class="sr-only">(valintasi, väärin)</span></span
					>
				{/if}
			{/snippet}
			<section class="flex flex-col gap-5">
				<div class="flex items-center justify-between text-sm font-bold">
					<span>Kysymys {currentIndex + 1} / {game.questions.length}</span>
					<span class="text-secondary">{totalScore} pistettä</span>
				</div>
				<div class="h-2 overflow-hidden rounded bg-secondary">
					<div
						class="h-full bg-brand-2 transition-all"
						style={`width: ${((currentIndex + 1) / game.questions.length) * 100}%`}
					></div>
				</div>

				<div class="rounded border border-primary bg-primary p-5 md:p-8 lg:p-10">
					{#if question.type === 'price'}
						<div class="flex items-center gap-4">
							<div class="h-40 w-28 shrink-0 rounded bg-white p-2">
								<ProductImage
									number={question.productId}
									name={currentProduct?.[AllColumns.Name] ?? 'Tuote'}
									transform="small"
								/>
							</div>
							<div class="min-w-0">
								<p class="text-lg font-bold">{currentProduct?.[AllColumns.Name]}</p>
								<h2 class="mt-2 text-2xl font-bold">Paljonko tämä tuote maksaa?</h2>
							</div>
						</div>
						<div class="mt-6 grid grid-cols-2 gap-3">
							{#each question.options as option, i (option)}
								<button
									class={twMerge(
										components.button(),
										'relative min-h-12 w-full text-lg',
										answered &&
											(isCorrect(option)
												? 'border-green-600 bg-green-100 text-green-900'
												: selectedAnswer === option
													? 'border-red-600 bg-red-100 text-red-900'
													: 'opacity-60')
									)}
									disabled={answered}
									onclick={() => answer(option)}
									><kbd
										class="pointer-events-none absolute top-1.5 right-1.5 hidden size-5 items-center justify-center rounded border border-current text-[11px] leading-none font-semibold opacity-40 lg:flex"
										>{i + 1}</kbd
									>{answerLabel(option)}{@render answerMark(option)}</button
								>
							{/each}
						</div>
					{:else if question.type === 'cheaper' || question.type === 'efficiency' || question.type === 'attribute'}
						<h2 class="text-2xl font-bold">
							{question.type === 'cheaper'
								? 'Kumpi tuote on halvempi?'
								: question.type === 'efficiency'
									? 'Kummasta saat enemmän puhdasta alkoholia eurolla?'
									: attributeTitle(question.metric)}
						</h2>
						<div class="mt-6 grid gap-3 sm:grid-cols-2">
							{#each question.productIds as id, i (id)}
								{@const comparedProduct = findProduct(id)}
								<button
									class={twMerge(
										components.button(),
										'relative min-h-40 w-full justify-start p-3 text-left',
										answered &&
											(isCorrect(id)
												? 'border-green-600 bg-green-100 text-green-900'
												: selectedAnswer === id
													? 'border-red-600 bg-red-100 text-red-900'
													: 'opacity-60')
									)}
									disabled={answered}
									onclick={() => answer(id)}
								>
									<div class="h-32 w-24 shrink-0 rounded bg-white p-1">
										<ProductImage number={id} name={productName(id)} transform="small" />
									</div>
									<span class="min-w-0"
										><kbd
											class="pointer-events-none absolute top-1.5 right-1.5 hidden size-5 items-center justify-center rounded border border-current text-[11px] leading-none font-semibold opacity-40 lg:flex"
											>{i + 1}</kbd
										>{comparedProduct?.[AllColumns.Name] ?? productName(id)}</span
									>
									{#if answered && question.type === 'efficiency'}<span class="ms-auto text-sm"
											>{efficiency(question.efficiency[id])}</span
										>{/if}
									{#if answered && question.type === 'attribute'}<span class="ms-auto text-sm"
											>{attributeValueLabel(question.metric, question.values[id])}</span
										>{/if}
									{@render answerMark(id)}
								</button>
							{/each}
						</div>
					{:else if question.type === 'choice'}
						{@const titleParts =
							question.field === 'manufacturer' ? manufacturerParts(currentProduct) : null}
						<div class="flex items-center gap-4">
							<div class="h-40 w-28 shrink-0 rounded bg-white p-2">
								<ProductImage
									number={question.productId}
									name={currentProduct?.[AllColumns.Name] ?? 'Tuote'}
									transform="small"
								/>
							</div>
							<div class="min-w-0">
								<p class="text-lg font-bold">
									{#if titleParts}{titleParts.before}<span class="blur-sm select-none">██████</span
										>{titleParts.after}{:else}{currentProduct?.[AllColumns.Name]}{/if}
								</p>
								<h2 class="mt-2 text-2xl font-bold">{choiceTitle(question.field)}</h2>
							</div>
						</div>
						<div class="mt-6 grid grid-cols-2 gap-3">
							{#each question.options as option, i (option)}
								<button
									class={twMerge(
										components.button(),
										'relative min-h-12 w-full text-left',
										answered &&
											(isCorrect(option)
												? 'border-green-600 bg-green-100 text-green-900'
												: selectedAnswer === option
													? 'border-red-600 bg-red-100 text-red-900'
													: 'opacity-60')
									)}
									disabled={answered}
									onclick={() => answer(option)}
									><kbd
										class="pointer-events-none absolute top-1.5 right-1.5 hidden size-5 items-center justify-center rounded border border-current text-[11px] leading-none font-semibold opacity-40 lg:flex"
										>{i + 1}</kbd
									>{option}{@render answerMark(option)}</button
								>
							{/each}
						</div>
					{:else if question.type === 'estimate'}
						<div class="flex gap-4">
							<div class="h-40 w-28 shrink-0 rounded bg-white p-2">
								<ProductImage
									number={question.productId}
									name={currentProduct?.[AllColumns.Name] ?? 'Tuote'}
									transform="small"
								/>
							</div>
							<div class="min-w-0">
								<p class="text-lg font-bold">{currentProduct?.[AllColumns.Name]}</p>
								{#if estimateDetails(currentProduct)}<p class="mt-1 text-sm text-secondary">
										{estimateDetails(currentProduct)}
									</p>{/if}
								<p class="mt-2 text-secondary">
									{formatValue(question.alcoholPercentage, AllColumns.AlcoholPercentage)} · {formatValue(
										question.volume,
										AllColumns.BottleSize
									)}
								</p>
							</div>
						</div>
						<h2 class="mt-5 text-2xl font-bold">Arvaa tuotteen hinta</h2>
						<form class="mt-6 flex flex-col gap-3 sm:flex-row" onsubmit={submitEstimate}>
							<label
								class="flex flex-1 items-center gap-2 rounded border border-primary px-3 py-2 focus-within:outline-1 focus-within:outline-offset-2 focus-within:outline-brand-1"
								><span>€</span><input
									name="estimate"
									class="w-full border-0 bg-transparent text-lg focus:ring-0 focus-visible:outline-none"
									type="number"
									min="0"
									step="0.01"
									required
									disabled={answered}
									aria-label="Arvioitu hinta"
								/></label
							>
							<button
								class={twMerge(
									components.button({ type: 'negative', size: 'md' }),
									'justify-center px-5 py-2'
								)}
								disabled={answered}>Vastaa</button
							>
						</form>
					{/if}

					{#if answered}
						<div class="mt-6 border-t border-primary pt-5" aria-live="polite">
							<p class="text-lg font-bold">
								{question.type === 'estimate'
									? estimateWasExact()
										? 'Oikein!'
										: answerPoints > 0
											? 'Hyvä arvio!'
											: 'Ei aivan.'
									: answerPoints > 0
										? 'Oikein!'
										: 'Ei aivan.'} <span class="text-secondary">+{answerPoints} pistettä</span>
							</p>
							<p class="mt-2 text-secondary">Oikea vastaus: {correctAnswerText(question)}</p>
							{#if question.type === 'efficiency'}<p class="mt-1 text-sm text-secondary">
									Lasku: tilavuus × alkoholiprosentti × 10 / hinta.
								</p>{/if}
							<button
								class={twMerge(
									components.button({ type: 'negative', size: 'md' }),
									'mt-4 px-4 py-2'
								)}
								id="daily-continue"
								onclick={continueGame}
								>{currentIndex === game.questions.length - 1 ? 'Näytä tulos' : 'Jatka'}<kbd
									class="ms-2 hidden h-5 items-center justify-center rounded border border-current px-1 text-[11px] leading-none font-semibold opacity-60 lg:inline-flex"
									>↵</kbd
								></button
							>
						</div>
					{/if}
				</div>
			</section>
		{:else if dailyError}
			<section
				class="flex flex-col items-center gap-4 rounded border border-primary bg-secondary p-8 text-center"
			>
				<p class="text-lg font-bold">{dailyError}</p>
				<p class="text-secondary">Tarkista verkkoyhteys ja yritä hetken päästä uudelleen.</p>
				<button
					class={twMerge(components.button({ type: 'negative', size: 'md' }), 'px-4 py-2')}
					onclick={() => startDaily(products)}>Yritä uudelleen</button
				>
			</section>
		{/if}
	</div>
{:catch error}
	<p class="m-auto p-8">Päiväpeliä ei voitu ladata: {error.message}</p>
{/await}
