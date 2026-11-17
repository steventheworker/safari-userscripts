import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
	entryPoints: ["src/socials/youtube/skipAd.ts"],
	bundle: true, format: "esm", platform: "node", write: false,
});
const { findSkipLayout, startAdSkipper, createAdObserver } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const layout = (id, tracking, legacy = false) => ({
	adLayoutMetadata: { layoutId: id },
	renderingContent: legacy
		? { skipButtonRenderer: { trackingParams: tracking } }
		: { skipAdButtonViewModel: { loggingDirectives: { trackingParams: tracking } } },
});

// Deterministic DOM/timer doubles. Real Safari ad results are documented separately;
// these tests verify our guards/lifecycle, not YouTube's implementation of the API.
class Events {
	listeners = new Map();
	addEventListener(type, fn) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type).add(fn);
	}
	removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
	emit(type, event = {}) {
		for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
	}
}
function fixture(pathname = "/watch") {
	let now = 0, serial = 0;
	const timers = new Map(), observers = [], calls = [];
	const doc = new Events(), view = new Events();
	let root;
	class Element extends Events {
		constructor(tag = "DIV") {
			super();
			this.tagName = tag;
			this.children = [];
			this.ownerDocument = doc;
			this.parentElement = null;
			this.id = "";
			this.disabled = false;
			this.hidden = false;
			this.attrs = new Map();
			this.classes = new Set();
			this.classList = { contains: key => this.classes.has(key) };
			this.style = { display: "block", visibility: "visible", opacity: "1", pointerEvents: "auto" };
		}
		get isConnected() { return this.parentElement === root || !!this.parentElement?.isConnected; }
		append(child) { child.parentElement = this; this.children.push(child); return child; }
		remove() {
			if (this.parentElement?.children) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
			this.parentElement = null;
		}
		contains(child) { return child === this || this.children.some(c => c.contains(child)); }
		hasAttribute(key) { return this.attrs.has(key); }
		getAttribute(key) { return this.attrs.get(key) ?? null; }
		getBoundingClientRect() {
			for (let node = this; node && node !== root; node = node.parentElement)
				if (node.hidden || node.style.display === "none") return { width: 0, height: 0 };
			return { width: 80, height: 36 };
		}
		querySelectorAll(selector) {
			const all = this.children.flatMap(c => [c, ...c.querySelectorAll("*")]);
			if (selector === "*") return all;
			return all.filter(c => selector === "video" ? c.tagName === "VIDEO" : c.tagName === "BUTTON");
		}
		click() { assert.fail("Must not synthesize clicks"); }
		dispatchEvent() { assert.fail("Must not dispatch synthetic media/input events"); }
	}
	root = new Element("HTML");
	class Video extends Element {
		constructor() { super("VIDEO"); this.currentSrc = "ad-1"; }
		get currentTime() { return 7; }
		set currentTime(_) { assert.fail("Must not seek"); }
		set playbackRate(_) { assert.fail("Must not change speed"); }
		set muted(_) { assert.fail("Must not change mute"); }
	}
	class Observer {
		constructor(fn) { this.fn = fn; observers.push(this); }
		observe(target) { this.target = target; }
		disconnect() { this.target = null; }
	}
	Object.assign(view, {
		location: { pathname }, performance: { now: () => now },
		MutationObserver: Observer, HTMLVideoElement: Video,
		getComputedStyle: el => el.style,
		setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, at: now + delay }); return id; },
		clearTimeout(id) { timers.delete(id); },
	});
	doc.defaultView = view;
	doc.querySelector = () => env.player?.isConnected ? env.player : null;
	function makePlayer() {
		const player = new Element();
		player.id = "movie_player";
		player.parentElement = root;
		player.classes.add("ad-showing");
		const video = player.append(new Video());
		const container = player.append(new Element());
		container.id = "player-overlay-layout:0";
		const button = container.append(new Element("BUTTON"));
		button.id = "skip-button:2"; // Deliberately unrelated to the layout ID.
		button.tracking = "tracking-1";
		button.visualElement = { getAsJson: () => ({ trackingParams: button.tracking }) };
		player.response = { adSlots: [layout("layout-1", button.tracking)] };
		player.getPlayerResponse = () => player.response;
		player.onAdUxClicked = (...args) => calls.push({ player, args, at: now });
		return { player, video, container, button };
	}
	const env = {
		doc, view, timers, observers, calls, makePlayer,
		notify() { for (const observer of observers) if (observer.target) observer.fn([]); },
		advance(ms = 0) {
			const end = now + ms;
			let budget = 10000;
			while (true) {
				const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!next) break;
				assert.ok(--budget > 0, "timer loop");
				timers.delete(next[0]); now = next[1].at; next[1].fn();
			}
			now = end;
		},
		start() { env.stop = startAdSkipper(doc); env.advance(); },
	};
	Object.assign(env, makePlayer());
	return env;
}

