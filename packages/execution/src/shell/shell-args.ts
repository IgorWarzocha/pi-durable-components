export const CODEX_FALLBACK_SHELL = "/bin/bash";

export function isFishShell(shell: string | undefined): boolean {
	return shell?.replace(/\\/g, "/").split("/").pop()?.toLowerCase() === "fish";
}

export function getCodexRuntimeShell(
	shell: string | undefined,
	platform: string,
	defaultShell = CODEX_FALLBACK_SHELL,
): string {
	if (!shell) return defaultShell;
	if (!isFishShell(shell)) return shell;
	return platform === "win32" ? defaultShell : CODEX_FALLBACK_SHELL;
}

export function getShellArgs(
	shell: string,
	command: string,
	login: boolean,
): string[] {
	const name = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	if (name === "cmd" || name === "cmd.exe") return ["/d", "/s", "/c", command];
	if (["powershell", "powershell.exe", "pwsh", "pwsh.exe"].includes(name ?? ""))
		return ["-NoLogo", "-NoProfile", "-Command", command];
	return login ? ["-lc", command] : ["-c", command];
}

export function shellGuidance(shell: string): string {
	const name = shell
		.replace(/\\/g, "/")
		.split("/")
		.pop()
		?.toLowerCase()
		.replace(/\.exe$/, "");
	switch (name) {
		case "fish":
			return "fish: set name val, exit status $status, no heredocs. Use single quotes or printf";
		case "pwsh":
		case "powershell":
			return `${name}: use single quotes or @'...'@ for literal text, not heredocs or JSON.stringify(). Native exit code: $LASTEXITCODE${name === "powershell" ? ". Use curl.exe, not curl" : ""}`;
		case "cmd":
			return "cmd: no single quotes or heredocs. Exit status: %ERRORLEVEL%. Pass complex text via files or stdin";
		case "sh":
		case "dash":
		case "ksh":
		case "bash":
		case "zsh":
			return `${name}: use single quotes or <<'EOF' for literal backticks, $ or quotes, not JSON.stringify()${name === "zsh" ? ". Quote globs and URLs containing *, ? or [...]. Capture status with rc=$?" : ""}`;
		default:
			return "";
	}
}
