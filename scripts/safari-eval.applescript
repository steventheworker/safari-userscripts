-- Run a local JavaScript file in Safari's current tab without refreshing it.
-- Usage: osascript scripts/safari-eval.applescript /absolute/path/to/file.js [expected-tab-url]
on run argv
	if (count of argv) < 1 or (count of argv) > 2 then
		error "Usage: safari-eval.applescript javascript-file [expected-tab-url]"
	end if
	set js to read POSIX file (item 1 of argv) as «class utf8»
	tell application "Safari"
		if (count of windows) is 0 then error "Safari has no open window."
		set targetTab to current tab of front window
		if (count of argv) is 2 then
			if (URL of targetTab) is not (item 2 of argv) then
				error "Safari's current tab URL does not match the expected URL."
			end if
		end if
		return do JavaScript js in targetTab
	end tell
end run
