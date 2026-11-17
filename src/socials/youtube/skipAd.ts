// YouTube rejects untrusted Skip clicks. Use its native skip command only when
// a real Skip button is available. This small, undocumented adapter must fail
// closed if YouTube changes it; never fall back to seeking or synthetic events.
// Verified behavior and Safari/AppleScript workflow: docs/youtube-ad-skipping.md.
const SKIP_BUTTONS =
	"button.ytp-skip-ad-button, button.ytp-ad-skip-button, button.ytp-ad-skip-button-modern";

type Player = HTMLElement & {
	onAdUxClicked?: (component: string, layoutId: string) => void;
	getPlayerResponse?: () => { adSlots?: unknown } | undefined;
};
type SkipButton = HTMLButtonElement & {
	visualElement?: { getAsJson?: () => unknown };
};

function record(value: unknown): Record<string, unknown> | undefined {
	if (value !== null && typeof value === "object")
		return value as Record<string, unknown>;
}

// Match the button's own tracking identity, not its label, DOM ID suffix, or
// the first ad in a pod. Those can select the wrong layout in consecutive ads.
export function findSkipLayout(adSlots: unknown, tracking: string): string | null {
	if (!tracking) return null;
	const pending = [{ value: adSlots, layout: null as string | null, depth: 0 }];
	const matches = new Set<string>();
	let budget = 20000;
	while (pending.length) {
		if (--budget <= 0) return null;
		const { value, layout, depth } = pending.pop()!;
		const node = record(value);
		if (!node) continue;
		if (depth > 40) return null; // Also bounds malformed/cyclic responses.
		const ownLayout = record(node.adLayoutMetadata)?.layoutId;
		const currentLayout =
			typeof ownLayout === "string" && ownLayout ? ownLayout : layout;
		for (const [key, child] of Object.entries(node)) {
			if (key === "skipAdButtonViewModel" || key === "skipButtonRenderer") {
				const renderer = record(child);
				const logging = record(renderer?.loggingDirectives) ??
					record(record(renderer?.rendererContext)?.loggingDirectives);
				if (currentLayout && (logging?.trackingParams ?? renderer?.trackingParams) === tracking)
					matches.add(currentLayout);
			}
			if (child !== null && typeof child === "object")
				pending.push({ value: child, layout: currentLayout, depth: depth + 1 });
		}
	}
	return matches.size === 1 ? [...matches][0] : null;
}

function available(button: SkipButton, player: Player): boolean {
	if (!button.isConnected || button.disabled || !player.contains(button)) return false;
	const rect = button.getBoundingClientRect();
	if (!rect.width || !rect.height) return false;
	const view = button.ownerDocument.defaultView!;
	const buttonStyle = view.getComputedStyle(button);
	// These inherited properties can be overridden by a clickable descendant.
	if (buttonStyle.visibility !== "visible" || buttonStyle.pointerEvents === "none") return false;
	for (let node: HTMLElement | null = button; node; node = node.parentElement) {
		if (node.hidden || node.hasAttribute("inert") ||
			node.getAttribute("aria-hidden") === "true" ||
			node.getAttribute("aria-disabled") === "true") return false;
		const style = view.getComputedStyle(node);
		if (style.display === "none" || style.opacity === "0") return false;
	}
	return true;
}

function layoutFor(player: Player, button: SkipButton, layouts: Map<string, string>) {
	// Live updates cover mid-roll layouts absent from the initial player response.
	for (let node: HTMLElement | null = button; node && node !== player; node = node.parentElement) {
		const layout = layouts.get(node.id);
		if (layout) return layout;
	}
	// Late installation can miss the update. Recover only an exact, unique match.
	const tracking = record(button.visualElement?.getAsJson?.())?.trackingParams;
	if (typeof tracking !== "string") return null;
	return findSkipLayout(player.getPlayerResponse?.()?.adSlots, tracking);
}

