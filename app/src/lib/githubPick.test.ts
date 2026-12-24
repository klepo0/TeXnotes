// Run: cd app && npx vitest run src/lib/githubPick.test.ts
import { describe, it, expect } from "vitest";
import { keepPick, publicWarning } from "./githubPick";

const pub = { fullName: "me/Algebra", url: "https://github.com/me/Algebra", defaultBranch: "main", private: false };
const priv = { fullName: "me/notes", url: "https://github.com/me/notes", defaultBranch: "main", private: true };

describe("picking a repository after Sign in with GitHub", () => {
  it("picks nothing by itself, also when a public repository sorts first", () => {
    expect(keepPick([pub, priv], "")).toBe("");
  });
  it("keeps the pick across Refresh list, and drops it when it is gone", () => {
    expect(keepPick([pub, priv], priv.url)).toBe(priv.url);
    expect(keepPick([pub], priv.url)).toBe("");
  });
  it("asks before syncing to a public repository, naming it", () => {
    expect(publicWarning(priv)).toBeNull();
    const w = publicWarning(pub)!;
    expect(w.message).toContain("me/Algebra is public");
    expect(w.okLabel).toBe("Sync to me/Algebra");
  });
});
