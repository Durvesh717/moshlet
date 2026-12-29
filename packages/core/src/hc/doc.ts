import type { Rect, SplitDirection } from "../herdr/model.ts";
import { HcApi, HcError } from "./api.ts";

/**
 * The Herdr desktop app's shared `herdr-app` document (`doc.get` / `doc.set`).
 *
 * The format is the desktop app's own and may gain fields in newer builds (e.g. `floating`,
 * `color`, mod blocks, look settings). Every reader and mutator preserves unknown fields verbatim
 * so writing from Moshlet never strips what the desktop app saved.
 */

export const HERDR_APP_DOC = "herdr-app";

export type HerdrAppNode = {
  id: string;
  type: string;
  content?: Record<string, unknown>;
  children?: HerdrAppNode[];
  size?: { px?: number; weight?: number };
  active?: string;
  floating?: Record<string, unknown>[];
  [key: string]: unknown;
};

export type HerdrAppTab = {
  id: string;
  name: string;
  root: HerdrAppNode;
  [key: string]: unknown;
};

export type HerdrAppSpace = {
  id: string;
  name: string;
  folder: string;
  tabs: HerdrAppTab[];
  [key: string]: unknown;
};

export type HerdrAppDoc = {
  spaces: HerdrAppSpace[];
  [key: string]: unknown;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export function emptyRoot(id = ""): HerdrAppNode {
  return { id, type: "row", children: [] };
}

export function terminalBlock(id: string, terminal: string): HerdrAppNode {
  return { id, type: "block", content: { terminal } };
}

export function nodeTerminal(node: HerdrAppNode): string | undefined {
  if (node.type !== "block" || !isObj(node.content)) return undefined;
  return typeof node.content.terminal === "string" && node.content.terminal ? node.content.terminal : undefined;
}

/** All terminal pane blocks in a subtree, in tree order. */
export function terminalNodes(node: HerdrAppNode): { id: string; terminal: string }[] {
  const out: { id: string; terminal: string }[] = [];
  const walk = (n: HerdrAppNode) => {
    const t = nodeTerminal(n);
    if (t) out.push({ id: n.id, terminal: t });
    if (Array.isArray(n.children)) for (const c of n.children) walk(c);
  };
  walk(node);
  return out;
}

/** Qualifies a local id for a remote machine (`"mac/s1"`), matching `herdr-app`'s `mirror::qualify`. */
export const qualifyId = (id: string, machine?: string): string => (machine ? `${machine}/${id}` : id);

/** Strips a machine prefix (`"mac/s1"` -> `"s1"`), matching `herdr-app`'s `mirror::local`. */
export function localId(id: string, machine?: string): string {
  if (!machine) return id;
  const prefix = `${machine}/`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/** Splits a possibly machine-qualified id (`"mac/t7"` -> `{ machine: "mac", local: "t7" }`). */
export function splitMachineId(id: string): { machine?: string; local: string } {
  const slash = id.indexOf("/");
  if (slash <= 0) return { local: id };
  return { machine: id.slice(0, slash), local: id.slice(slash + 1) };
}

/** Generates a random id (`s...`, `t...`, `p...`) that won't collide across connected screens. */
export function freshId(prefix: string): string {
  let hex = "";
  for (let i = 0; i < 16; i++) hex += Math.floor(Math.random() * 16).toString(16);
  return `${prefix}${hex}`;
}

function parseNode(raw: unknown): HerdrAppNode {
  if (!isObj(raw)) return emptyRoot();
  const out: HerdrAppNode = {
    ...clone(raw),
    id: typeof raw.id === "string" ? raw.id : "",
    type: typeof raw.type === "string" ? raw.type : "row",
  };
  if (Array.isArray(raw.children)) out.children = raw.children.map(parseNode);
  return out;
}

function parseTab(raw: unknown): HerdrAppTab | undefined {
  if (!isObj(raw) || typeof raw.id !== "string" || !raw.id) return undefined;
  return {
    ...clone(raw),
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : "",
    root: raw.root ? parseNode(raw.root) : emptyRoot(raw.id),
  };
}

function parseSpace(raw: unknown): HerdrAppSpace | undefined {
  if (!isObj(raw) || typeof raw.id !== "string" || !raw.id) return undefined;
  const tabs = Array.isArray(raw.tabs) ? raw.tabs.map(parseTab).filter((t): t is HerdrAppTab => t !== undefined) : [];
  return {
    ...clone(raw),
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : "",
    folder: typeof raw.folder === "string" ? raw.folder : "",
    tabs,
  };
}

/** Parses `doc.get("herdr-app").value`, tolerating null or unknown fields. */
export function parseHerdrAppDoc(value: unknown): HerdrAppDoc {
  if (!isObj(value)) return { spaces: [] };
  const spaces = Array.isArray(value.spaces)
    ? value.spaces.map(parseSpace).filter((s): s is HerdrAppSpace => s !== undefined)
    : [];
  return { ...clone(value), spaces };
}

/**
 * Computes normalized pane rectangles for Moshlet's pane map and reading-order swiping.
 * Only terminal blocks are emitted (non-terminal mod blocks occupy layout space proportionally
 * if present, or are skipped if empty).
 */
export function layoutTreeRects(
  root: HerdrAppNode,
  area: Rect = { x: 0, y: 0, width: 100, height: 100 },
  machine?: string,
): { pane_id: string; terminal_id: string; rect: Rect }[] {
  const out: { pane_id: string; terminal_id: string; rect: Rect }[] = [];

  const weightOf = (n: HerdrAppNode): number => {
    if (n.size && typeof n.size.weight === "number" && n.size.weight > 0) return n.size.weight;
    if (n.size && typeof n.size.px === "number" && n.size.px > 0) return n.size.px;
    return 1;
  };

  const hasTerminal = (n: HerdrAppNode): boolean => {
    if (nodeTerminal(n)) return true;
    return Array.isArray(n.children) && n.children.some(hasTerminal);
  };

  const walk = (n: HerdrAppNode, r: Rect) => {
    const term = nodeTerminal(n);
    if (term) {
      out.push({ pane_id: qualifyId(n.id, machine), terminal_id: qualifyId(term, machine), rect: r });
      return;
    }
    const children = Array.isArray(n.children) ? n.children.filter(hasTerminal) : [];
    if (children.length === 0) return;
    if (n.type === "stack") {
      // Stack panes overlap; spread slightly or lay out side-by-side so every terminal is reachable on a phone.
      const w = r.width / children.length;
      children.forEach((c, i) => walk(c, { x: r.x + w * i, y: r.y, width: w, height: r.height }));
      return;
    }
    const total = children.reduce((sum, c) => sum + weightOf(c), 0) || children.length;
    const isRow = n.type !== "column";
    let cursor = isRow ? r.x : r.y;
    for (const c of children) {
      const share = weightOf(c) / total;
      const span = (isRow ? r.width : r.height) * share;
      const childRect: Rect = isRow
        ? { x: cursor, y: r.y, width: span, height: r.height }
        : { x: r.x, y: cursor, width: r.width, height: span };
      cursor += span;
      walk(c, childRect);
    }
  };

  walk(root, area);
  return out;
}

// ---- document mutations (pure, preserving unknown fields)

export function docAddSpace(
  doc: HerdrAppDoc,
  spec: { spaceId: string; name: string; folder: string; tabId: string; tabName?: string; paneId: string; terminal: string },
): HerdrAppDoc {
  const next = clone(doc);
  next.spaces.push({
    id: spec.spaceId,
    name: spec.name,
    folder: spec.folder,
    tabs: [
      {
        id: spec.tabId,
        name: spec.tabName ?? "",
        root: { id: spec.tabId, type: "row", children: [terminalBlock(spec.paneId, spec.terminal)] },
      },
    ],
  });
  return next;
}

export function docAddTab(
  doc: HerdrAppDoc,
  spaceId: string,
  spec: { tabId: string; name?: string; paneId: string; terminal: string },
): HerdrAppDoc | null {
  const next = clone(doc);
  const space = next.spaces.find((s) => s.id === spaceId);
  if (!space) return null;
  space.tabs.push({
    id: spec.tabId,
    name: spec.name ?? "",
    root: { id: spec.tabId, type: "row", children: [terminalBlock(spec.paneId, spec.terminal)] },
  });
  return next;
}

export function docRenameTab(doc: HerdrAppDoc, tabId: string, name: string): HerdrAppDoc | null {
  const next = clone(doc);
  for (const s of next.spaces) {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (tab) {
      tab.name = name;
      return next;
    }
  }
  return null;
}

function splitInNode(node: HerdrAppNode, targetId: string, axis: "row" | "column", block: HerdrAppNode, containerId: string): boolean {
  if (!Array.isArray(node.children)) return false;
  const idx = node.children.findIndex((c) => c.id === targetId);
  if (idx >= 0) {
    if (node.type === axis) {
      node.children.splice(idx + 1, 0, block);
    } else {
      const target = node.children[idx];
      const size = target.size;
      if (size !== undefined) delete target.size;
      const wrapped: HerdrAppNode = { id: containerId, type: axis, children: [target, block], ...(size ? { size } : {}) };
      node.children[idx] = wrapped;
    }
    return true;
  }
  for (const c of node.children) {
    if (splitInNode(c, targetId, axis, block, containerId)) return true;
  }
  return false;
}

export function docSplitPane(
  doc: HerdrAppDoc,
  targetPaneId: string,
  direction: SplitDirection,
  spec: { containerId: string; paneId: string; terminal: string },
): HerdrAppDoc | null {
  const next = clone(doc);
  const axis = direction === "right" ? "row" : "column";
  const block = terminalBlock(spec.paneId, spec.terminal);
  for (const s of next.spaces) {
    for (const t of s.tabs) {
      if (t.root.id === targetPaneId) {
        t.root = { id: t.id, type: axis, children: [t.root, block] };
        return next;
      }
      if (splitInNode(t.root, targetPaneId, axis, block, spec.containerId)) return next;
    }
  }
  return null;
}

function removeInNode(node: HerdrAppNode, targetId: string): boolean {
  if (!Array.isArray(node.children)) return false;
  const idx = node.children.findIndex((c) => c.id === targetId);
  if (idx >= 0) {
    node.children.splice(idx, 1);
    return true;
  }
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i];
    if (removeInNode(c, targetId)) {
      if (Array.isArray(c.children) && c.children.length === 1 && (c.type === "row" || c.type === "column")) {
        const sole = c.children[0];
        if (c.size && !sole.size) sole.size = c.size;
        node.children[i] = sole;
      } else if (Array.isArray(c.children) && c.children.length === 0 && (c.type === "row" || c.type === "column")) {
        node.children.splice(i, 1);
      }
      return true;
    }
  }
  return false;
}