export function startAdSkipper(doc: Document = document): () => void {
	const view = doc.defaultView!;
	let stopped = false;
	let suspended = false;
	let navigating = false;
	let timer: number | undefined;
	let timerDue = Infinity;
	let lastCheck = -Infinity;
	let player: Player | null = null;
	let subscribedCommand: Player["onAdUxClicked"];
	const layouts = new Map<string, string>();
	let attempts = new WeakMap<SkipButton, {
		layout: string; source: string; count: number; at: number;
	}>();

	function schedule(delay = 0) {
		if (stopped || suspended) return;
		const now = view.performance.now();
		const due = Math.max(now + delay, lastCheck + 250);
		// Coalesce progress-bar/animation mutations without postponing an already
		// scheduled check. A trailing debounce would starve during playback.
		if (timer !== undefined && timerDue <= due) return;
		if (timer !== undefined) view.clearTimeout(timer);
		timerDue = due;
		timer = view.setTimeout(tick, due - now);
	}
	const observer = new view.MutationObserver(() => schedule());

	function onAdUpdate(data: unknown) {
		if (!Array.isArray(data)) return;
		for (const item of data) {
			const update = record(item);
			const content = record(update?.content);
			if (typeof update?.id !== "string") continue;
			if (update.actionType === 3) layouts.delete(update.id);
			else if ((update.actionType === 1 || update.actionType === 2) &&
				typeof content?.layoutId === "string" && content.layoutId)
				layouts.set(update.id, content.layoutId);
		}
		schedule();
	}

	function unbind() {
		observer.disconnect();
		if (subscribedCommand) {
			try { player?.removeEventListener("onAdUxUpdate", onAdUpdate); }
			catch { /* The old player may already have been destroyed. */ }
		}
		player = null;
		subscribedCommand = undefined;
		layouts.clear();
		attempts = new WeakMap();
	}

	function bind(next: Player | null) {
		if (next !== player) {
			unbind();
			player = next;
			if (player) observer.observe(player, {
				childList: true, subtree: true, attributes: true,
				attributeFilter: ["class", "style", "hidden", "inert", "disabled", "aria-hidden", "aria-disabled"],
			});
		}
		// The element can exist before YouTube installs its player API.
		if (player && typeof player.onAdUxClicked === "function" &&
			player.onAdUxClicked !== subscribedCommand) {
			if (subscribedCommand) player.removeEventListener("onAdUxUpdate", onAdUpdate);
			layouts.clear();
			player.addEventListener("onAdUxUpdate", onAdUpdate);
			subscribedCommand = player.onAdUxClicked;
		}
	}

	function trySkip(current: Player) {
		if (typeof current.onAdUxClicked !== "function") return;
		const buttons = [...current.querySelectorAll<SkipButton>(SKIP_BUTTONS)]
			.filter(button => available(button, current));
		if (buttons.length !== 1) return;
		const button = buttons[0];
		const layout = layoutFor(current, button, layouts);
		if (!layout) return;
		const source = [...current.querySelectorAll("video")].map(v => v.currentSrc).join("\n");
		let attempt = attempts.get(button);
		if (!attempt || attempt.layout !== layout || attempt.source !== source) {
			attempt = { layout, source, count: 0, at: -Infinity };
			attempts.set(button, attempt);
		}
		const now = view.performance.now();
		if (attempt.count >= 2 || now - attempt.at < 1000) return;
		// Recheck immediately before the command; never act on a detached/old ad.
		if (!current.isConnected || !current.classList.contains("ad-showing") ||
			!available(button, current)) return;
		attempt.count++;
		attempt.at = now;
		try {
			current.onAdUxClicked("skip-button", layout);
		} catch (error) {
			attempt.count = 2;
			console.warn("YouTube ad skip command failed; leaving native Skip available.", error);
		}
	}

	function tick() {
		timer = undefined;
		timerDue = Infinity;
		if (stopped || suspended) return;
		lastCheck = view.performance.now();
		try {
			bind(!navigating && view.location.pathname === "/watch"
				? doc.querySelector<Player>("#movie_player") : null);
			if (player?.classList.contains("ad-showing")) trySkip(player);
			else attempts = new WeakMap();
		} catch {
			// Undocumented metadata may disappear during a transition. Do nothing.
		} finally {
			// One cancellable timer also discovers late/replaced players, missing
			// containers and stylesheet-only visibility changes. No leaked pollers.
			if (timer === undefined) schedule(player?.classList.contains("ad-showing") ? 250 : 1000);
		}
	}

	function onNavigateStart() { navigating = true; unbind(); schedule(); }
	function onNavigateFinish() { navigating = false; schedule(); }
	function onMedia(event: Event) {
		if (event.target instanceof view.HTMLVideoElement && player?.contains(event.target)) schedule();
	}
	function onHide() {
		suspended = true;
		if (timer !== undefined) view.clearTimeout(timer);
		timer = undefined;
		timerDue = Infinity;
		unbind();
	}
	function onShow() { suspended = false; navigating = false; schedule(); }
	const mediaEvents = ["loadstart", "emptied", "loadedmetadata"];
	doc.addEventListener("yt-navigate-start", onNavigateStart);
	doc.addEventListener("yt-navigate-finish", onNavigateFinish);
	for (const type of mediaEvents) doc.addEventListener(type, onMedia, true);
	view.addEventListener("pagehide", onHide);
	view.addEventListener("pageshow", onShow);
	schedule();

	return () => {
		stopped = true;
		onHide();
		doc.removeEventListener("yt-navigate-start", onNavigateStart);
		doc.removeEventListener("yt-navigate-finish", onNavigateFinish);
		for (const type of mediaEvents) doc.removeEventListener(type, onMedia, true);
		view.removeEventListener("pagehide", onHide);
		view.removeEventListener("pageshow", onShow);
	};
}

let stopAdSkipper: (() => void) | undefined;
export function createAdObserver() {
	stopAdSkipper?.();
	stopAdSkipper = startAdSkipper();
	return stopAdSkipper;
}
