// Choosing the repository for Sign in with GitHub. Notes go there as they
// are, not encrypted, so nothing is picked for the user, and a public
// repository needs an explicit yes.

import type { GithubRepository } from "./types";

/** The pick after the list changed: kept if still there, else none. */
export function keepPick(repos: GithubRepository[], picked: string): string {
  return repos.some((r) => r.url === picked) ? picked : "";
}

/** The question to ask before the first sync to `repo`, or null for none. */
export function publicWarning(repo: GithubRepository | undefined): { title: string; message: string; okLabel: string } | null {
  if (!repo || repo.private) return null;
  return {
    title: "Sync to a public repository?",
    message: `${repo.fullName} is public: anyone on the internet can read every note this notebook sends there, and its history. Notes are not encrypted.`,
    okLabel: `Sync to ${repo.fullName}`,
  };
}
