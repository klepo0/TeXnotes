<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { app, type SettingsSection } from "../app.svelte";
  import { settings, DEFAULT_SETTINGS, type Settings } from "../settings.svelte";
  import { FONT_DIR, FONT_EXTENSIONS, fontBytesProblem, fontFailure, fontNameProblem, fontSizeProblem, loadFontFace } from "../textFont";
  import { commands, comboFromEvent, displayCombo, hotkeyProblem } from "../commands";
  import { setRecordingHotkey } from "../hotkeyRecorder";
  import { closeOnBack } from "../back";
  import { backend } from "../backend";
  import { modal } from "../modal";
  import { isMobile } from "../platform";
  import Icon from "./Icon.svelte";
  import { pluginFileName, type PluginInfo } from "../plugins";
  import { errorMessage, type GithubRepository } from "../types";
  import { keepPick, publicWarning } from "../githubPick";
  import { CORE_PLUGINS } from "../corePlugins";
  import { option, pluginOn as corePluginOn, setOption, setPluginOn, type CorePlugin } from "../corePlugins/core";
  import { THEMES, choiceSettings, listedTheme, themeFor, themeInUse } from "../themes";
  import { MediaQuery } from "svelte/reactivity";

  const PERMISSION_TEXT: Record<string, string> = {
    read: "read all notes",
    write: "create and change notes",
    editor: "read and replace the selected text",
    render: "draw .tex files, reading the files each page uses",
  };
  let pluginList = $state<PluginInfo[]>([]);
  // The zoom keys (zoomHotkeysEnabled in tauri.conf.json); Android has none.
  const zoomHint = isMobile ? "" : ` ${displayCombo("Mod+=")} and ${displayCombo("Mod+-")} zoom the whole window; ${displayCombo("Mod+0")} resets it.`;

  async function refreshPlugins() {
    pluginList = await app.plugins.available();
  }

  /** On in this vault's settings and approved on this device (only then does it run). */
  const pluginOn = (p: PluginInfo) => s.plugins.includes(p.file) && p.approved;

  async function togglePlugin(p: PluginInfo, on: boolean) {
    if (on && p.permissions.length) {
      const ok = await app.confirm({
        title: `Enable ${p.name}?`,
        message: `This plugin asks to ${p.permissions.map((x) => PERMISSION_TEXT[x]).join(", ")}.`,
        okLabel: "Enable",
      });
      if (!ok) {
        await refreshPlugins();
        return;
      }
    }
    // Approve on this device the file and permissions shown here (a file changed since then does not start).
    if (on) {
      try {
        await app.plugins.approve(p);
      } catch (e) {
        app.toast(`Could not turn on ${p.name}: ${errorMessage(e)}`, "error");
        await refreshPlugins();
        return;
      }
    }
    pluginList = pluginList.map((x) => (x.file === p.file ? { ...x, approved: on } : x));
    const list = on ? [...s.plugins.filter((f) => f !== p.file), p.file] : s.plugins.filter((f) => f !== p.file);
    set("plugins", list);
    // Also when the host stopped it for taking too long: turning it on starts it again.
    if (on) app.plugins.turnedOn(p.file);
    const off = await app.plugins.sync(list);
    if (on && off.includes(p.file)) {
      app.toast(`${p.name} has changed. Turn it on again to review it.`, "error");
      await refreshPlugins();
    }
    // Turned off here: it needs approving again before it runs on this device.
    if (!on) await app.plugins.revoke(p.file).catch((e) => console.warn("plugin approval not removed", e));
  }

  // ----- installing and removing plugin files -----
  let pluginPicker: HTMLInputElement | undefined = $state();

  async function installPicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const picked = input.files?.[0];
    input.value = "";
    if (!picked) return;
    const file = pluginFileName(picked.name);
    if (!file) return app.toast(`"${picked.name}" is not a plugin file.`, "error");
    try {
      if (picked.size > 16 << 20) throw new Error("a plugin file can be at most 16 MB");
      const source = await picked.text();
      const old = pluginList.find((p) => p.file === file);
      if (old) {
        const ok = await app.confirm({
          title: `Replace ${old.name}?`,
          message: `A plugin named ${file} is already in this notebook. Replacing it turns it off until you turn it on again.`,
          okLabel: "Replace",
        });
        if (!ok) return;
      }
      await app.plugins.install(file, source);
      await refreshPlugins();
      const added = pluginList.find((p) => p.file === file);
      app.toast(`Installed ${added?.name ?? file}. Turn it on below to use it.`);
    } catch (err) {
      app.toast(`Could not install ${picked.name}: ${errorMessage(err)}`, "error");
    }
  }

  async function removePlugin(p: PluginInfo) {
    const ok = await app.confirm({ title: `Remove ${p.name}?`, message: `This deletes ${p.file} from .cairn/plugins in this notebook.`, okLabel: "Remove", danger: true });
    if (!ok) return;
    const list = s.plugins.filter((f) => f !== p.file);
    if (list.length !== s.plugins.length) set("plugins", list);
    try {
      await app.plugins.remove(p.file);
    } catch (err) {
      app.toast(`Could not remove ${p.name}: ${errorMessage(err)}`, "error");
    }
    await refreshPlugins();
  }

  /** "Version 1.2 · by Someone · MIT" from what the plugin's header says. */
  const pluginMeta = (p: PluginInfo) =>
    [p.version && `Version ${p.version}`, p.author && `by ${p.author}`, p.license && `Licence: ${p.license}`].filter(Boolean).join(" · ");

  async function reloadPlugins() {
    app.plugins.stopAll();
    await app.plugins.sync(s.plugins);
    await refreshPlugins();
    app.toast("Plugins reloaded.");
  }

  // Ids that name each row's control after its title and description.
  const uid = $props.id();

  type Section = SettingsSection;
  let section = $state<Section>(app.settingsSection);
  const s = $derived(settings.value);

  function set<K extends keyof Settings>(k: K, v: Settings[K]) {
    settings.update({ [k]: v } as Partial<Settings>);
  }

  const SCHEMES = [
    { scheme: "light", key: "lightTheme", label: "Light" },
    { scheme: "dark", key: "darkTheme", label: "Dark" },
  ] as const;
  const systemDark = new MediaQuery("(prefers-color-scheme: dark)");
  /** The theme on screen: its swatch is shown next to the Theme list, and its accent by the colour picker while no custom accent is set. */
  const shown = $derived(themeInUse(s, systemDark.current));

  // ----- font file -----
  let fontInput = $state<HTMLInputElement>();
  let savingFont = $state(false);
  /** The picker shows only fonts on the desktop. Android's would grey out fonts that the storage app labels by another type. */
  const fontAccept = isMobile ? undefined : FONT_EXTENSIONS.map((x) => `.${x}`).join(",");
  const fontState = $derived.by(() => {
    const f = settings.font;
    if (!f) return typeof s.textFont === "undefined" ? "" : "The font file setting holds no file name; notes use the Text font.";
    if (f.state === "loading") return `Loading ${f.name}…`;
    if (f.state === "loaded") return `${f.name} is in use.`;
    return `${f.name} cannot be used: ${f.error} Notes use the Text font.`;
  });

  /**
   * Save the picked font file in .cairn/fonts/ and use it. A file of another
   * name that it replaces goes to the trash; one of the same name is written
   * over (on macOS, Windows and Android shared folders, names that differ only
   * in case are the same file).
   */
  async function chooseFont(e: Event & { currentTarget: HTMLInputElement }) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!file) return;
    const name = file.name;
    const refuse = (message: string) => app.toast(`Cannot use ${name}: ${message}`, "error");
    const problem = fontNameProblem(name) ?? fontSizeProblem(file.size);
    if (problem) return void refuse(problem);
    // Closing or switching the vault meanwhile must not change another vault's settings or files.
    const vault = app.vault?.root;
    const stillHere = () => app.vault?.root === vault;
    savingFont = true;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const bad = fontBytesProblem(bytes);
      if (bad) return void refuse(bad);
      // Saved only if this web view can use it (on a copy of the bytes, which are sent below).
      try {
        await loadFontFace(bytes.slice().buffer);
      } catch (err) {
        return void refuse(fontFailure(err));
      }
      if (!stillHere()) return;
      // The store, not s: s stays as it was once Settings is closed.
      const old = settings.value.textFont;
      const fold = (n: string) => n.normalize("NFC").toLowerCase();
      const same = typeof old === "string" && fold(old) === fold(name);
      await backend.writeConfigBytes(`${FONT_DIR}/${same ? old : name}`, bytes);
      if (!stillHere()) return;
      if (same) await settings.reloadFont();
      else set("textFont", name);
      if (typeof old === "string" && !same && !fontNameProblem(old)) {
        await backend.trashConfig(`${FONT_DIR}/${old}`).catch((err) => app.toast(`Could not move ${old} to the trash: ${errorMessage(err)}`, "error"));
      }
    } catch (err) {
      app.toast(`Could not save the font file: ${errorMessage(err)}`, "error");
    } finally {
      savingFont = false;
      // The button was disabled while saving, so the focus went to the page; give it back.
      await tick();
      const now = document.activeElement;
      if (dialog?.isConnected && (!now || now === document.body)) dialog.querySelector<HTMLElement>("[data-testid=font-choose]")?.focus();
    }
  }

  /** Stop using the font file and move it to the trash. The setting goes even when the file cannot be moved. */
  async function removeFont() {
    const name = settings.value.textFont;
    set("textFont", undefined);
    if (typeof name === "string" && !fontNameProblem(name)) {
      try {
        const moved = await backend.trashConfig(`${FONT_DIR}/${name}`);
        app.toast(moved ? `${name} moved to the trash. Notes use the Text font.` : "Notes use the Text font.");
      } catch (err) {
        app.toast(`Notes use the Text font. Could not move ${name} to the trash: ${errorMessage(err)}`, "error");
      }
    } else {
      app.toast("Notes use the Text font.");
    }
    // The Remove button is gone; keep the focus in this row.
    await tick();
    dialog.querySelector<HTMLElement>("[data-testid=font-choose]")?.focus();
  }

  // ----- snippets -----
  let editing = $state<{ name: string; css: string } | null>(null);

  async function editSnippet(name: string) {
    editing = { name, css: (await backend.readConfig(`snippets/${name}`)) ?? "" };
  }

  async function saveSnippet() {
    if (!editing) return;
    const name = editing.name.trim();
    if (!name || /[\\/]/.test(name) || name.startsWith(".")) {
      app.toast("Snippet names cannot contain slashes or start with a dot.", "error");
      return;
    }
    let file: string;
    try {
      file = await settings.saveSnippet(name, editing.css);
    } catch (e) {
      // The editor stays open, so the CSS is not lost.
      app.toast(`Could not save the snippet: ${errorMessage(e)}`, "error");
      return;
    }
    if (!s.snippets.includes(file)) set("snippets", [...s.snippets, file]);
    editing = null;
  }

  async function cancelSnippet() {
    editing = null;
    await tick();
    dialog.querySelector<HTMLElement>("[data-testid=snippet-new]")?.focus();
  }

  function toggleSnippet(name: string, on: boolean) {
    set("snippets", on ? [...s.snippets, name] : s.snippets.filter((n) => n !== name));
  }

  // ----- core plugins -----
  // What is typed in an option field, by "<plugin id>.<key>": the example under it follows the
  // typing, and the value is saved when the field changes (or when Settings closes).
  let drafts = $state<Record<string, string>>({});

  function saveOption(p: CorePlugin, key: string, value: string) {
    delete drafts[`${p.id}.${key}`];
    if (value.trim() !== option(p, key)) setOption(p, key, value.trim());
  }

  function saveDrafts() {
    for (const [k, value] of Object.entries(drafts)) {
      const i = k.indexOf(".");
      const p = CORE_PLUGINS.find((x) => x.id === k.slice(0, i));
      if (p) saveOption(p, k.slice(i + 1), value);
    }
  }

  // ----- hotkeys -----
  let hotkeyFilter = $state("");
  let recordingFor = $state<string | null>(null);
  // Every command, also those that need an open note: they can be bound at any time. Those of
  // core plugins that are off are left out, and come back when the plugin is turned on.
  const allCommands = $derived.by(() => {
    void s.corePlugins;
    return commands.bindable().sort((a, b) => a.name.localeCompare(b.name));
  });
  let shownCommands = $derived(allCommands.filter((c) => c.name.toLowerCase().includes(hotkeyFilter.toLowerCase())));
  let version = $state(0); // bumped after changes to overrides

  /** The command's current keys; reads `version` so the list updates in place. */
  function keysOf(id: string) {
    void version;
    return commands.keysFor(id);
  }

  /** After a button removed itself (remove, restore default), focus the row's add button. */
  async function refocusRow(id: string) {
    await tick();
    if (dialog.contains(document.activeElement)) return;
    dialog.querySelector<HTMLElement>(`[data-command="${CSS.escape(id)}"] [data-testid=hotkey-add]`)?.focus();
  }

  function setKeys(id: string, keys: string[]) {
    const hk = { ...s.hotkeys, [id]: keys };
    set("hotkeys", hk);
    commands.setOverrides(hk);
    version++;
  }

  function resetKeys(id: string) {
    const hk = { ...s.hotkeys };
    delete hk[id];
    set("hotkeys", hk);
    commands.setOverrides(hk);
    version++;
    void refocusRow(id);
  }

  function removeKey(id: string, combo: string) {
    setKeys(id, commands.keysFor(id).filter((k) => k !== combo));
    void refocusRow(id);
  }

  function startRecording(id: string) {
    recordingFor = id;
    setRecordingHotkey(true);
  }

  function stopRecording() {
    recordingFor = null;
    setRecordingHotkey(false);
  }

  // ----- sync -----
  let form = $state({ url: "", token: "", branch: "", device: "" });
  // A setup goes on when Settings is closed; the store keeps it.
  const connecting = $derived(!!app.syncSetup?.busy);
  const syncError = $derived(app.syncSetup?.error ?? null);
  // A fine-grained token for one repository's contents, a year at most.
  const TOKEN_URL =
    "https://github.com/settings/personal-access-tokens/new?name=TeXnotes&description=Sync%20TeXnotes%20notebooks&contents=write&metadata=read&expires_in=365";
  const NEW_REPO_URL = "https://github.com/new?name=notes&visibility=private&description=TeXnotes%20notebook";

  // Sign in with GitHub: "idle", then "code" (waiting for the user to enter
  // it on GitHub), then "in" (pick a repository).
  let gh = $state<{
    available: boolean;
    phase: "idle" | "starting" | "code" | "in";
    code: string;
    verifyUrl: string;
    user: string;
    repos: GithubRepository[];
    installUrl: string;
    picked: string;
    error: string | null;
    refreshing: boolean;
  }>({ available: false, phase: "idle", code: "", verifyUrl: "", user: "", repos: [], installUrl: "", picked: "", error: null, refreshing: false });
  let showToken = $state(false);
  // Counts sign-ins here: the answer of one that was given up is dropped.
  let ghAttempt = 0;

  async function signInWithGithub() {
    const mine = ++ghAttempt;
    gh.error = null;
    gh.phase = "starting";
    try {
      const c = await backend.githubSignInStart();
      if (mine !== ghAttempt) return;
      Object.assign(gh, { phase: "code", code: c.userCode, verifyUrl: c.verificationUri });
      const done = await backend.githubSignInWait(c.attempt);
      if (mine !== ghAttempt) return;
      // Nothing is picked: notes go there unencrypted.
      Object.assign(gh, { phase: "in", user: done.user, repos: done.repositories, installUrl: done.installUrl, picked: "" });
    } catch (e) {
      if (mine === ghAttempt) Object.assign(gh, { phase: "idle", error: errorMessage(e) });
    }
  }

  async function openGithubCode() {
    await navigator.clipboard.writeText(gh.code).catch(() => {});
    app.openUrl(gh.verifyUrl);
  }

  function cancelGithub() {
    ghAttempt++;
    gh.phase = "idle";
    void backend.githubSignInCancel().catch(() => {});
  }

  async function refreshGithubRepos() {
    gh.refreshing = true;
    gh.error = null;
    try {
      const r = await backend.githubRepositories();
      gh.repos = r.repositories;
      gh.picked = keepPick(gh.repos, gh.picked);
    } catch (e) {
      gh.error = errorMessage(e);
    } finally {
      gh.refreshing = false;
    }
  }

  async function connectGithub() {
    const warning = publicWarning(gh.repos.find((r) => r.url === gh.picked));
    if (warning && !(await app.confirm(warning))) return;
    await app.setupSync({ url: gh.picked, token: "", branch: "", device: form.device, github: true });
    if (app.sync?.configured) gh.phase = "idle";
  }

  async function prepareSyncForm() {
    if (!gh.available) gh.available = await backend.githubAvailable().then((a) => a.available).catch(() => false);
    const last = app.syncSetup;
    if (last && !form.url) Object.assign(form, { url: last.url, branch: last.branch, device: last.device });
    if (!form.device) form.device = await backend.defaultDeviceName().catch(() => "");
  }

  async function connectSync() {
    await app.setupSync({ url: form.url, token: form.token, branch: form.branch, device: form.device });
    if (app.sync?.configured) form.token = "";
  }

  async function disconnectSync() {
    const ok = await app.confirm({
      title: "Turn off sync",
      message: "This device stops syncing. Your notes stay here and in the repository.",
      okLabel: "Turn off",
    });
    if (ok) app.sync = await backend.syncDisconnect();
  }

  function ago(ms: number | null) {
    if (!ms) return "never";
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    return new Date(ms).toLocaleString();
  }

  // Runs when the section changes. What the two read is untracked: the sync
  // form reads its own fields, and an emptied field must stay empty.
  $effect(() => {
    if (section === "sync") untrack(() => void prepareSyncForm());
    if (section === "plugins") untrack(() => void refreshPlugins());
  });

  // ----- focus -----
  let dialog: HTMLDivElement;
  const opener = app.takeOpener();

  /** Escape closes the innermost thing: the snippet editor, then Settings. */
  function escape() {
    if (editing && section === "appearance") void cancelSnippet();
    else app.settingsOpen = false;
  }

  onMount(() => {
    void settings.refreshSnippets();
    (dialog.querySelector<HTMLElement>("nav button.on") ?? dialog).focus();
    const onKey = (e: KeyboardEvent) => {
      if (recordingFor) {
        // Tab and Shift+Tab move on as usual, so a keyboard user is never stuck here.
        if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) return stopRecording();
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") return stopRecording();
        const combo = comboFromEvent(e);
        if (!combo) return;
        const problem = hotkeyProblem(combo);
        if (problem) {
          app.toast(problem, "error");
          return stopRecording();
        }
        const id = recordingFor;
        const clash = commands.conflicts(combo, id);
        if (clash.length) app.toast(`${displayCombo(combo)} was also used by "${clash.map((c) => c.name).join(", ")}"; it now runs this command only.`);
        for (const c of clash) setKeys(c.id, commands.keysFor(c.id).filter((k) => k !== combo));
        setKeys(id, [...commands.keysFor(id).filter((k) => k !== combo), combo]);
        stopRecording();
      }
    };
    window.addEventListener("keydown", onKey, true);
    const offBack = closeOnBack(() => (app.settingsOpen = false));
    return () => {
      window.removeEventListener("keydown", onKey, true);
      setRecordingHotkey(false);
      offBack();
      saveDrafts();
    };
  });
