import { urgency, type Agent, type AgentStatus, type Layout, type Pane, type Snapshot, type Tab, type Workspace } from "../herdr/model.ts";
import { decodeHcTerminal, type HcTerminal } from "./api.ts";
import { layoutTreeRects, qualifyId, splitMachineId, type HerdrAppDoc } from "./doc.ts";

/**
 * Tracks herdr-core's live terminals from `events.subscribe` (initial snapshot + incremental
 * events) and projects them together with `herdr-app` layout documents into Moshlet's `Snapshot`.
 */

/** Known coding agents (argv / foreground / OSC 7501 `app`), normalized to Moshlet's logo keys. */
const AGENT_ALIASES: Record<string, string> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  gemini: "gemini",
  "gemini-cli": "gemini",
  cursor: "cursor",
  "cursor-agent": "cursor",
  copilot: "copilot",
  "github-copilot": "copilot",
  opencode: "opencode",
  amp: "amp",
  agy: "agy",
  antigravity: "agy",
  devin: "devin",
  cline: "cline",
  kilo: "kilo",
  kimi: "kimi",
  "kimi-code": "kimi",
  kimicodecli: "kimi",
  kiro: "kiro",
  "kiro-cli": "kiro",
  grok: "grok",
  "grok-build": "grok",
  qwen: "qwen",
  qodercli: "qodercli",
  mastracode: "mastracode",
  pi: "pi",
  pig: "pi",
  omp: "omp",
  "oh-my-pi": "omp",
  hermes: "hermes",
  crush: "crush",
  droid: "droid",
  letta: "letta",
};

const INTERPRETERS = new Set([
  "node", "bun", "bunx", "deno", "python", "python3", "npx", "pnpm", "yarn", "uv", "uvx",
  "ruby", "bundle", "env", "sudo", "nice", "time", "sh", "bash", "zsh", "fish", "dash", "nu",
]);

function basename(p: string): string {
  const clean = p.replace(/[\\/]+$/, "");
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return i >= 0 ? clean.slice(i + 1) : clean;
}

function matchAgentKind(name: string | undefined | null): string | undefined {
  if (!name) return undefined;
  const base = basename(name).toLowerCase().replace(/\.exe$/, "");
  return AGENT_ALIASES[base];
}

/** Identifies the coding agent running in an `hc` terminal, if any. */
export function detectHcAgent(t: HcTerminal): string | undefined {
  const fromApp = matchAgentKind(t.status?.app);
  if (fromApp) return fromApp;
  if (t.status?.app) return t.status.app.toLowerCase();

  if (t.foreground) {
    const fg = matchAgentKind(t.foreground.name);
    if (fg) return fg;
    for (const arg of t.foreground.argv) {
      if (arg.startsWith("-")) continue;
      const base = basename(arg).toLowerCase();
      if (INTERPRETERS.has(base)) continue;
      const found = matchAgentKind(arg);
      if (found) return found;
      break;
    }
  }

  for (const arg of t.argv) {
    if (arg.startsWith("-")) continue;
    const base = basename(arg).toLowerCase();
    if (INTERPRETERS.has(base)) continue;
    const found = matchAgentKind(arg);
    if (found) return found;
    break;
  }

  if (t.template) return matchAgentKind(t.template) ?? t.template.toLowerCase();
  if (t.status !== null && t.status !== undefined) return "agent";
  return undefined;
}

/**
 * Shared agent status rules (herdr-app `docs/labels.md`):
 * - `blocked` / `error` -> `blocked`
 * - `working` -> `working`
 * - otherwise, when status was reported:
 *   - if `herdr.seen` is set: `done` when `turn > herdr.seen`, else `idle`
 *   - if `herdr.seen` is unset: `done` when word is `done`, else `idle`
 * - no reported status -> `unknown`
 */
export function hcAgentStatus(t: HcTerminal): AgentStatus {
  const word = t.status?.state;
  if (!word) return "unknown";
  if (word === "blocked" || word === "error") return "blocked";
  if (word === "working") return "working";
  const seen = parseSeenTurn(t.labels["herdr.seen"]);
  if (seen !== null) return t.turn > seen ? "done" : "idle";
  return word === "done" ? "done" : "idle";
}

