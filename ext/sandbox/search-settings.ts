import type { SettingsManager } from "@earendil-works/pi-coding-agent";

export function globalRespectGitignore(settings: SettingsManager): boolean {
	const global = settings.getGlobalSettings();
	const search = "search" in global ? global.search : undefined;
	return !(search && typeof search === "object" && "respectGitignore" in search && search.respectGitignore === false);
}

export function searchToolText({ description, promptSnippet }: { description: string; promptSnippet?: string }) {
	return {
		description: description.replace("Respects .gitignore.", "Follows the global .gitignore search setting."),
		promptSnippet: promptSnippet?.replace(" (respects .gitignore)", ""),
	};
}
