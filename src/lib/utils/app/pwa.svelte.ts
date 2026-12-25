import type { BeforeNavigate } from '@sveltejs/kit';
import { updated } from '$app/state';
import { sendAnalyticsEvent } from '$lib/utils/app/analytics';
import { LocalStorageKeys } from '$lib/utils/constants/app';
import { LocalStorageManager } from '$lib/utils/app/storage';
import { AWAIT_NETWORK_HEADER, isCachedResponse, isNewerFile } from '$lib/utils/app/offline';

/** Chrome's install prompt event, which TypeScript's DOM types don't include */
interface BeforeInstallPromptEvent extends Event {
	prompt(): Promise<void>;
	userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/** iPadOS reports itself as a Mac, told apart by touch */
const isIOS =
	/iP(hone|ad|od)/.test(navigator.platform) ||
	(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/**
 * Browsers built into other apps (Instagram, Facebook, TikTok…) have no Add to Home Screen, so
 * iOS steps would lead nowhere there. They name themselves in the user agent
 */
const inAppBrowser =
	/FBAN|FBAV|FB_IAB|Instagram|LinkedInApp|TikTok|musical_ly|BytedanceWebview|Snapchat|Pinterest|Line\/|GSA\//i.test(
		navigator.userAgent
	);

/** Caught by app.html until this module loads, then here */
let installPrompt = $state<BeforeInstallPromptEvent | null>(
	(window as Window & { installPrompt?: BeforeInstallPromptEvent }).installPrompt ?? null
);
let installed = $state(
	matchMedia('(display-mode: standalone)').matches ||
		(navigator as Navigator & { standalone?: boolean }).standalone === true
);

// Not preventDefault()ed, so Chrome still shows its own install banner as well
addEventListener('beforeinstallprompt', (event) => {
	installPrompt = event as BeforeInstallPromptEvent;
});

addEventListener('appinstalled', () => {
	installed = true;
	installPrompt = null;
	sendAnalyticsEvent('app_installed');
});

const LAUNCH_SENT_KEY = 'pwa_launch_sent';

// iOS never tells the page about installs, so count use of the installed app instead, once per
// launch. After `load`, since the analytics scripts load async and aren't there before it
if (installed) {
	const sendLaunch = () => {
		try {
			if (sessionStorage.getItem(LAUNCH_SENT_KEY)) return;
			sessionStorage.setItem(LAUNCH_SENT_KEY, '1');
		} catch {
			// Storage blocked; count every page load rather than none
		}
		sendAnalyticsEvent('pwa_launch');
	};
	if (document.readyState === 'complete') sendLaunch();
	else addEventListener('load', sendLaunch, { once: true });
}

/** Days the site has to be used on before the banner suggests installing */
const BANNER_AFTER_DAYS = 2;

// Counts days rather than visits, so it waits until someone comes back on another day
const usage = LocalStorageManager.getItem(LocalStorageKeys.InstallBanner) ?? { days: [] };
const today = new Date().toLocaleDateString('sv-SE');
if (!usage.days.includes(today)) {
	usage.days = [...usage.days, today].slice(-BANNER_AFTER_DAYS);
	LocalStorageManager.setItem(LocalStorageKeys.InstallBanner, usage);
}
let bannerDismissed = $state(usage.dismissed === true);

export const install = {
	/** The browser offers its own install prompt (Chrome and Edge on Android and desktop) */
	get canPrompt() {
		return !installed && installPrompt !== null;
	},
	/** iOS has no prompt, so visitors add the app from the share menu themselves */
	get needsManualSteps() {
		return !installed && isIOS && !inAppBrowser;
	},
	/** Suggest installing to visitors who keep coming back, until they close the banner */
	get showBanner() {
		return (
			!bannerDismissed &&
			usage.days.length >= BANNER_AFTER_DAYS &&
			(this.canPrompt || this.needsManualSteps)
		);
	},
	dismissBanner() {
		bannerDismissed = true;
		LocalStorageManager.setItem(LocalStorageKeys.InstallBanner, { ...usage, dismissed: true });
	},
	async prompt(source: 'settings' | 'banner') {
		const event = installPrompt;
		if (!event) return;
		// Each prompt event can be shown only once
		installPrompt = null;
		await event.prompt();
		const { outcome } = await event.userChoice;
		sendAnalyticsEvent('install_app', { outcome, source });
		// Turning down the browser's own dialog counts as a no to the banner too
		if (outcome === 'dismissed') this.dismissBanner();
	}
};

/** How often returning to the app may check for a new deploy */
const UPDATE_CHECK_INTERVAL_MS = 10 * 60 * 1000;

let lastUpdateCheck = Date.now();
let controlled = !!navigator.serviceWorker?.controller;
/** This page is older than a new deploy whose service worker took over, or than the stored price list */
let updateReady = false;

// An installed app can stay open in the background for days, and the browser only checks for a
// new service worker when a page loads, so check again whenever the app comes back into view
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState !== 'visible') return;
	if (Date.now() - lastUpdateCheck < UPDATE_CHECK_INTERVAL_MS) return;
	lastUpdateCheck = Date.now();
	navigator.serviceWorker
		?.getRegistration()
		.then((registration) => registration?.update())
		.catch(() => {});
});