function countPanes(node: HerdrAppNode): number {
  if (node.type === "block") return 1;
  return Array.isArray(node.children) ? node.children.reduce((n, c) => n + countPanes(c), 0) : 0;
}

export function docRemovePane(doc: HerdrAppDoc, paneId: string): HerdrAppDoc | null {
  const next = clone(doc);
  for (let si = 0; si < next.spaces.length; si++) {
    const s = next.spaces[si];
    for (let ti = 0; ti < s.tabs.length; ti++) {
      const t = s.tabs[ti];
      const removed = t.root.id === paneId ? ((t.root = emptyRoot(t.id)), true) : removeInNode(t.root, paneId);
      if (!removed) continue;
      if (countPanes(t.root) === 0) s.tabs.splice(ti, 1);
      if (s.tabs.length === 0) next.spaces.splice(si, 1);
      return next;
    }
  }
  return null;
}

/**
 * CAS update on `herdr-app`: reads the document, applies `mutate`, writes back against its
 * version, and retries on version conflicts.
 */
export async function updateHerdrAppDoc(
  api: HcApi,
  on: string | undefined,
  mutate: (doc: HerdrAppDoc) => HerdrAppDoc | null,
  attempts = 4,
): Promise<{ doc: HerdrAppDoc; version: number; changed: boolean }> {
  for (let i = 0; i < attempts; i++) {
    const got = await api.getDoc(HERDR_APP_DOC, on);
    const current = parseHerdrAppDoc(got.value);
    const updated = mutate(current);
    if (!updated) return { doc: current, version: got.version, changed: false };
    try {
      const version = await api.setDoc(HERDR_APP_DOC, got.version, updated, on);
      return { doc: updated, version, changed: true };
    } catch (e) {
      if (e instanceof HcError && e.kind === "conflict" && i + 1 < attempts) continue;
      throw e;
    }
  }
  throw new HcError("conflict", "herdr-app layout kept changing; try again");
}