</script>

<div
  class="backdrop"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) app.settingsOpen = false;
  }}
>
  <div class="settings" role="dialog" aria-modal="true" aria-label="Settings" tabindex="-1" bind:this={dialog} use:modal={{ close: escape, opener }} data-testid="settings">
    <nav>
      <h2>Settings</h2>
      {#each [["appearance", "Appearance"], ["editor", "Editor"], ["files", "Files and links"], ["sync", "Sync"], ["core-plugins", "Core plugins"], ["plugins", "Plugins"], ["hotkeys", "Hotkeys"]] as [id, label]}
        <button
          class:on={section === id}
          aria-current={section === id ? "page" : undefined}
          onclick={() => (section = id as Section)}
          data-testid="settings-{id}">{label}</button
        >
      {/each}
      <span class="grow"></span>
      <p class="muted small">Stored in <code>.cairn/settings.json</code> inside this notebook.</p>
    </nav>
    <section>
      <button class="icon-btn close" title="Close" onclick={() => (app.settingsOpen = false)}><Icon name="x" /></button>
      {#if section === "appearance"}
        <h3>Appearance</h3>
        <div class="row">
          <div><b id="{uid}-theme">Theme</b><p id="{uid}-theme-d">Pick a theme to always use it, or System to follow the system's light or dark mode with the light and dark theme picked below.</p></div>
          <div class="theme-pick">
            <div class="inline">
              <span class="swatch" aria-hidden="true" title={shown.name} style:--sw-bg={shown.swatch.bg} style:--sw-side={shown.swatch.side} style:--sw-text={shown.swatch.text} style:--sw-accent={shown.swatch.accent} data-testid="theme-swatch"><i></i><i></i></span>
              <select aria-labelledby="{uid}-theme" aria-describedby="{uid}-theme-d" value={listedTheme(s)} onchange={(e) => settings.update(choiceSettings(e.currentTarget.value))} data-testid="theme-select">
                <option value="system">System</option>
                {#each SCHEMES as g (g.scheme)}
                  <optgroup label={g.label}>
                    {#each THEMES.filter((t) => t.scheme === g.scheme) as t (t.id)}
                      <option value={t.id}>{t.name}</option>
                    {/each}
                  </optgroup>
                {/each}
              </select>
            </div>
            {#if s.theme === "system"}
              <div class="inline system-pair">
                {#each SCHEMES as g (g.scheme)}
                  <label class="inline">
                    {g.label}
                    <select aria-label="{g.label} theme" value={themeFor(g.scheme, s[g.key])} onchange={(e) => set(g.key, e.currentTarget.value)} data-testid="theme-{g.scheme}-select">
                      {#each THEMES.filter((t) => t.scheme === g.scheme) as t (t.id)}
                        <option value={t.id}>{t.name}</option>
                      {/each}
                    </select>
                  </label>
                {/each}
              </div>
            {/if}
          </div>
        </div>
        <div class="row">
          <div><b id="{uid}-accent">Accent color</b><p id="{uid}-accent-d">Used for links, selection and highlights. Made darker or lighter if needed so text stays readable.</p></div>
          <div class="inline">
            <input type="color" aria-labelledby="{uid}-accent" aria-describedby="{uid}-accent-d" value={s.accent || shown.swatch.accent} oninput={(e) => set("accent", e.currentTarget.value)} />
            {#if s.accent}<button class="btn" onclick={() => set("accent", "")}>Default</button>{/if}
          </div>
        </div>
        <div class="row">
          <div><b id="{uid}-font">Text font</b><p id="{uid}-font-d">Font for note text, and in place of a font file that cannot be used.</p></div>
          <select aria-labelledby="{uid}-font" aria-describedby="{uid}-font-d" value={s.fontFamily} onchange={(e) => set("fontFamily", e.currentTarget.value as Settings["fontFamily"])}>
            <option value="sans">Sans serif</option>
            <option value="serif">Serif</option>
            <option value="mono">Monospace</option>
          </select>
        </div>
        <div class="row">
          <div>
            <b id="{uid}-fontfile">Font file</b>
            <p id="{uid}-fontfile-d">Your own font for note text: a woff2, woff, ttf or otf file up to 20 MB, kept in <code>.cairn/fonts/</code> in this notebook. Where the file is missing, notes use the Text font.</p>
            {#if fontState}<p class="font-state" role="status" data-testid="font-file-state">{fontState}</p>{/if}
          </div>
          <div class="inline">
            <button class="btn" aria-label={settings.font ? "Change the font file" : "Choose a font file"} aria-describedby="{uid}-fontfile-d" disabled={savingFont} onclick={() => fontInput?.click()} data-testid="font-choose">{settings.font ? "Change" : "Choose"}</button>
            {#if s.textFont !== undefined}
              <button class="btn" aria-label="Remove the font file" disabled={savingFont} onclick={removeFont} data-testid="font-remove">Remove</button>
            {/if}
            <input type="file" hidden accept={fontAccept} bind:this={fontInput} onchange={chooseFont} data-testid="font-input" />
          </div>
        </div>
        <div class="row">
          <div>
            <b id="{uid}-size">Font size</b>
            <p>{s.fontSize}px. <span id="{uid}-size-d">For note text.{zoomHint}</span></p>
          </div>
          <input type="range" aria-labelledby="{uid}-size" aria-describedby="{uid}-size-d" aria-valuetext="{s.fontSize}px" min="12" max="24" value={s.fontSize} oninput={(e) => set("fontSize", Number(e.currentTarget.value))} />
        </div>
        <div class="row">
          <div><b id="{uid}-width">Line width</b><p>{s.lineWidth}px maximum</p></div>
          <input type="range" aria-labelledby="{uid}-width" aria-valuetext="{s.lineWidth}px" min="500" max="1400" step="20" value={s.lineWidth} oninput={(e) => set("lineWidth", Number(e.currentTarget.value))} />
        </div>
        <h4>CSS snippets</h4>
        <p class="muted">Snippets are CSS files in <code>.cairn/snippets/</code>. Enabled snippets are applied on top of the theme; they can override any of the <code>--bg</code>, <code>--text</code>, <code>--accent</code> variables.</p>
        {#each settings.available as name (name)}
          <div class="row snippet">
            <label class="inline"><input type="checkbox" checked={s.snippets.includes(name)} onchange={(e) => toggleSnippet(name, e.currentTarget.checked)} /> {name}</label>
            <button class="btn" aria-label="Edit {name}" onclick={() => editSnippet(name)}>Edit</button>
          </div>
        {/each}
        {#if editing}
          <div class="snippet-editor">
            <input class="text-input" bind:value={editing.name} placeholder="name.css" aria-label="Snippet file name" data-testid="snippet-name" />
            <textarea class="text-input" bind:value={editing.css} aria-label="Snippet CSS" rows="10" spellcheck="false" data-testid="snippet-css"></textarea>
            <div class="inline">
              <button class="btn primary" onclick={saveSnippet} data-testid="snippet-save">Save and enable</button>
              <button class="btn" onclick={cancelSnippet}>Cancel</button>
            </div>
          </div>
        {:else}
          <button class="btn" onclick={() => (editing = { name: "custom.css", css: ":root {\n  /* --accent: #b35c44; */\n}\n" })} data-testid="snippet-new">New snippet</button>
        {/if}
      {:else if section === "editor"}
        <h3>Editor</h3>
        <div class="row">
          <div>
            <b id="{uid}-mode">Default view for new tabs</b>
            <p id="{uid}-mode-d">Live Preview renders Markdown as you type; source shows the raw text.</p>
          </div>
          <select aria-labelledby="{uid}-mode" aria-describedby="{uid}-mode-d" value={s.defaultMode} onchange={(e) => set("defaultMode", e.currentTarget.value as Settings["defaultMode"])}>
            <option value="live">Live Preview</option>
            <option value="source">Source</option>
            <option value="preview">Reading view</option>
          </select>
        </div>
        <div class="row">
          <div><b id="{uid}-spell">Spell check</b><p id="{uid}-spell-d">Use the system spell checker in the editor.</p></div>
          <input type="checkbox" aria-labelledby="{uid}-spell" aria-describedby="{uid}-spell-d" checked={s.spellcheck} onchange={(e) => set("spellcheck", e.currentTarget.checked)} />
        </div>
      {:else if section === "files"}
        <h3>Files and links</h3>
        <div class="row">
          <div>
            <b id="{uid}-attach">Attachment folder</b>
            <p id="{uid}-attach-d">Where pasted and dropped files are saved, relative to the notebook folder.</p>
          </div>
          <input class="text-input narrow" aria-labelledby="{uid}-attach" aria-describedby="{uid}-attach-d" value={s.attachmentFolder} onchange={(e) => set("attachmentFolder", e.currentTarget.value.trim())} />
        </div>
        <div class="row">
          <div>
            <b id="{uid}-unresolved">Show unresolved links in graph</b>
            <p id="{uid}-unresolved-d">Adds nodes for notes that are linked but do not exist yet.</p>
          </div>
          <input type="checkbox" aria-labelledby="{uid}-unresolved" aria-describedby="{uid}-unresolved-d" checked={s.graphShowUnresolved} onchange={(e) => set("graphShowUnresolved", e.currentTarget.checked)} />
        </div>
      {:else if section === "sync"}
        <h3>Sync</h3>
        {#if app.sync?.configured}
          <div class="row">
            <div>
              <b>Connected</b>
              <p>Branch <code>{app.sync.branch}</code> of <code>{app.sync.repo}</code>, as "{app.sync.device}".</p>
              {#if app.sync.githubUser}<p class="muted small">Signed in with GitHub as {app.sync.githubUser}.</p>{/if}
            </div>
            <span class="sync-state {app.sync.state}" data-testid="sync-state">{app.sync.state}</span>
          </div>
          <div class="row">
            <div>
              <b>Last sync</b>
              <p>
                {ago(app.sync.lastSync)}{#if app.sync.lastSync}: {app.sync.lastPulled} received, {app.sync.lastPushed} sent{/if}
              </p>
              {#if app.sync.lastError}<p class="err">{app.sync.lastError}</p>{/if}
            </div>
            <button class="btn primary" onclick={async () => (app.sync = await backend.syncNow())} disabled={app.sync.state === "syncing"} data-testid="sync-now">Sync now</button>
          </div>
          {#if app.sync.skipped.length}
            <h4>Files not synced</h4>
            <p class="muted">The last sync left these files out.</p>
            {#each app.sync.skipped as f}
              <div class="row snippet skipped" data-testid="sync-skipped">
                <div><code>{f.path || "(a file from the repository)"}</code><p>{f.reason}</p></div>
              </div>
            {/each}
          {/if}
          {#if app.sync.conflicts.length}
            <h4>Conflict copies</h4>
            <p class="muted">When the same part of a note changed on two devices, the other version was saved next to yours. Compare them and delete the one you do not need.</p>
            {#each app.sync.conflicts as c}
              <div class="row snippet">
                <button class="linkish" onclick={() => ((app.settingsOpen = false), app.openNote(c, { newTab: true }))}>{c}</button>
              </div>
            {/each}
          {/if}
          <div class="row">
            <div><b>Turn off sync on this device</b><p>Notes are kept here and in the repository. You can connect again later.</p></div>
            <button class="btn" onclick={disconnectSync}>Turn off</button>
          </div>
        {:else}
          <p class="muted">
            Sync keeps this notebook in step with your other devices through a Git repository, such as a private repository on
            GitHub. Every sync is a commit, so the repository also keeps the history of each note.
          </p>
          <p class="warn">
            Notes are stored in the repository as they are, not encrypted: anyone who can read the repository can read them. Use a
            private repository.
          </p>
          {#if gh.available}
            <div class="sync-form" data-testid="github-sign-in">
              {#if gh.phase === "idle" || gh.phase === "starting"}
                <div class="inline">
                  <button class="btn primary" onclick={signInWithGithub} disabled={gh.phase === "starting"} data-testid="github-sign-in-start">Sign in with GitHub</button>
                </div>
                <p class="muted small">You choose on GitHub which repositories TeXnotes may use. It can only read and write their files.</p>
              {:else if gh.phase === "code"}
                <p>Enter this code on GitHub:</p>
                <p class="gh-code" data-testid="github-code">{gh.code}</p>
                <div class="inline">
                  <button class="btn primary" onclick={openGithubCode} data-testid="github-open">Copy code and open GitHub</button>
                  <button class="btn" onclick={cancelGithub}>Cancel</button>
                </div>
                <p class="muted small">Waiting for GitHub… This page goes on by itself once you have entered the code.</p>
              {:else}
                <p>Signed in as <b>{gh.user}</b>.</p>
                {#if gh.repos.length}
                  <label
                    >Repository<select class="text-input" bind:value={gh.picked} data-testid="github-repo">
                      <option value="" disabled>Choose the notebook's repository</option>
                      {#each gh.repos as r (r.url)}<option value={r.url}>{r.fullName}{r.private ? "" : " (public)"}</option>{/each}
                    </select></label
                  >
                {:else}
                  <p class="muted" data-testid="github-no-repos">TeXnotes cannot use any of your repositories yet. Choose the notebook's repository on GitHub, then refresh the list.</p>
                {/if}
                <p class="muted small">
                  <button type="button" class="linkish" onclick={() => app.openUrl(gh.installUrl)}>Choose repositories on GitHub</button>
                  · <button type="button" class="linkish" onclick={() => app.openUrl(NEW_REPO_URL)}>Create a private repository</button>
                  · <button type="button" class="linkish" onclick={refreshGithubRepos} disabled={gh.refreshing}>{gh.refreshing ? "Refreshing…" : "Refresh list"}</button>
                </p>
                <label>This device's name<input class="text-input" bind:value={form.device} required autocapitalize="off" autocorrect="off" spellcheck="false" /></label>
                {#if syncError}<p class="err">{syncError}</p>{/if}
                <div class="inline">
                  <button class="btn primary" onclick={connectGithub} disabled={connecting || !gh.picked || !form.device.trim()} data-testid="github-connect">{connecting ? "Connecting…" : "Connect and sync"}</button>
                  {#if connecting}<button class="btn" type="button" onclick={() => app.cancelSyncSetup()}>Cancel</button>{/if}
                </div>
              {/if}
              {#if gh.error}<p class="err" data-testid="github-error">{gh.error}</p>{/if}
            </div>
            {#if gh.phase !== "in"}
              <p class="muted small"><button type="button" class="linkish" onclick={() => (showToken = !showToken)} data-testid="sync-use-token">{showToken ? "Hide the access token form" : "Or connect with an access token"}</button></p>
            {/if}
          {/if}
          {#if !gh.available || (showToken && gh.phase !== "in")}
          <form class="sync-form" onsubmit={(e) => { e.preventDefault(); void connectSync(); }}>
            <!-- inputmode, not type="url": the browser would refuse a URL without https:// before TeXnotes can explain it. -->
            <label
              >Repository URL<input class="text-input" inputmode="url" placeholder="https://github.com/you/notes" bind:value={form.url} required autocapitalize="off" autocorrect="off" spellcheck="false" data-testid="sync-url" /></label
            >
            <p class="muted small">
              An empty repository is fine. <button type="button" class="linkish" onclick={() => app.openUrl(NEW_REPO_URL)}>Create a private repository on GitHub</button>
            </p>
            <label>Access token<input class="text-input" type="password" placeholder="github_pat_…" bind:value={form.token} autocapitalize="off" autocorrect="off" spellcheck="false" data-testid="sync-token" /></label>
            <p class="muted small">
              <button type="button" class="linkish" onclick={() => app.openUrl(TOKEN_URL)}>Create a token on GitHub</button>: the link fills in
              read and write access to <b>Contents</b>. Under <b>Repository access</b>, choose <b>Only select repositories</b> and pick
              the notebook's repository. TeXnotes keeps the token on this device only.
            </p>
            <label
              >Branch<input class="text-input" placeholder="the repository's default branch" bind:value={form.branch} autocapitalize="off" autocorrect="off" spellcheck="false" data-testid="sync-branch" /></label
            >
            <label>This device's name<input class="text-input" bind:value={form.device} required autocapitalize="off" autocorrect="off" spellcheck="false" data-testid="sync-device" /></label>
            <p class="muted small">Commits from this device carry its name, and so do its conflict copies.</p>
            {#if syncError}<p class="err" data-testid="sync-error">{syncError}</p>{/if}
            <div class="inline">
              <button class="btn primary" type="submit" disabled={connecting} data-testid="sync-connect">{connecting ? "Connecting…" : "Connect and sync"}</button>
              {#if connecting}<button class="btn" type="button" onclick={() => app.cancelSyncSetup()} data-testid="sync-cancel">Cancel</button>{/if}
            </div>
          </form>
          {/if}
        {/if}
      {:else if section === "core-plugins"}
        <h3>Core plugins</h3>
        <p class="muted">Optional features that come with TeXnotes. They need no approval, and their settings are saved in this notebook.</p>
        {#each CORE_PLUGINS as p (p.id)}
          {@const on = corePluginOn(p)}
          <div class="row" data-testid="core-plugin-row" data-id={p.id}>
            <div><b id="{uid}-cp-{p.id}">{p.name}</b><p id="{uid}-cp-{p.id}-d">{p.description}</p></div>
            <input
              type="checkbox"
              aria-labelledby="{uid}-cp-{p.id}"
              aria-describedby="{uid}-cp-{p.id}-d"
              checked={on}
              onchange={(e) => setPluginOn(p, e.currentTarget.checked)}
              data-testid="core-plugin-toggle"
            />
          </div>
          {#if on}
            {#each p.options as o (o.key)}
              {@const k = `${p.id}.${o.key}`}
              {@const value = drafts[k] ?? option(p, o.key)}
              {@const check = o.check?.(value.trim(), app.coreHost, (key) => (drafts[`${p.id}.${key}`] ?? option(p, key)).trim())}
              {@const id = `${uid}-cp-${p.id}-${o.key}`}
              <div class="row option" data-testid="core-plugin-option" data-id={p.id} data-key={o.key}>
                <div>
                  <b id={id}>{o.label}</b>
                  <p id="{id}-d">{o.description}</p>
                  {#if check?.problem}
                    <p class="err" id="{id}-c" data-testid="core-plugin-problem">{check.problem}</p>
                  {:else if check?.example}
                    <p id="{id}-c" data-testid="core-plugin-example">{check.example}</p>
                  {/if}
                </div>
                <input
                  class="text-input narrow"
                  aria-labelledby={id}
                  aria-describedby="{id}-d{check?.problem || check?.example ? ` ${id}-c` : ''}"
                  {value}
                  placeholder={o.placeholder}
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  oninput={(e) => (drafts[k] = e.currentTarget.value)}
                  onchange={(e) => saveOption(p, o.key, e.currentTarget.value)}
                  data-testid="core-plugin-input"
                />
              </div>
            {/each}
          {/if}
        {/each}
      {:else if section === "plugins"}
        <h3>Plugins</h3>
        <p class="muted">
          Plugins are JavaScript files in <code>.cairn/plugins/</code> in this notebook. Each one runs in its own sandbox
          without access to the network, the file system or the rest of the app; it can only add commands, show messages, and
          use the permissions it asks for. Only enable plugins you trust.
        </p>
        {#each pluginList as p (p.file)}
          <div class="row" data-testid="plugin-row" data-file={p.file}>
            <div>
              <!-- The file name too: @name is free text, and two plugins can have the same one. -->
              <b>{p.name}</b> <span class="file" data-testid="plugin-file">{p.file}</span>
              {#if p.description}<p>{p.description}</p>{/if}
              {#if pluginMeta(p) || p.homepage}
                <p class="muted" data-testid="plugin-meta">
                  {pluginMeta(p)}{#if p.homepage}{pluginMeta(p) ? " · " : ""}<a href={p.homepage} onclick={(e) => (e.preventDefault(), app.openUrl(p.homepage))}>Home page</a>{/if}
                </p>
              {/if}
              <p>{p.permissions.length ? `Can ${p.permissions.map((x) => PERMISSION_TEXT[x]).join(", ")}.` : "Needs no permissions."}</p>
              {#if s.plugins.includes(p.file) && !p.approved}<p data-testid="plugin-not-approved">Off on this device until you turn it on.</p>{/if}
              <button class="btn" aria-label="Remove {p.name}" onclick={() => removePlugin(p)} data-testid="plugin-remove">Remove</button>
            </div>
            <input
              type="checkbox"
              aria-label={p.name}
              checked={pluginOn(p)}
              onchange={(e) => togglePlugin(p, e.currentTarget.checked)}
              data-testid="plugin-toggle"
            />
          </div>
        {:else}
          <p class="muted">No plugins yet. Install a plugin file, or put <code>.js</code> files into <code>.cairn/plugins/</code> and press Reload.</p>
        {/each}
        <div class="plugin-actions">
          <button class="btn" onclick={() => pluginPicker?.click()} data-testid="plugins-install">Install from file…</button>
          <button class="btn" onclick={reloadPlugins} data-testid="plugins-reload">Reload plugins</button>
        </div>
        <input type="file" accept=".js,text/javascript" hidden bind:this={pluginPicker} onchange={installPicked} data-testid="plugins-install-input" />
      {:else}
        <h3>Hotkeys</h3>
        <input class="text-input" placeholder="Filter commands" aria-label="Filter commands" bind:value={hotkeyFilter} />
        <div class="hotkeys">
          {#each shownCommands as c (c.id)}
            <div class="hk-row" data-testid="hotkey-row" data-command={c.id}>
              <span class="hk-name">{c.name}</span>
              <span class="hk-keys">
                {#each keysOf(c.id) as k}
                  <span class="combo">{displayCombo(k)}<button title="Remove" aria-label="Remove {displayCombo(k)} from {c.name}" onclick={() => removeKey(c.id, k)}>×</button></span>
                {/each}
                <!-- One button for both states, so focus stays on it while recording. -->
                <button
                  class={recordingFor === c.id ? "combo recording" : "icon-btn"}
                  title="Add hotkey"
                  aria-label={recordingFor === c.id ? undefined : `Add hotkey for ${c.name}`}
                  onclick={() => startRecording(c.id)}
                  data-testid="hotkey-add">{recordingFor === c.id ? "Press keys… (Esc cancels)" : "+"}</button
                >
                {#if s.hotkeys[c.id]}
                  <button class="icon-btn" title="Restore default" aria-label="Restore default for {c.name}" onclick={() => resetKeys(c.id)}><Icon name="refresh" size={14} /></button>
                {/if}
              </span>
            </div>
          {/each}
        </div>
        <button class="btn" onclick={() => {
          set("hotkeys", { ...DEFAULT_SETTINGS.hotkeys });
          commands.setOverrides({});
          version++;
        }}>Restore all defaults</button>
      {/if}
    </section>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.3);
    z-index: 95;
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .settings {
    width: min(920px, 100%);
    height: min(640px, 100%);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 14px;
    box-shadow: var(--shadow);
    display: grid;
    grid-template-columns: 200px 1fr;
    overflow: hidden;
  }
  nav {
    background: var(--bg-side);
    border-right: 1px solid var(--border);
    padding: 16px 10px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  nav h2 {
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
    margin: 0 8px 10px;
  }
  nav button {
    text-align: left;
    padding: 7px 10px;
    border-radius: 6px;
  }
  nav button:hover {
    background: var(--bg-hover);
  }
  nav button.on {
    background: var(--bg-active);
    font-weight: 600;
    /* In the high-contrast themes, a ring as well as the tint. */
    box-shadow: inset 0 0 0 var(--ring) var(--accent);
  }
  /* Focused as well: the ring that shows the selection, and the focus ring. */
  nav button.on:focus-visible {
    box-shadow:
      inset 0 0 0 var(--ring) var(--accent),
      0 0 0 var(--ring) var(--accent);
  }
  .grow {
    flex: 1;
  }
  .small {
    font-size: 11.5px;
    padding: 0 8px;
    line-height: 1.4;
  }
  section {
    overflow: auto;
    padding: 20px 28px 32px;
    position: relative;
    user-select: text;
  }
  .close {
    position: absolute;
    top: 12px;
    right: 12px;
  }
  h3 {
    margin: 0 0 12px;
    font-size: 18px;
  }
  h4 {
    margin: 24px 0 6px;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 20px;
    padding: 12px 0;
    border-bottom: 1px solid var(--border);
  }
  .row p {
    margin: 2px 0 0;
    color: var(--text-muted);
    font-size: 12.5px;
  }
  .row .file {
    color: var(--text-muted);
    font-size: 12.5px;
  }
  .row.snippet {
    padding: 6px 0;
  }
  .row.option {
    padding-left: 20px;
  }
  .skipped code {
    overflow-wrap: anywhere;
  }
  /* A long font file name with no spaces wraps instead of widening the row. */
  .font-state {
    overflow-wrap: anywhere;
  }
  .inline {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  select,
  .narrow {
    background: var(--bg-input);
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    padding: 5px 8px;
    color: var(--text);
    font: inherit;
  }
  .narrow {
    width: 200px;
  }
  /* As .text-input:focus, which the rule above outranks. */
  .narrow:focus {
    border-color: var(--accent);
  }
  input[type="checkbox"] {
    accent-color: var(--accent);
    width: 16px;
    height: 16px;
  }
  /* The Theme list, and under it System's light and dark theme. */
  .theme-pick {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
  }
  .system-pair {
    flex-wrap: wrap;
    justify-content: flex-end;
    column-gap: 14px;
  }
  /* The theme in miniature: sidebar, page, a line of text and one of accent. */
  .swatch {
    flex-shrink: 0;
    display: grid;
    grid-template-columns: 11px 1fr;
    width: 44px;
    height: 28px;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    overflow: hidden;
  }
  .swatch i:first-child {
    background: var(--sw-side);
  }
  .swatch i:last-child {
    background:
      linear-gradient(var(--sw-text), var(--sw-text)) 6px 8px / 20px 3px no-repeat,
      linear-gradient(var(--sw-accent), var(--sw-accent)) 6px 15px / 12px 3px no-repeat,
      var(--sw-bg);
  }
  input[type="range"] {
    accent-color: var(--accent);
    width: 200px;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.9em;
  }
  .snippet-editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 10px;
  }
  textarea {
    font-family: var(--font-mono) !important;
    font-size: 13px;
    resize: vertical;
  }
  .hotkeys {
    margin: 10px 0 16px;
  }
  .hk-row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
  }
  .hk-name {
    flex: 1;
  }
  .hk-keys {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .combo {
    font-family: var(--font-mono);
    font-size: 12px;
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 2px 4px 2px 7px;
    display: inline-flex;
    gap: 4px;
    align-items: center;
    background: var(--bg-side);
  }
  span.combo {
    padding: 0 0 0 7px;
  }
  /* 24px square: the smallest pointer target WCAG 2.5.8 allows. */
  .combo button {
    color: var(--text-faint);
    min-width: 24px;
    min-height: 24px;
  }
  .combo button:hover {
    color: var(--danger);
  }
  .sync-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 480px;
    margin-top: 12px;
  }
  .sync-form label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-weight: 600;
    font-size: 13px;
  }
  .sync-form label input {
    font-weight: 400;
  }
  .warn {
    font-size: 12.5px;
    color: var(--text-muted);
    border-left: 3px solid var(--unresolved);
    padding-left: 10px;
    margin: 4px 0;
  }
  .err {
    color: var(--danger) !important;
    font-size: 13px;
    user-select: text;
  }
  .gh-code {
    font: 600 1.6em var(--font-mono, monospace);
    letter-spacing: 0.1em;
    user-select: all;
  }

  .sync-state {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 2px 8px;
    border-radius: 10px;
    background: var(--accent-soft);
  }
  .sync-state.error {
    background: color-mix(in srgb, var(--danger) 20%, transparent);
    color: var(--danger);
  }
  .linkish {
    color: var(--link);
    text-align: left;
  }
  @media (max-width: 760px) {
    .backdrop {
      padding: 0;
    }
    .settings {
      grid-template-columns: 1fr;
      grid-template-rows: auto 1fr;
      height: 100%;
      border-radius: 0;
    }
    nav {
      flex-direction: row;
      overflow-x: auto;
      border-right: none;
      border-bottom: 1px solid var(--border);
      padding: calc(8px + env(safe-area-inset-top)) 8px 8px;
    }
    nav h2,
    nav .small,
    nav .grow {
      display: none;
    }
    nav button {
      white-space: nowrap;
    }
    section {
      padding: 16px;
    }
    .row {
      flex-wrap: wrap;
    }
    /* On its own line under the label, the Theme list starts at the left. */
    .theme-pick {
      align-items: flex-start;
    }
    .system-pair {
      justify-content: flex-start;
    }
  }
  .recording {
    border-color: var(--accent);
    color: var(--accent);
    padding-right: 7px;
  }
  .plugin-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
