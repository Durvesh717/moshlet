import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  answerDialog,
  checkHcHello,
  docAddSpace,
  docAddTab,
  docRemovePane,
  docRenameTab,
  docSplitPane,
  HcApi,
  hcAgentStatus,
  HC_REQUIRED_METHODS,
  HcState,
  hcToSnapshot,
  HERDR_APP_DOC,
  historyAbove,
  HostLink,
  Interpreter,
  layoutScrollback,
  layoutTreeRects,
  MoshClient,
  parseApproval,
  parseHerdrAppDoc,
  Screen,
  Sealer,
  seenWriteTurn,
  updateHerdrAppDoc,
  type HcTerminal,
} from "../src/index.ts";
import { nodeUdp } from "../src/node/udp.ts";
import { localShell, sshShell, startTestSshd } from "./support/shells.ts";

const term = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({
  address: "t1",
  argv: ["zsh"],
  cwd: "/home/me/app",
  state: "live",
  cols: 80,
  rows: 24,
  title: "",
  labels: {},
  status: null,
  reported: false,
  turn: 0,
  ...overrides,
});

describe("hc compatibility check", () => {
  it("accepts generation 1 with all required methods", () => {
    const r = checkHcHello({
      generation: 1,
      version: "0.1.23",
      core: { id: "abc", name: "box" },
      framed: false,
      methods: [...HC_REQUIRED_METHODS, "hello"],
      features: ["events"],
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.hello.version).toBe("0.1.23");
  });

  it("rejects newer generation, older generation, and missing methods", () => {
    expect(checkHcHello({ generation: 2, version: "1.0.0", methods: [...HC_REQUIRED_METHODS] })).toMatchObject({
      ok: false,
      reason: "newer",
    });
    expect(checkHcHello({ generation: 0, version: "0.0.1", methods: [...HC_REQUIRED_METHODS] })).toMatchObject({
      ok: false,
      reason: "too_old",
    });
    expect(checkHcHello({ generation: 1, version: "0.1.0", methods: ["terminal.list"] })).toMatchObject({
      ok: false,
      reason: "missing_methods",
      missing: expect.arrayContaining(["doc.get", "doc.set"]),
    });
  });
});

describe("herdr-app layout document", () => {
  it("preserves unknown space, tab and node fields across read and mutations", () => {
    const raw = {
      customTop: 42,
      spaces: [
        {
          id: "s1",
          name: "work",
          folder: "/work",
          color: "teal",
          tabs: [
            {
              id: "tab1",
              name: "main",
              floating: [{ pane: { id: "q", type: "block", content: { terminal: "t9" } }, rect: [0.2, 0.2, 0.6, 0.6] }],
              root: {
                id: "tab1",
                type: "row",
                gap: 4,
                children: [{ id: "p1", type: "block", content: { terminal: "t1" } }],
              },
            },
          ],
        },
      ],
    };
    const doc = parseHerdrAppDoc(raw);
    const split = docSplitPane(doc, "p1", "right", { containerId: "c1", paneId: "p2", terminal: "t2" })!;
    expect(split.customTop).toBe(42);
    expect(split.spaces[0].color).toBe("teal");
    expect(split.spaces[0].tabs[0].floating).toEqual(raw.spaces[0].tabs[0].floating);
    expect(split.spaces[0].tabs[0].root.gap).toBe(4);
    expect(split.spaces[0].tabs[0].root.children?.map((c) => c.id)).toEqual(["p1", "p2"]);

    // Orthogonal split wraps the target pane in a column container.
    const down = docSplitPane(split, "p2", "down", { containerId: "c2", paneId: "p3", terminal: "t3" })!;
    expect(down.spaces[0].tabs[0].root.children?.[1]).toMatchObject({
      id: "c2",
      type: "column",
      children: [
        { id: "p2", type: "block", content: { terminal: "t2" } },
        { id: "p3", type: "block", content: { terminal: "t3" } },
      ],
    });

    // Removing p3 collapses the single-child column back to p2.
    const removed = docRemovePane(down, "p3")!;
    expect(removed.spaces[0].tabs[0].root.children?.map((c) => c.id)).toEqual(["p1", "p2"]);

    // Adding a tab, renaming it, and adding a space preserve everything else.
    const withTab = docAddTab(removed, "s1", { tabId: "tab2", paneId: "p4", terminal: "t4" })!;
    const renamed = docRenameTab(withTab, "tab2", "review")!;
    expect(renamed.spaces[0].tabs[1].name).toBe("review");

    const withSpace = docAddSpace(renamed, {
      spaceId: "s2",
      name: "docs",
      folder: "/docs",
      tabId: "tab3",
      paneId: "p5",
      terminal: "t5",
    });
    expect(withSpace.spaces).toHaveLength(2);

    // Removing the only pane of s2 closes its tab and space.
    const cleaned = docRemovePane(withSpace, "p5")!;
    expect(cleaned.spaces).toHaveLength(1);
  });

  it("computes layout rects for rows, columns, weights, and ignores non-terminal mod blocks", () => {
    const doc = parseHerdrAppDoc({
      spaces: [
        {
          id: "s1",
          name: "work",
          folder: "/work",
          tabs: [
            {
              id: "tab1",
              name: "",
              root: {
                id: "tab1",
                type: "row",
                children: [
                  { id: "p1", type: "block", size: { weight: 1 }, content: { terminal: "t1" } },
                  { id: "mod1", type: "block", content: { mod: "files" } },
                  {
                    id: "c1",
                    type: "column",
                    size: { weight: 3 },
                    children: [
                      { id: "p2", type: "block", content: { terminal: "t2" } },
                      { id: "p3", type: "block", content: { terminal: "t3" } },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const rects = layoutTreeRects(doc.spaces[0].tabs[0].root, { x: 0, y: 0, width: 100, height: 100 }, "mac");
    expect(rects).toEqual([
      { pane_id: "mac/p1", terminal_id: "mac/t1", rect: { x: 0, y: 0, width: 25, height: 100 } },
      { pane_id: "mac/p2", terminal_id: "mac/t2", rect: { x: 25, y: 0, width: 75, height: 50 } },
      { pane_id: "mac/p3", terminal_id: "mac/t3", rect: { x: 25, y: 50, width: 75, height: 50 } },
    ]);
  });
});

describe("HcState and Snapshot projection", () => {
  it("applies incremental events, ignores stale seq, and resets on missed", () => {
    const st = new HcState(5, [term({ address: "t1", title: "old" })]);
    expect(st.applyMessage({ method: "event", params: { seq: 5, type: "title", terminal: "t1", data: { title: "stale" } } })).toEqual({
      terminals: false,
      docs: false,
    });
    expect(st.applyMessage({ method: "event", params: { seq: 6, type: "created", terminal: "t2", data: term({ address: "t2" }) } })).toEqual({
      terminals: true,
      docs: false,
    });
    expect(st.applyMessage({ method: "event", params: { seq: 7, type: "status", terminal: "t2", data: { status: { state: "blocked", app: "claude-code" }, reported: true } } })).toEqual({
      terminals: true,
      docs: false,
    });
    expect(st.applyMessage({ method: "event", params: { seq: 8, type: "turn", terminal: "t2", data: { turn: 3 } } })).toEqual({
      terminals: true,
      docs: false,
    });
    expect(st.applyMessage({ method: "event", params: { seq: 9, type: "labels", terminal: "t2", data: { labels: { "herdr.seen": "2", "herdr.pinned": "1" } } } })).toEqual({
      terminals: true,
      docs: false,
    });
    expect(st.applyMessage({ method: "event", params: { seq: 10, type: "doc", data: { name: HERDR_APP_DOC, version: 4 } } })).toEqual({
      terminals: false,
      docs: true,
    });
    expect(st.get("t2")?.status?.state).toBe("blocked");
    expect(st.get("t2")?.turn).toBe(3);
    expect(st.get("t2")?.labels["herdr.pinned"]).toBe("1");

    expect(st.applyMessage({ method: "event", params: { seq: 11, type: "finished", terminal: "t1", data: {} } }).terminals).toBe(true);
    expect(st.live().map((t) => t.address)).toEqual(["t2"]);

    expect(st.applyMessage({ method: "missed", params: { seq: 20, terminals: [term({ address: "t9" })] } })).toEqual({
      terminals: true,
      docs: true,
    });
    expect(st.live().map((t) => t.address)).toEqual(["t9"]);
  });

  it("projects spaces, remote machines, workers, herdr.seen and herdr.pinned into Snapshot", () => {
    const localDoc = parseHerdrAppDoc({
      spaces: [
        {
          id: "s1",
          name: "",
          folder: "/home/me/proj",
          tabs: [
            {
              id: "tab1",
              name: "coding",
              root: {
                id: "tab1",
                type: "row",
                children: [
                  { id: "p1", type: "block", content: { terminal: "t1" } },
                  { id: "p2", type: "block", content: { terminal: "t2" } },
                ],
              },
            },
          ],
        },
      ],
    });
    const remoteDoc = parseHerdrAppDoc({
      spaces: [
        {
          id: "rs1",
          name: "api",
          folder: "/srv/api",
          tabs: [
            {
              id: "rt1",
              name: "",
              root: { id: "rt1", type: "row", children: [{ id: "rp1", type: "block", content: { terminal: "t7" } }] },
            },
          ],
        },
      ],
    });

    const terminals: HcTerminal[] = [
      // Agent done on turn 3, seen on turn 2 -> "done", pinned
      term({
        address: "t1",
        argv: ["claude"],
        cwd: "/home/me/proj",
        status: { state: "idle", app: "claude-code" },
        reported: true,
        turn: 3,
        labels: { "herdr.seen": "2", "herdr.pinned": "1" },
      }),
      // Plain shell (even if a previous agent reported status in it before exiting back to zsh)
      term({ address: "t2", argv: ["zsh"], cwd: "/home/me/proj", reported: true, status: null, foreground: { pid: 1, name: "zsh", argv: ["zsh"], cwd: "/home/me/proj" } }),
      // Remote blocked agent
      term({
        address: "mac/t7",
        argv: ["codex", "--no-daemon"],
        cwd: "/srv/api",
        status: { state: "blocked", app: "codex" },
        reported: true,
        turn: 1,
        labels: { "herdr.seen": "1" },
      }),
      // Unplaced worker started by an agent: shows in agents list and is openable as a pane
      term({
        address: "t9",
        parent: "t1",
        name: "reviewer",
        argv: ["claude"],
        cwd: "/home/me/proj",
        status: { state: "working", app: "claude-code" },
        reported: true,
        turn: 0,
      }),
    ];

    const snap = hcToSnapshot({ terminals, docs: { "": localDoc, mac: remoteDoc }, home: "/home/me", version: "0.1.23" });
    expect(snap.workspaces.map((w) => w.label)).toEqual(["proj", "mac · api"]);
    expect(snap.workspaces[0].agent_status).toBe("done");
    expect(snap.workspaces[1].agent_status).toBe("blocked");
    expect(snap.agents.map((a) => ({ id: a.pane_id, kind: a.agent, status: a.agent_status, pinned: a.pinned }))).toEqual([
      { id: "p1", kind: "claude", status: "done", pinned: true },
      { id: "mac/rp1", kind: "codex", status: "blocked", pinned: false },
      { id: "t9", kind: "claude", status: "working", pinned: false },
    ]);
    // Worker has a pane entry so it can be opened directly.
    expect(snap.panes.find((p) => p.pane_id === "t9")?.terminal_id).toBe("t9");

    // seenWriteTurn raises herdr.seen once per turn.
    expect(seenWriteTurn(terminals[0], undefined)).toBe(3);
    expect(seenWriteTurn(terminals[0], 3)).toBeNull();
    expect(seenWriteTurn(terminals[2], undefined)).toBeNull(); // turn 1 === seen 1
  });

  it("synthesizes a workspace when hc has live terminals without a herdr-app document", () => {
    const snap = hcToSnapshot({
      terminals: [term({ address: "t1", name: "build", argv: ["zsh"] })],
      docs: { "": parseHerdrAppDoc(null) },
    });
    expect(snap.workspaces).toHaveLength(1);
    expect(snap.workspaces[0].label).toBe("Terminals");
    expect(snap.tabs[0].label).toBe("build");
    expect(snap.panes[0].pane_id).toBe("t1");
  });

  it("Screen.ansiText preserves highlight markers for parseApproval form tabs", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(dir, "fixtures/approval/claude-form-first.ansi"), "utf8");
    const direct = parseApproval(raw);
    const screen = new Screen(100, 30);
    const interp = new Interpreter(screen);
    interp.feed(new TextEncoder().encode(raw.replace(/\n/g, "\r\n")));
    const fromScreen = parseApproval(screen.ansiText());
    expect(fromScreen.kind).toBe("form");
    expect(fromScreen.tab).toBe(direct.tab);
    expect(fromScreen.tabs?.map((t) => t.label)).toEqual(direct.tabs?.map((t) => t.label));
  });
});

// ---- live integration against the real `hc` binary and `mosh-server` in an isolated temp dir

const hasHc = (() => {
  try {
    execFileSync("hc", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasHc)("HostLink against real hc (herdr-core)", () => {
  let root = "";
  let env: Record<string, string> = {};
  let link: HostLink;
  const session = `moshlet-test-${process.pid}`;
  const tag = `hctest${process.pid}`;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "moshlet-hc-"));
    mkdirSync(join(root, "state"), { recursive: true });
    mkdirSync(join(root, "run"), { recursive: true });
    mkdirSync(join(root, "cfg"), { recursive: true });
    env = {
      XDG_STATE_HOME: join(root, "state"),
      XDG_RUNTIME_DIR: join(root, "run"),
      XDG_CONFIG_HOME: join(root, "cfg"),
      SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22",
    };
    link = new HostLink(localShell(env));
  });

  afterAll(async () => {
    await link.endMoshSessions(tag).catch(() => {});
    try {
      execFileSync("hc", ["server", "stop", "--json"], { env: { ...process.env, ...env, HC_SESSION: session }, stdio: "ignore" });
    } catch {
      // already stopped
    }
    try {
      execFileSync("hc", ["server", "stop", "--json"], { env: { ...process.env, ...env }, stdio: "ignore" });
    } catch {
      // default core started by check()
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("check() detects hc and verifies hello compatibility", async () => {
    const c = await link.check();
    expect(c.hc).toMatch(/hc$/);
    expect(c.hcVersion).toMatch(/^\d+\.\d+/);
    expect(c.hcOk).toBe(true);
    expect(c.hcGeneration).toBe(1);
    expect(c.hcError).toBeNull();
    expect(c.mosh).toMatch(/mosh-server$/);
  });

  it("runs terminals, reads screens, streams events, updates herdr-app doc with CAS, and attaches over mosh", async () => {
    const api = new HcApi(link.hc(session));
    const hello = await api.hello();
    expect(checkHcHello(hello).ok).toBe(true);

    const events: Record<string, unknown>[] = [];
    const watch = await link.watchHc(
      session,
      (msg) => events.push(msg),
      () => {},
    );
    const state = new HcState(watch.initial.seq, watch.initial.terminals);

    const created = await api.runTerminal({
      argv: ["sh", "-c", "printf 'HC_READY_LINE\\n'; cat"],
      labels: { "herdr.seen": "0" },
    });
    expect(created.address).toMatch(/^t\d+$/);

    // Write a herdr-app layout document via CAS, including a simulated conflict retry.
    const saved = await updateHerdrAppDoc(api, undefined, (doc) =>
      docAddSpace(doc, {
        spaceId: "s1",
        name: "demo",
        folder: "/tmp",
        tabId: "tab1",
        paneId: "p1",
        terminal: created.address,
      }),
    );
    expect(saved.changed).toBe(true);
    expect(saved.version).toBe(1);

    // Label & send keys.
    await api.labelTerminal(created.address, { "herdr.seen": "1", "herdr.pinned": "1" });
    await api.sendText(created.address, "PING_ECHO");

    await sleep(300);
    const read = await api.readTerminal(created.address, 20);
    expect(read.text).toContain("HC_READY_LINE");
    expect(read.text).toContain("PING_ECHO");

    // Feed received events into HcState and verify doc + label + created events arrived.
    let sawDoc = false;
    for (const e of events) {
      const ch = state.applyMessage(e);
      if (ch.docs) sawDoc = true;
    }
    expect(sawDoc).toBe(true);
    expect(state.live().some((t) => t.address === created.address)).toBe(true);

    // Attach over mosh-server -> MoshClient -> Screen.
    const m = await link.startMoshHc(session, created.address, tag, 0);
    expect(m.pid).toBeGreaterThan(0);
    const client = new MoshClient({
      host: "127.0.0.1",
      port: m.port,
      key: Sealer.decodeKey(m.key),
      cols: 60,
      rows: 20,
      transport: nodeUdp,
    });
    const screen = await new Promise<Screen>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no screen from hc mosh")), 8000);
      const off = client.onScreen((s) => {
        if (s.text().includes("HC_READY_LINE")) {
          clearTimeout(timer);
          off();
          resolve(s);
        }
      });
    });
    expect(screen.text()).toContain("HC_READY_LINE");

    await client.close(300);
    await link.stopMosh(m.pid, tag);
    await api.killTerminal(created.address);
    watch.close();
  });

  it("retries doc CAS conflicts and supports full space/tab/split/rename/close + history + approval answering", async () => {
    const api = new HcApi(link.hc(session));
    const t1 = await api.runTerminal({
      argv: ["sh", "-c", "i=1; while [ $i -le 40 ]; do echo HIST_LINE_$i; i=$((i+1)); done; sleep 15"],
      size: { cols: 60, rows: 10 },
      labels: { "herdr.seen": "0" },
    });
    const t2 = await api.runTerminal({ argv: ["sh", "-c", "sleep 15"], labels: { "herdr.seen": "0" } });

    // 1. History above visible screen
    await sleep(350);
    const [visible, recent] = await Promise.all([api.readTerminal(t1.address, 0), api.readTerminal(t1.address, 200)]);
    const above = historyAbove(recent.text, visible.text);
    expect(above.length).toBeGreaterThan(10);
    const laid = layoutScrollback(above, 60);
    expect(laid.rows.length).toBeGreaterThan(10);

    // 2. CAS retry when a concurrent write bumps the doc version mid-update
    let injectedConflict = false;
    const saved = await updateHerdrAppDoc(api, undefined, (doc) => {
      if (!injectedConflict) {
        injectedConflict = true;
        // Synchronously race another write via execFileSync so doc.set hits a real "conflict" error
        execFileSync("hc", ["connect", "--session", session], {
          env: { ...process.env, ...env },
          input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "doc.set", params: { name: HERDR_APP_DOC, version: 1, value: { spaces: [], raced: true } } }) + "\n",
        });
      }
      return docAddSpace(doc, {
        spaceId: "s-flow",
        name: "flow",
        folder: "/tmp",
        tabId: "tab-flow",
        paneId: "p-flow-1",
        terminal: t1.address,
      });
    });
    expect(saved.changed).toBe(true);
    expect(saved.doc.raced).toBe(true); // preserved concurrent field on retry
    expect(saved.doc.spaces.some((s) => s.id === "s-flow")).toBe(true);

    // 3. Split, rename tab, add tab, close pane roundtrip on real hc doc
    await updateHerdrAppDoc(api, undefined, (doc) =>
      docSplitPane(doc, "p-flow-1", "right", { containerId: "c-flow", paneId: "p-flow-2", terminal: t2.address }),
    );
    await updateHerdrAppDoc(api, undefined, (doc) => docRenameTab(doc, "tab-flow", "coding"));
    const afterSplit = parseHerdrAppDoc((await api.getDoc(HERDR_APP_DOC)).value);
    const listed = await api.listTerminals();
    const snap = hcToSnapshot({ terminals: listed.terminals, docs: { "": afterSplit } });
    expect(snap.tabs.find((t) => t.tab_id === "tab-flow")?.label).toBe("coding");
    expect(snap.layouts.find((l) => l.tab_id === "tab-flow")?.panes).toHaveLength(2);

    await updateHerdrAppDoc(api, undefined, (doc) => docRemovePane(doc, "p-flow-2"));
    const afterClose = parseHerdrAppDoc((await api.getDoc(HERDR_APP_DOC)).value);
    expect(afterClose.spaces.find((s) => s.id === "s-flow")?.tabs[0].root.children).toHaveLength(1);

    // 4. Interactive approval dialog answered through HcApi.readTerminal + HcApi.sendKeys
    const dialogTerm = await api.runTerminal({
      argv: [
        "sh",
        "-c",
        "printf 'Allow bash command?\\n  ❯ 1. Yes\\n    2. No\\n'; IFS= read -r -n 1 ch; printf '\\nANSWERED_%s\\n' \"$ch\"; sleep 10",
      ],
      size: { cols: 60, rows: 12 },
    });
    await sleep(300);
    const shown = parseApproval((await api.readTerminal(dialogTerm.address, 0)).text);
    expect(shown.kind).toBe("numbered");
    expect(shown.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    const ans = await answerDialog(
      {
        read: () => api.readTerminal(dialogTerm.address, 0).then((r) => r.text),
        keys: (k) => api.sendKeys(dialogTerm.address, k),
        type: (txt) => api.sendKeys(dialogTerm.address, Array.from(txt)),
        sleep,
      },
      shown,
      { do: "choose", option: 0 },
    );
    expect(ans.ok).toBe(true);
    await sleep(200);
    expect((await api.readTerminal(dialogTerm.address, 0)).text).toContain("ANSWERED_1");

    // 5. Shared herdr.seen label transition check
    const labelled = await api.labelTerminal(t1.address, { "herdr.seen": "0", "herdr.pinned": "1" });
    expect(labelled?.labels["herdr.pinned"]).toBe("1");
    expect(hcAgentStatus({ ...t1, status: { state: "idle" }, reported: true, turn: 2, labels: { "herdr.seen": "1" } })).toBe("done");
    expect(hcAgentStatus({ ...t1, status: { state: "idle" }, reported: true, turn: 2, labels: { "herdr.seen": "2" } })).toBe("idle");

    await Promise.all([api.killTerminal(t1.address), api.killTerminal(t2.address), api.killTerminal(dialogTerm.address)]);
  });

  it("works end-to-end over real loopback sshd (check + hc connect + mosh attach)", async (ctx) => {
    const sshd = await startTestSshd();
    if (!sshd) return ctx.skip();
    const sshLink = new HostLink(sshShell(sshd.port, sshd.key));
    const sshSession = `moshlet-ssh-${process.pid}`;
    const sshTag = `hcssh${process.pid}`;
    try {
      const c = await sshLink.check();
      expect(c.mosh).toMatch(/mosh-server$/);
      expect(c.hc).toMatch(/hc$/);
      // Note: sshd inherits the user's real env (not temp XDG), so only verify hc binary detection unless hcOk is true
      if (!c.hcOk) return;
      const api = new HcApi(sshLink.hc(sshSession));
      const t = await api.runTerminal({ argv: ["sh", "-c", "echo SSH_HC_LIVE; sleep 10"] });
      const m = await sshLink.startMoshHc(sshSession, t.address, sshTag, 0);
      const client = new MoshClient({
        host: "127.0.0.1",
        port: m.port,
        key: Sealer.decodeKey(m.key),
        cols: 50,
        rows: 16,
        transport: nodeUdp,
      });
      const screen = await new Promise<Screen>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no screen over ssh hc")), 8000);
        const off = client.onScreen((s) => {
          if (s.text().includes("SSH_HC_LIVE")) {
            clearTimeout(timer);
            off();
            resolve(s);
          }
        });
      });
      expect(screen.text()).toContain("SSH_HC_LIVE");
      await client.close(300);
      await sshLink.stopMosh(m.pid, sshTag);
      await api.killTerminal(t.address);
    } finally {
      await sshLink.endMoshSessions(sshTag).catch(() => {});
      try {
        execFileSync("hc", ["server", "stop", "--json"], { env: { ...process.env, HC_SESSION: sshSession }, stdio: "ignore" });
      } catch {
        // ok
      }
      sshd.stop();
    }
  });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
