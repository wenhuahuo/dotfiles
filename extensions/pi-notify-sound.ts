/**
 * Cross-platform Pi notification sound hook.
 *
 * Plays distinct sounds when the agent settles (complete/error) and when the
 * ask_user tool prompts for input, using each platform's native sound system:
 * - macOS: afplay + built-in alert sounds (Glass / Ping / Hero)
 * - Windows & WSL: System.Media.SystemSounds via powershell.exe
 * - Linux: paplay + freedesktop sound theme
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";

type SoundEvent = "complete" | "error" | "askUser";

// SystemSounds.Play() is async; keep powershell alive briefly so the sound isn't cut off.
function windowsSound(name: "Asterisk" | "Hand" | "Question"): string[] {
	return ["powershell.exe", "-NoProfile", "-Command", `[System.Media.SystemSounds]::${name}.Play(); Start-Sleep -Milliseconds 800`];
}

const SOUNDS: Record<SoundEvent, string[]> = (() => {
	if (process.platform === "darwin") {
		return {
			complete: ["afplay", "/System/Library/Sounds/Glass.aiff"],
			error: ["afplay", "/System/Library/Sounds/Ping.aiff"],
			askUser: ["afplay", "/System/Library/Sounds/Hero.aiff"],
		};
	}
	// WSL exposes powershell.exe through Windows interop.
	if (process.platform === "win32" || process.env.WSL_DISTRO_NAME) {
		return {
			complete: windowsSound("Asterisk"),
			error: windowsSound("Hand"),
			askUser: windowsSound("Question"),
		};
	}
	const theme = "/usr/share/sounds/freedesktop/stereo";
	return {
		complete: ["paplay", `${theme}/complete.oga`],
		error: ["paplay", `${theme}/dialog-error.oga`],
		askUser: ["paplay", `${theme}/message.oga`],
	};
})();

function play(event: SoundEvent): void {
	const [command, ...args] = SOUNDS[event];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		// A missing player (e.g. no paplay on Linux) emits 'error' asynchronously;
		// without a listener it would crash the session.
		child.on("error", () => {});
		child.unref();
	} catch {
		// Ignore sound errors to avoid breaking the session.
	}
}

export default function (pi: ExtensionAPI) {
	let lastRunErrored = false;

	pi.on("agent_end", async (event) => {
		const lastAssistant = [...event.messages].reverse().find((m) => m.role === "assistant");
		lastRunErrored = (lastAssistant as { stopReason?: string } | undefined)?.stopReason === "error";
	});

	// Play on agent_settled (not agent_end) so transient errors that pi
	// auto-retries stay silent; only the final outcome makes a sound.
	pi.on("agent_settled", async () => {
		play(lastRunErrored ? "error" : "complete");
	});

	pi.on("tool_execution_start", async (event) => {
		if (event.toolName === "ask_user") play("askUser");
	});
}