export function parseSeenTurn(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export const isHcPinned = (t: HcTerminal): boolean => Boolean(t.labels["herdr.pinned"]);

/**
 * Whether Moshlet should write `herdr.seen=<turn>` for a terminal currently on screen in the
 * foreground (per `docs/labels.md`: write only to raise it, or when missing, at most once per
 * turn while it stays visible).
 */
export function seenWriteTurn(t: HcTerminal, lastWrittenTurn: number | undefined): number | null {
  if (!t.reported && !t.status) return null;
  if (lastWrittenTurn !== undefined && lastWrittenTurn >= t.turn) return null;
  const current = parseSeenTurn(t.labels["herdr.seen"]);
  if (current === null || t.turn > current) return t.turn;
  return null;
}

/** Folder display name, matching `herdr-app`'s `model::folder_name`. */
export function folderDisplayName(path: string, home = ""): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cleanHome = home.replace(/[\\/]+$/, "");
  if (!path || (cleanHome && trimmed === cleanHome)) return "~";
  if (!trimmed) return path.slice(0, 1);
  return basename(trimmed) || trimmed;
}

/** Incremental terminal tracker fed by `events.subscribe` (plain JSON-RPC lines). */
export class HcState {
  seq: number;
  private readonly list: HcTerminal[];

  constructor(seq = 0, terminals: HcTerminal[] = []) {
    this.seq = seq;
    this.list = terminals.map((t) => ({ ...t, labels: { ...t.labels } }));
  }

  live(): HcTerminal[] {
    return this.list.filter((t) => t.state === "live");
  }

  get(address: string): HcTerminal | undefined {
    return this.list.find((t) => t.address === address);
  }

  /** Applies one JSON-RPC notification from `events.subscribe`. Returns what changed. */
  applyMessage(msg: Record<string, unknown>): { terminals: boolean; docs: boolean } {
    const method = msg.method;
    const p = typeof msg.params === "object" && msg.params !== null ? (msg.params as Record<string, unknown>) : null;
    if (!p) return { terminals: false, docs: false };

    if (method === "missed") {
      const next = Array.isArray(p.terminals)
        ? p.terminals.map(decodeHcTerminal).filter((t): t is HcTerminal => t !== undefined)
        : [];
      this.list.length = 0;
      this.list.push(...next);
      if (typeof p.seq === "number") this.seq = p.seq;
      return { terminals: true, docs: true };
    }

    if (method !== "event") return { terminals: false, docs: false };
    const seq = typeof p.seq === "number" ? p.seq : null;
    if (seq !== null && seq <= this.seq) return { terminals: false, docs: false };
    if (seq !== null) this.seq = seq;

    const kind = typeof p.type === "string" ? p.type : "";
    if (kind === "doc") return { terminals: false, docs: true };

    const address = typeof p.terminal === "string" ? p.terminal : "";
    const data = typeof p.data === "object" && p.data !== null ? (p.data as Record<string, unknown>) : {};
    return { terminals: this.applyTerminalEvent(kind, address, data), docs: false };
  }

  private applyTerminalEvent(kind: string, address: string, data: Record<string, unknown>): boolean {
    const idx = this.list.findIndex((t) => t.address === address);
    const whole = kind === "created" || kind === "restarted" ? data : kind === "labels" && data.record ? data.record : null;
    if (whole) {
      const rec = decodeHcTerminal(whole);
      if (!rec) return false;
      if (idx >= 0) this.list[idx] = rec;
      else this.list.push(rec);
      return true;
    }
    if (idx < 0) return false;
    if (kind === "removed") {
      this.list.splice(idx, 1);
      return true;
    }
    const t = this.list[idx];
    switch (kind) {
      case "finished":
        t.state = "finished";
        t.foreground = null;
        return true;
      case "lost":
        t.state = "live";
        t.pid = null;
        t.foreground = null;
        return true;
      case "status": {
        const st = data.status;
        if (typeof st === "object" && st !== null && typeof (st as Record<string, unknown>).state === "string") {
          const s = st as Record<string, unknown>;
          t.status = {
            state: s.state as string,
            app: typeof s.app === "string" ? s.app : undefined,
            kind: typeof s.kind === "string" ? s.kind : null,
            msg: typeof s.msg === "string" ? s.msg : undefined,
            progress: typeof s.progress === "number" ? s.progress : null,
            title: typeof s.title === "string" ? s.title : undefined,
          };
        } else {
          t.status = null;
        }
        if (typeof data.reported === "boolean") t.reported = data.reported;
        return true;
      }
      case "turn":
        if (typeof data.turn === "number") t.turn = data.turn;
        return true;
      case "title":
        if (typeof data.title === "string") t.title = data.title;
        return true;
      case "labels":
        if (typeof data.labels === "object" && data.labels !== null) {
          const next: Record<string, string> = {};
          for (const [k, v] of Object.entries(data.labels as Record<string, unknown>)) if (typeof v === "string") next[k] = v;
          t.labels = next;
        }
        return true;
      case "keep":
        if (typeof data.keep === "boolean") t.keep = data.keep;
        return true;
      case "size":
        if (typeof data.cols === "number") t.cols = data.cols;
        if (typeof data.rows === "number") t.rows = data.rows;
        return true;
      case "foreground":
        if (typeof data.name === "string") {
          t.foreground = {
            pid: typeof data.pid === "number" ? data.pid : 0,
            name: data.name,
            argv: Array.isArray(data.argv) ? data.argv.filter((a): a is string => typeof a === "string") : [],
            cwd: typeof data.cwd === "string" ? data.cwd : "",
          };
        } else {
          t.foreground = null;
        }
        return true;
      default:
        return false;
    }
  }
}

