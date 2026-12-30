// A GitHub stand-in for tests: keeps one repository (me/notes) in memory
// and answers the REST calls the web version's sync makes. No imports from
// the app, so a Playwright script can run it under Node too.

async function gitOid(data: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${data.length}\0`);
  const all = new Uint8Array(head.length + data.length);
  all.set(head);
  all.set(data, head.length);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toB64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

type Flat = Record<string, { sha: string; mode: string }>;

export class FakeGitHub {
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Flat>();
  commits = new Map<string, { tree: string; parents: string[]; message: string; author: string; date: string }>();
  refs = new Map<string, string>();
  requests: string[] = [];
  private n = 0;
  /** Called before a ref update: lets a test push from "another device" in between. */
  beforeUpdate: (() => Promise<void>) | null = null;

  private id(kind: string) {
    return `${kind}${(++this.n).toString(16).padStart(39, "0")}`;
  }

  tree(sha: string): Flat {
    return this.trees.get(sha)!;
  }

  headTree(branch = "main"): Record<string, string> {
    const c = this.refs.get(branch);
    if (!c) return {};
    const t = this.tree(this.commits.get(c)!.tree);
    return Object.fromEntries(Object.entries(t).map(([p, v]) => [p, new TextDecoder().decode(this.blobs.get(v.sha))]));
  }

  private ancestors(sha: string): Set<string> {
    const out = new Set<string>();
    const todo = [sha];
    while (todo.length) {
      const s = todo.pop()!;
      if (out.has(s)) continue;
      out.add(s);
      todo.push(...(this.commits.get(s)?.parents ?? []));
    }
    return out;
  }

  /** A commit made elsewhere (the desktop app): files replace or (null) delete. */
  async commitFiles(files: Record<string, string | null>, branch = "main") {
    const head = this.refs.get(branch);
    const base = head ? { ...this.tree(this.commits.get(head)!.tree) } : {};
    for (const [p, text] of Object.entries(files)) {
      if (text === null) delete base[p];
      else {
        const data = new TextEncoder().encode(text);
        const sha = await gitOid(data);
        this.blobs.set(sha, data);
        base[p] = { sha, mode: "100644" };
      }
    }
    const t = this.id("t");
    this.trees.set(t, base);
    const c = this.id("c");
    this.commits.set(c, { tree: t, parents: head ? [head] : [], message: "desktop", author: "Desktop", date: new Date().toISOString() });
    this.refs.set(branch, c);
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    this.requests.push(`${method} ${url.pathname}`);
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const m = /^\/repos\/me\/notes(\/.*)?$/.exec(url.pathname);
    if (!m) return json(404, { message: "Not Found" });
    const rest = m[1] ?? "";
    let r: RegExpExecArray | null;
    if (rest === "" && method === "GET") return json(200, { default_branch: "main", permissions: { push: true } });
    if ((r = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
      if (!this.refs.size) return json(409, { message: "Git Repository is empty." });
      const c = this.refs.get(decodeURIComponent(r[1]));
      return c ? json(200, { object: { sha: c } }) : json(404, { message: "Not Found" });
    }
    if ((r = /^\/git\/commits\/(\w+)$/.exec(rest))) {
      const c = this.commits.get(r[1]);
      return c ? json(200, { sha: r[1], tree: { sha: c.tree } }) : json(404, {});
    }
    if ((r = /^\/git\/trees\/(\w+)$/.exec(rest))) {
      const t = this.trees.get(r[1]);
      if (!t) return json(404, {});
      return json(200, { tree: Object.entries(t).map(([path, v]) => ({ path, mode: v.mode, type: "blob", sha: v.sha })), truncated: false });
    }
    if ((r = /^\/git\/blobs\/(\w+)$/.exec(rest))) {
      const b = this.blobs.get(r[1]);
      return b ? json(200, { content: toB64(b), encoding: "base64" }) : json(404, {});
    }
    if (rest === "/git/blobs" && method === "POST") {
      if (!this.refs.size) return json(409, { message: "Git Repository is empty." });
      const data = fromB64(body.content);
      const sha = await gitOid(data);
      this.blobs.set(sha, data);
      return json(201, { sha });
    }
    if (rest === "/git/trees" && method === "POST") {
      const t: Flat = body.base_tree ? { ...this.tree(body.base_tree) } : {};
      for (const e of body.tree) {
        if (e.sha === null) delete t[e.path];
        else {
          if (!this.blobs.has(e.sha)) return json(422, { message: `missing blob for ${e.path}` });
          t[e.path] = { sha: e.sha, mode: e.mode };
        }
      }
      const sha = this.id("t");
      this.trees.set(sha, t);
      return json(201, { sha });
    }
    if (rest === "/git/commits" && method === "POST") {
      const sha = this.id("c");
      this.commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message, author: body.author.name, date: body.author.date });
      return json(201, { sha });
    }
    if ((r = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === "PATCH") {
      await this.beforeUpdate?.();
      this.beforeUpdate = null;
      const b = decodeURIComponent(r[1]);
      const cur = this.refs.get(b);
      if (cur && !body.force && !this.ancestors(body.sha).has(cur)) return json(422, { message: "Update is not a fast forward" });
      this.refs.set(b, body.sha);
      return json(200, { object: { sha: body.sha } });
    }
    if (rest === "/git/refs" && method === "POST") {
      this.refs.set(body.ref.replace("refs/heads/", ""), body.sha);
      return json(201, {});
    }
    if ((r = /^\/contents\/(.+)$/.exec(rest)) && method === "PUT") {
      const path = r[1].split("/").map(decodeURIComponent).join("/");
      const data = fromB64(body.content);
      const sha = await gitOid(data);
      this.blobs.set(sha, data);
      const head = this.refs.get(body.branch);
      const t: Flat = head ? { ...this.tree(this.commits.get(head)!.tree) } : {};
      t[path] = { sha, mode: "100644" };
      const ts = this.id("t");
      this.trees.set(ts, t);
      const c = this.id("c");
      this.commits.set(c, { tree: ts, parents: head ? [head] : [], message: body.message, author: body.committer.name, date: new Date().toISOString() });
      this.refs.set(body.branch, c);
      return json(201, {});
    }
    if ((r = /^\/compare\/(\w+)\.\.\.(\w+)$/.exec(rest))) {
      const [a, b] = [r[1], r[2]];
      if (!this.commits.has(a)) return json(404, {});
      const ab = this.ancestors(b);
      if (ab.has(a)) return json(200, { status: "ahead", merge_base_commit: { sha: a } });
      const aa = this.ancestors(a);
      const base = [...ab].find((x) => aa.has(x));
      return json(200, { status: "diverged", merge_base_commit: base ? { sha: base } : undefined });
    }
    if (rest === "/commits") {
      const path = url.searchParams.get("path")!;
      const out = [];
      let c = this.refs.get(url.searchParams.get("sha")!);
      while (c) {
        const info = this.commits.get(c)!;
        const here = this.tree(info.tree)[path]?.sha;
        const before = info.parents[0] ? this.tree(this.commits.get(info.parents[0])!.tree)[path]?.sha : undefined;
        if (here !== before) out.push({ sha: c, commit: { author: { name: info.author, date: info.date } } });
        c = info.parents[0];
      }
      return json(200, out);
    }
    if ((r = /^\/contents\/(.+)$/.exec(rest))) {
      const path = r[1].split("/").map(decodeURIComponent).join("/");
      const c = this.commits.get(url.searchParams.get("ref")!);
      const e = c && this.tree(c.tree)[path];
      return e ? json(200, { content: toB64(this.blobs.get(e.sha)!), encoding: "base64" }) : json(404, {});
    }
    return json(404, { message: `no route ${method} ${rest}` });
  };
}