// The first worker taking over an uncontrolled page is just the first install, not an update
navigator.serviceWorker?.addEventListener('controllerchange', () => {
	// The page itself may already be from the new deploy (a new worker often takes over right
	// after loading it), and then a full reload would be wasted, so compare versions first
	if (controlled)
		updated.check().then(
			(outdated) => (updateReady ||= outdated),
			() => {}
		);
	controlled = true;
});

/** How long the app has to be out of view before coming back checks for newer data */
const DATA_CHECK_AFTER_HIDDEN_MS = 30 * 60 * 1000;

/** Waits before trying again to reach the server; the connection is often not up yet right after waking a phone */
const DATA_RETRY_DELAYS_MS = [2000, 8000];

/** How long the stored copy may be shown without a notice while newer data is still downloading */
const DATA_NOTICE_AFTER_MS = 30 * 1000;

const DATA_RELOAD_KEY = 'data_reloaded_for';

/**
 * How the price list on the page compares to the server's:
 * - `current`: the newest there was when last checked
 * - `checking`: may be old, and newer data is being looked for
 * - `outdated`: newer data has been downloaded, and shows on the next page load
 * - `unreachable`: a stored copy, and newer data couldn't be loaded
 */
export type DataStatus = 'current' | 'checking' | 'outdated' | 'unreachable';

let dataStatus = $state<DataStatus>('current');

export const priceListData = {
	get status() {
		return dataStatus;
	}
};

/** The price list this page loaded, its `Last-Modified` then, and whether it was the stored copy */
let loadedData: { url: string; lastModified: string | null; cached: boolean } | undefined;
let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : undefined;
let checkingData = false;

/** The visitor has done something since opening or returning to the app, so a reload would interrupt */
let interacted = false;
for (const type of ['pointerdown', 'keydown', 'wheel'])
	addEventListener(type, () => (interacted = true), { capture: true, passive: true });

/** The server's `Last-Modified` for the price list. Throws when the server can't be reached */
async function fetchLastModified(url: string, init: RequestInit) {
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await fetch(url, { ...init, cache: 'no-cache' });
			if (!response.ok || isCachedResponse(response)) throw new Error(`${response.status}`);
			return response.headers.get('last-modified');
		} catch (error) {
			if (attempt >= DATA_RETRY_DELAYS_MS.length) throw error;
			await new Promise((resolve) => setTimeout(resolve, DATA_RETRY_DELAYS_MS[attempt]));
		}
	}
}

/**
 * True the first time it's asked about a version of the price list, so one that can't be stored
 * (a full disk) doesn't reload the page over and over
 */
function firstReloadFor(lastModified: string) {
	try {
		if (sessionStorage.getItem(DATA_RELOAD_KEY) === lastModified) return false;
		sessionStorage.setItem(DATA_RELOAD_KEY, lastModified);
		return true;
	} catch {
		return false;
	}
}

/**
 * Looks for newer data than the page loaded, and reloads to show it unless the visitor is already
 * using the page; then it shows on the next in-app navigation.
 */
async function checkForNewData() {
	const data = loadedData;
	if (!data || checkingData) return;
	checkingData = true;
	dataStatus = 'checking';
	const noticeTimer = setTimeout(() => {
		dataStatus = data.cached ? 'unreachable' : 'current';
	}, DATA_NOTICE_AFTER_MS);
	try {
		// A stored copy is shown because the download was slow, so this waits for that download to
		// finish. Otherwise a HEAD request tells whether the file changed, without downloading it
		const latest = await fetchLastModified(
			data.url,
			data.cached ? { headers: { [AWAIT_NETWORK_HEADER]: 'true' } } : { method: 'HEAD' }
		);
		if (!isNewerFile(data.lastModified, latest)) {
			data.cached = false;
			dataStatus = 'current';
		} else if (!interacted && (!data.cached || firstReloadFor(latest!))) {
			location.reload();
		} else {
			updateReady = true;
			dataStatus = 'outdated';
		}
	} catch {
		dataStatus = data.cached ? 'unreachable' : 'current';
	} finally {
		clearTimeout(noticeTimer);
		checkingData = false;
	}
}

// The price list loads once per page load, and a data sync doesn't change the app's version, so
// an app left open in the background keeps the data it opened with until the stale-data warning
// shows, though newer data is out. Coming back after a while checks for it
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'hidden') {
		hiddenAt = Date.now();
		return;
	}
	const away = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
	hiddenAt = undefined;
	if (away >= DATA_CHECK_AFTER_HIDDEN_MS) {
		interacted = false;
		checkForNewData();
	} else if (dataStatus === 'unreachable') checkForNewData();
});

addEventListener('online', () => {
	if (dataStatus === 'unreachable') checkForNewData();
});

/** Records the price list the page loaded, and looks for newer data if it was the stored copy */
export function watchLoadedData(url: string, response: Response) {
	loadedData = {
		url,
		lastModified: response.headers.get('last-modified'),
		cached: isCachedResponse(response)
	};
	if (loadedData.cached) checkForNewData();
}

/**
 * Turns the next in-app navigation into a full page load once a new deploy has taken over, so the
 * page runs the new code instead of asking for old code files the deploy removed, or once newer
 * data has been downloaded. Back/forward is
 * left alone, since cancelling it would rewrite history.
 */
export function loadUpdateOnNavigate({ to, type, willUnload, cancel }: BeforeNavigate) {
	if (!updateReady || !to || willUnload || type === 'popstate') return;
	if (to.url.origin !== location.origin) return;
	cancel();
	location.href = to.url.href;
}