export interface HcSnapshotInput {
  terminals: HcTerminal[];
  /** `herdr-app` documents keyed by machine name (`""` for the local core, `"mac"` for remote). */
  docs: Record<string, HerdrAppDoc>;
  /** Home directory on the local host (used to show `~` for unnamed home spaces). */
  home?: string;
  version?: string;
}

function rollupStatus(statuses: AgentStatus[]): AgentStatus {
  let best: AgentStatus = "unknown";
  for (const s of statuses) if (urgency(s) < urgency(best)) best = s;
  return best;
}

/** Projects `hc` terminals + `herdr-app` layout documents into Moshlet's `Snapshot`. */
export function hcToSnapshot(input: HcSnapshotInput): Snapshot {
  const byAddr = new Map(input.terminals.map((t) => [t.address, t]));
  const workspaces: Workspace[] = [];
  const tabs: Tab[] = [];
  const panes: Pane[] = [];
  const agents: Agent[] = [];
  const layouts: Layout[] = [];
  const placed = new Set<string>();

  const machines = Object.keys(input.docs).sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
  let wsNumber = 1;

  for (const machineKey of machines) {
    const machine = machineKey || undefined;
    const doc = input.docs[machineKey];
    for (const space of doc.spaces) {
      const workspaceId = qualifyId(space.id, machine);
      const spaceTabs: Tab[] = [];
      const spacePanes: Pane[] = [];

      space.tabs.forEach((tab, tabIdx) => {
        const tabId = qualifyId(tab.id, machine);
        const rects = layoutTreeRects(tab.root, { x: 0, y: 0, width: 100, height: 100 }, machine);
        const liveRects = rects.filter((r) => byAddr.has(r.terminal_id));
        if (liveRects.length === 0) return;

        const tabPanes: Pane[] = [];
        for (const r of liveRects) {
          const t = byAddr.get(r.terminal_id)!;
          placed.add(t.address);
          const agentKind = detectHcAgent(t);
          const st = hcAgentStatus(t);
          const pane: Pane = {
            pane_id: r.pane_id,
            tab_id: tabId,
            workspace_id: workspaceId,
            terminal_id: t.address,
            cwd: t.cwd || undefined,
            foreground_cwd: t.foreground?.cwd || t.cwd || undefined,
            agent: agentKind,
            agent_status: st,
            terminal_title_stripped: t.title || t.status?.title || undefined,
            focused: false,
            revision: t.turn,
          };
          tabPanes.push(pane);
          panes.push(pane);
          spacePanes.push(pane);

          if (agentKind) {
            agents.push({
              agent: agentKind,
              name: t.name ?? undefined,
              pane_id: r.pane_id,
              tab_id: tabId,
              workspace_id: workspaceId,
              terminal_id: t.address,
              agent_status: st,
              cwd: pane.foreground_cwd,
              terminal_title_stripped: pane.terminal_title_stripped,
              focused: false,
              pinned: isHcPinned(t),
            });
          }
        }

        const tabEntry: Tab = {
          tab_id: tabId,
          workspace_id: workspaceId,
          label: tab.name,
          number: tabIdx + 1,
          pane_count: tabPanes.length,
          agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
          focused: false,
        };
        tabs.push(tabEntry);
        spaceTabs.push(tabEntry);
        layouts.push({
          tab_id: tabId,
          workspace_id: workspaceId,
          area: { x: 0, y: 0, width: 100, height: 100 },
          panes: liveRects.map((r) => ({ pane_id: r.pane_id, rect: r.rect, focused: false })),
          focused_pane_id: liveRects[0]?.pane_id,
          zoomed: false,
        });
      });

      if (spaceTabs.length === 0) continue;

      const firstCwd = spacePanes[0]?.foreground_cwd ?? spacePanes[0]?.cwd ?? space.folder;
      const baseName = space.name.trim() || folderDisplayName(firstCwd, machine ? "" : input.home);
      const label = machine ? `${machine} · ${baseName}` : baseName;

      workspaces.push({
        workspace_id: workspaceId,
        label,
        number: wsNumber++,
        agent_status: rollupStatus(spacePanes.map((p) => p.agent_status)),
        tab_count: spaceTabs.length,
        pane_count: spacePanes.length,
        active_tab_id: spaceTabs[0]?.tab_id,
        focused: false,
      });
    }
  }

  // Live terminals not placed in any `herdr-app` document:
  // - When spaces exist, workers / standalone terminals stay out of tabs and show in the agent
  //   list (still openable as panes).
  // - When no `herdr-app` spaces exist at all, group live terminals into a synthetic workspace so
  //   `hc` works smoothly even before the desktop app has written a layout document.
  const unplaced = input.terminals.filter((t) => !placed.has(t.address));
  const synthesizeWorkspace = workspaces.length === 0 && unplaced.length > 0;
  const fallbackWsId = "hc-terminals";
  const fallbackPanes: Pane[] = [];
  const fallbackTabs: Tab[] = [];

  unplaced.forEach((t, idx) => {
    const agentKind = detectHcAgent(t);
    const st = hcAgentStatus(t);
    const tabId = synthesizeWorkspace ? `hc-tab-${t.address}` : "";
    const workspaceId = synthesizeWorkspace ? fallbackWsId : "";
    const pane: Pane = {
      pane_id: t.address,
      tab_id: tabId,
      workspace_id: workspaceId,
      terminal_id: t.address,
      cwd: t.cwd || undefined,
      foreground_cwd: t.foreground?.cwd || t.cwd || undefined,
      agent: agentKind,
      agent_status: st,
      terminal_title_stripped: t.title || t.status?.title || undefined,
      focused: false,
      revision: t.turn,
    };
    panes.push(pane);

    if (synthesizeWorkspace) {
      const { machine } = splitMachineId(t.address);
      const tabLabel = t.name || t.title || (machine ? `${machine}/${t.address.slice(machine.length + 1)}` : t.address);
      const tabEntry: Tab = {
        tab_id: tabId,
        workspace_id: workspaceId,
        label: tabLabel,
        number: idx + 1,
        pane_count: 1,
        agent_status: st,
        focused: false,
      };
      tabs.push(tabEntry);
      fallbackTabs.push(tabEntry);
      fallbackPanes.push(pane);
      layouts.push({
        tab_id: tabId,
        workspace_id: workspaceId,
        area: { x: 0, y: 0, width: 100, height: 100 },
        panes: [{ pane_id: pane.pane_id, rect: { x: 0, y: 0, width: 100, height: 100 }, focused: false }],
        focused_pane_id: pane.pane_id,
        zoomed: false,
      });
    }

    if (agentKind) {
      agents.push({
        agent: agentKind,
        name: t.name ?? undefined,
        pane_id: pane.pane_id,
        tab_id: tabId,
        workspace_id: workspaceId,
        terminal_id: t.address,
        agent_status: st,
        cwd: pane.foreground_cwd,
        terminal_title_stripped: pane.terminal_title_stripped,
        focused: false,
        pinned: isHcPinned(t),
      });
    }
  });

  if (synthesizeWorkspace && fallbackTabs.length > 0) {
    workspaces.push({
      workspace_id: fallbackWsId,
      label: "Terminals",
      number: 1,
      agent_status: rollupStatus(fallbackPanes.map((p) => p.agent_status)),
      tab_count: fallbackTabs.length,
      pane_count: fallbackPanes.length,
      active_tab_id: fallbackTabs[0]?.tab_id,
      focused: false,
    });
  }

  return {
    workspaces,
    tabs,
    panes,
    agents,
    layouts,
    focused_workspace_id: workspaces[0]?.workspace_id,
    focused_tab_id: tabs[0]?.tab_id,
    focused_pane_id: panes[0]?.pane_id,
    version: input.version,
  };
}
