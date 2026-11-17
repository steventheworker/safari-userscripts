// Paste into Safari/Firefox's page console BEFORE interacting with an ad.
// Read/export: JSON.stringify(window.ytAdDiagnostics.events, null, 2)
// This recorder never clicks, seeks, changes playback, or prevents events.
(() => {
	window.ytAdDiagnostics?.stop();
	const skipSelector =
		".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern";
	const events = [];
	const ids = new WeakMap();
	let nextID = 1;
	const id = (node) => {
		if (!node) return null;
		if (!ids.has(node)) ids.set(node, nextID++);
		return ids.get(node);
	};
	const ranges = (value) =>
		Array.from({ length: value.length }, (_, i) => [value.start(i), value.end(i)]);
	const inspect = () => {
		const player = document.querySelector("#movie_player");
		return {
			player: id(player),
			classes: player?.className,
			adContainer: id(player?.querySelector(".video-ads")),
			videos: Array.from(player?.querySelectorAll("video") ?? [], (video) => ({
				id: id(video),
				time: video.currentTime,
				duration: video.duration,
				paused: video.paused,
				ended: video.ended,
				seeking: video.seeking,
				readyState: video.readyState,
				rate: video.playbackRate,
				muted: video.muted,
				currentSrc: video.currentSrc,
				seekable: ranges(video.seekable),
				buffered: ranges(video.buffered),
			})),
			buttons: Array.from(player?.querySelectorAll(skipSelector) ?? [], (button) => {
				const rect = button.getBoundingClientRect();
				const style = getComputedStyle(button);
				return {
					id: id(button),
					tag: button.tagName,
					classes: button.className,
					text: button.textContent,
					disabled: button.disabled,
					display: style.display,
					visibility: style.visibility,
					rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
				};
			}),
		};
	};
	const record = (type, detail = {}) => {
		events.push({ at: Date.now(), type, ...detail, ...inspect() });
		if (events.length > 600) events.shift();
	};
	let lastTimeUpdate = 0;
	const mediaEvents = [
		"loadstart", "emptied", "loadedmetadata", "durationchange", "seeking",
		"seeked", "timeupdate", "ended", "playing", "pause", "ratechange", "error",
	];
	const onMedia = (event) => {
		if (!(event.target instanceof HTMLVideoElement) || !event.target.closest("#movie_player")) return;
		if (event.type === "timeupdate") {
			if (Date.now() - lastTimeUpdate < 1000) return;
			lastTimeUpdate = Date.now();
		}
		record(event.type, { target: id(event.target), trusted: event.isTrusted });
	};
	const inputEvents = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "keydown"];
	const onInput = (event) => {
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest(skipSelector);
		if (button) record(event.type, { target: id(button), trusted: event.isTrusted, key: event.key });
	};
	for (const type of mediaEvents) document.addEventListener(type, onMedia, true);
	for (const type of inputEvents) document.addEventListener(type, onInput, true);
	let commandPlayer;
	const onCommand = (component, layoutId) => {
		if (component === "skip-button") record("skip-command", { layoutId });
	};
	const observeCommands = () => {
		const player = document.querySelector("#movie_player");
		if (player === commandPlayer || typeof player?.onAdUxClicked !== "function") return;
		commandPlayer?.removeEventListener("aduxclicked", onCommand);
		commandPlayer = player;
		commandPlayer.addEventListener("aduxclicked", onCommand);
	};
	observeCommands();
	const timer = setInterval(() => { observeCommands(); record("sample"); }, 1000);
	window.ytAdDiagnostics = {
		events,
		inspect,
		mark: (message) => record("mark", { message }),
		stop() {
			clearInterval(timer);
			commandPlayer?.removeEventListener("aduxclicked", onCommand);
			for (const type of mediaEvents) document.removeEventListener(type, onMedia, true);
			for (const type of inputEvents) document.removeEventListener(type, onInput, true);
		},
	};
	record("installed");
	return JSON.stringify(inspect());
})();