// Metadata adapter.
test("matches the correct ad in a pod, including legacy renderers", () => {
	const slots = [layout("one", "a"), layout("two", "b"), layout("old", "c", true)];
	assert.equal(findSkipLayout(slots, "b"), "two");
	assert.equal(findSkipLayout(slots, "c"), "old");
});
test("refuses absent, ambiguous and unrelated tracking identities", () => {
	assert.equal(findSkipLayout([layout("one", "a"), layout("two", "a")], "a"), null);
	assert.equal(findSkipLayout([layout("one", "a")], "missing"), null);
	assert.equal(findSkipLayout({ adLayoutMetadata: { layoutId: "one" }, buttonRenderer: { trackingParams: "a" } }, "a"), null);
	assert.equal(findSkipLayout(null, ""), null);
});
test("uses the nearest layout and bounds malformed/cyclic responses", () => {
	const inner = layout("inner", "a");
	assert.equal(findSkipLayout({ ...layout("outer", "b"), child: inner }, "a"), "inner");
	inner.cycle = inner;
	assert.equal(findSkipLayout(inner, "a"), null);
});

// Lifecycle and safety.
test("handles installation during an ad and caps ineffective retries", () => {
	const e = fixture(); e.start();
	assert.deepEqual(e.calls[0].args, ["skip-button", "layout-1"]);
	for (let i = 0; i < 30; i++) e.notify();
	assert.equal(e.timers.size, 1);
	e.advance(999); assert.equal(e.calls.length, 1);
	e.advance(1); assert.equal(e.calls.length, 2);
	e.advance(10000); assert.equal(e.calls.length, 2);
	e.stop(); assert.equal(e.timers.size, 0);
});
test("does not touch content with stale Skip markup", () => {
	const e = fixture(); e.player.classes.clear(); e.start(); e.advance(5000);
	assert.equal(e.calls.length, 0); e.stop();
});
test("discovers a missing/late player and a late API", () => {
	const e = fixture(); const p = e.player; e.player = null; e.start();
	e.player = p; const command = p.onAdUxClicked; delete p.onAdUxClicked;
	e.advance(1000); assert.equal(e.calls.length, 0);
	p.onAdUxClicked = command; e.advance(250);
	assert.equal(e.calls.length, 1); e.stop();
});
test("waits for delayed Skip visibility, including stylesheet-only changes", () => {
	const e = fixture(); e.button.style.display = "none"; e.start(); e.advance(1500);
	assert.equal(e.calls.length, 0);
	e.button.style.display = "flex"; e.advance(250);
	assert.equal(e.calls.length, 1); e.stop();
});
for (const guard of ["disabled", "hidden", "ancestor-opacity", "aria-hidden", "inert", "pointer-events", "visibility"]) {
	test(`rejects unavailable Skip: ${guard}`, () => {
		const e = fixture();
		if (guard === "disabled") e.button.disabled = true;
		if (guard === "hidden") e.container.hidden = true;
		if (guard === "ancestor-opacity") e.container.style.opacity = "0";
		if (guard === "aria-hidden") e.container.attrs.set("aria-hidden", "true");
		if (guard === "inert") e.container.attrs.set("inert", "");
		if (guard === "pointer-events") e.button.style.pointerEvents = "none";
		if (guard === "visibility") e.button.style.visibility = "hidden";
		e.start(); e.advance(2000); assert.equal(e.calls.length, 0); e.stop();
	});
}
test("allows a button that overrides an ancestor's pointer-events/visibility", () => {
	const e = fixture();
	e.container.style.pointerEvents = "none"; e.container.style.visibility = "hidden";
	// Its own computed style remains pointer-events:auto; visibility:visible.
	e.start(); assert.equal(e.calls.length, 1); e.stop();
});
test("animation mutations neither starve checks nor create a busy loop", () => {
	const e = fixture(); e.button.hidden = true; e.start();
	e.button.hidden = false;
	let queries = 0;
	e.player.getPlayerResponse = () => { queries++; return e.player.response; };
	for (let i = 0; i < 100; i++) { e.notify(); e.advance(10); }
	assert.equal(e.calls[0].at, 250); assert.ok(queries <= 4);
	assert.equal(e.timers.size, 1); e.stop();
});
test("fails closed for missing API, unmatched metadata and ambiguous buttons", () => {
	for (const change of [e => delete e.player.onAdUxClicked, e => delete e.button.visualElement,
		e => e.player.response = {}, e => e.container.append(e.makePlayer().button)]) {
		const e = fixture(); change(e); e.start(); e.advance(2000);
		assert.equal(e.calls.length, 0); e.stop();
	}
});
test("handles consecutive ads reusing the same video/button without clearing ad-showing", () => {
	const e = fixture(); e.start();
	e.video.currentSrc = "ad-2"; e.button.tracking = "tracking-2";
	e.player.response = { adSlots: [layout("layout-2", "tracking-2")] };
	e.notify(); e.advance(250);
	assert.deepEqual(e.calls.map(c => c.args[1]), ["layout-1", "layout-2"]); e.stop();
});
test("handles replacement of the video and entire ad container", () => {
	const e = fixture(); e.start();
	e.container.remove(); e.video.remove();
	const next = e.makePlayer();
	e.player.append(next.container); e.player.append(next.video);
	e.notify(); e.advance(250); assert.equal(e.calls.length, 2); e.stop();
});
test("rebinds a replaced player and discards old listeners/references", () => {
	const e = fixture(); e.start(); const old = e.player; old.remove();
	Object.assign(e, e.makePlayer()); e.advance(250);
	assert.equal(e.calls.length, 2); assert.equal(e.calls[1].player, e.player);
	assert.equal(old.listeners.get("onAdUxUpdate").size, 0);
	assert.equal(e.observers.filter(o => o.target).length, 1); e.stop();
});
test("cancels pending actions when the ad disappears", () => {
	const e = fixture(); e.button.hidden = true; e.start();
	e.button.hidden = false; e.notify(); e.player.classes.clear(); e.advance();
	assert.equal(e.calls.length, 0); e.stop();
});
test("starts on SPA entry from home and suspends stale ads during navigation", () => {
	const e = fixture("/"); e.start(); assert.equal(e.calls.length, 0);
	e.doc.emit("yt-navigate-start"); e.view.location.pathname = "/watch";
	e.advance(2000); assert.equal(e.calls.length, 0);
	e.doc.emit("yt-navigate-finish"); e.advance(); assert.equal(e.calls.length, 1);
	e.view.location.pathname = "/"; e.doc.emit("yt-navigate-start"); e.doc.emit("yt-navigate-finish");
	e.advance(2000); assert.equal(e.calls.length, 1); e.stop();
});
test("uses and removes live layout updates for mid-rolls missing from the initial response", () => {
	const e = fixture(); e.player.response = {}; e.start();
	e.player.emit("onAdUxUpdate", [{ id: e.container.id, actionType: 1, content: { layoutId: "midroll" } }]);
	e.advance(250); assert.deepEqual(e.calls[0].args, ["skip-button", "midroll"]);
	e.player.emit("onAdUxUpdate", [{ id: e.container.id, actionType: 3 }]);
	e.advance(2000); assert.equal(e.calls.length, 1); e.stop();
});
test("resumes after bfcache restoration, but stops permanently when disposed", () => {
	const e = fixture(); e.start(); e.view.emit("pagehide");
	assert.equal(e.timers.size, 0); e.advance(5000); assert.equal(e.calls.length, 1);
	e.view.emit("pageshow"); e.advance(); assert.equal(e.calls.length, 2);
	e.stop(); e.view.emit("pageshow"); e.notify(); e.advance(5000);
	assert.equal(e.calls.length, 2); assert.equal(e.timers.size, 0);
});
test("repeated initialization leaves one controller", () => {
	const e = fixture(); const previous = globalThis.document;
	globalThis.document = e.doc;
	try {
		createAdObserver(); const stop = createAdObserver();
		e.advance(); assert.equal(e.calls.length, 1);
		assert.equal(e.timers.size, 1); assert.equal(e.observers.filter(o => o.target).length, 1);
		stop(); assert.equal(e.timers.size, 0);
	} finally { globalThis.document = previous; }
});
