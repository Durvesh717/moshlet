/**
 * Typed client for herdr-core (`hc`): JSON-RPC 2.0, one message per line over `hc connect`
 * (plain mode). Mirrors `herdr/api.ts` for the Herdr desktop app's runtime.
 */

export type HcCall = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Protocol generation Moshlet speaks. */
export const HC_GENERATION = 1;

/** Core methods Moshlet relies on; a core lacking any of these can't serve it. */
export const HC_REQUIRED_METHODS = [
  "terminal.run",
  "terminal.list",
  "terminal.kill",
  "terminal.label",
  "terminal.read",
  "terminal.send",
  "terminal.keys",
  "doc.get",
  "doc.set",
  "events.subscribe",
] as const;

export class HcError extends Error {
  readonly kind: string;
  readonly hint?: string;

  constructor(kind: string, message: string, hint?: string) {
    super(hint ? `${message} (${hint})` : message);
    this.kind = kind;
    this.hint = hint;
  }
}

export interface HcCoreInfo {
  id: string;
  name: string;
}

export interface HcHello {
  generation: number;
  version: string;
  core: HcCoreInfo;
  framed: boolean;
  methods: string[];
  features: string[];
}

export type HcCompatibility =
  | { ok: true; hello: HcHello }
  | { ok: false; reason: "too_old" | "newer" | "missing_methods"; message: string; missing?: string[] };

export interface HcStatus {
  state: string;
  app?: string;
  kind?: string | null;
  msg?: string;
  progress?: number | null;
  title?: string;
}

export interface HcForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

export interface HcTerminal {
  address: string;
  name?: string | null;
  parent?: string | null;
  argv: string[];
  cwd: string;
  state: string;
  cols: number;
  rows: number;
  title: string;
  labels: Record<string, string>;
  status?: HcStatus | null;
  status_ms?: number | null;
  reported?: boolean;
  turn: number;
  template?: string | null;
  foreground?: HcForeground | null;
  keep?: boolean;
  created_ms?: number;
  pid?: number | null;
}

export interface HcMachine {
  name: string;
  host: string;
  id: string;
  target: string;
  version: string;
  connected?: boolean;
  temporary?: boolean;
  session?: string | null;
}

export interface HcReadResult {
  text: string;
  complete: boolean;
  how: string;
  why?: string | null;
}

export interface HcDocResult {
  value: unknown;
  version: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function decodeHcHello(raw: unknown): HcHello {
  const o = isObj(raw) ? raw : {};
  const core = isObj(o.core) ? o.core : {};
  return {
    generation: num(o.generation),
    version: str(o.version),
    core: { id: str(core.id), name: str(core.name) },
    framed: o.framed === true,
    methods: Array.isArray(o.methods) ? o.methods.filter((m): m is string => typeof m === "string") : [],
    features: Array.isArray(o.features) ? o.features.filter((f): f is string => typeof f === "string") : [],
  };
}

/** Checks whether a core's `hello` reply can serve Moshlet. */
export function checkHcHello(raw: unknown): HcCompatibility {
  const hello = decodeHcHello(raw);
  if (hello.generation > HC_GENERATION) {
    return {
      ok: false,
      reason: "newer",
      message: `herdr-core speaks protocol generation ${hello.generation}, which needs a newer Moshlet.`,
    };
  }
  if (hello.generation < HC_GENERATION) {
    return {
      ok: false,
      reason: "too_old",
      message: `herdr-core ${hello.version || "installed"} is too old for Moshlet; update hc on the computer.`,
    };
  }
  const missing = HC_REQUIRED_METHODS.filter((m) => !hello.methods.includes(m));
  if (missing.length > 0) {
    return {
      ok: false,
      reason: "missing_methods",
      message: `herdr-core ${hello.version || "installed"} is missing required methods (${missing.join(", ")}); update hc.`,
      missing,
    };
  }
  return { ok: true, hello };
}

export function decodeHcTerminal(raw: unknown): HcTerminal | undefined {
  if (!isObj(raw) || typeof raw.address !== "string" || !raw.address) return undefined;
  const labels: Record<string, string> = {};
  if (isObj(raw.labels)) {
    for (const [k, v] of Object.entries(raw.labels)) if (typeof v === "string") labels[k] = v;
  }
  let status: HcStatus | null = null;
  if (isObj(raw.status) && typeof raw.status.state === "string") {
    status = {
      state: raw.status.state,
      app: typeof raw.status.app === "string" ? raw.status.app : undefined,
      kind: typeof raw.status.kind === "string" ? raw.status.kind : null,
      msg: typeof raw.status.msg === "string" ? raw.status.msg : undefined,
      progress: typeof raw.status.progress === "number" ? raw.status.progress : null,
      title: typeof raw.status.title === "string" ? raw.status.title : undefined,
    };
  }
  let foreground: HcForeground | null = null;
  if (isObj(raw.foreground) && typeof raw.foreground.name === "string") {
    foreground = {
      pid: num(raw.foreground.pid),
      name: raw.foreground.name,
      argv: Array.isArray(raw.foreground.argv) ? raw.foreground.argv.filter((a): a is string => typeof a === "string") : [],
      cwd: str(raw.foreground.cwd),
    };
  }
  return {
    address: raw.address,
    name: typeof raw.name === "string" ? raw.name : null,
    parent: typeof raw.parent === "string" ? raw.parent : null,
    argv: Array.isArray(raw.argv) ? raw.argv.filter((a): a is string => typeof a === "string") : [],
    cwd: str(raw.cwd),
    state: str(raw.state) || "live",
    cols: num(raw.cols),
    rows: num(raw.rows),
    title: str(raw.title),
    labels,
    status,
    status_ms: typeof raw.status_ms === "number" ? raw.status_ms : null,
    reported: raw.reported === true,
    turn: num(raw.turn),
    template: typeof raw.template === "string" ? raw.template : null,
    foreground,
    keep: raw.keep === true,
    created_ms: typeof raw.created_ms === "number" ? raw.created_ms : undefined,
    pid: typeof raw.pid === "number" ? raw.pid : null,
  };
}

export function decodeHcMachine(raw: unknown): HcMachine | undefined {
  if (!isObj(raw) || typeof raw.name !== "string" || !raw.name) return undefined;
  return {
    name: raw.name,
    host: str(raw.host),
    id: str(raw.id),
    target: str(raw.target),
    version: str(raw.version),
    connected: typeof raw.connected === "boolean" ? raw.connected : undefined,
    temporary: raw.temporary === true,
    session: typeof raw.session === "string" ? raw.session : null,
  };
}

/** Normalizes a Moshlet/herdr logical key name to what `hc`'s `terminal.keys` accepts. */
export function toHcKey(key: string): string {
  if (key === " ") return "space";
  return key;
}

export interface HcRunOptions {
  argv?: string[];
  line?: string;
  cwd?: string;
  labels?: Record<string, string>;
  on?: string;
  keep?: boolean;
  size?: { cols: number; rows: number };
}

/** Typed wrappers over herdr-core's JSON-RPC 2.0 API. */
export class HcApi {
  private readonly call: HcCall;

  constructor(call: HcCall) {
    this.call = call;
  }

  async hello(): Promise<HcHello> {
    return decodeHcHello(await this.call("hello", { generation: HC_GENERATION }));
  }

  async listTerminals(all = false): Promise<{ terminals: HcTerminal[]; machines: string[] }> {
    const r = await this.call("terminal.list", all ? { all: true } : {});
    const terminals = Array.isArray(r.terminals)
      ? r.terminals.map(decodeHcTerminal).filter((t): t is HcTerminal => t !== undefined)
      : [];
    const machines = Array.isArray(r.machines) ? r.machines.filter((m): m is string => typeof m === "string") : [];
    return { terminals, machines };
  }

  async listMachines(): Promise<HcMachine[]> {
    const r = await this.call("machine.list", {});
    return Array.isArray(r.machines)
      ? r.machines.map(decodeHcMachine).filter((m): m is HcMachine => m !== undefined)
      : [];
  }

  async readTerminal(terminal: string, lines = 0): Promise<HcReadResult> {
    const r = await this.call("terminal.read", { terminal, ...(lines > 0 ? { lines } : {}) });
    return {
      text: str(r.text),
      complete: r.complete === true,
      how: str(r.how) || "screen",
      why: typeof r.why === "string" ? r.why : null,
    };
  }

  /** Pastes text and submits with Enter. `force` allows answering even while blocked. */
  async sendText(terminal: string, text: string, opts: { force?: boolean } = {}): Promise<void> {
    await this.call("terminal.send", { terminal, text, ...(opts.force ? { force: true } : {}) });
  }

  async sendKeys(terminal: string, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.call("terminal.keys", { terminal, keys: keys.map(toHcKey) });
  }

  async runTerminal(opts: HcRunOptions = {}): Promise<HcTerminal> {
    const params: Record<string, unknown> = {
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "herdr" },
      keep: opts.keep ?? true,
    };
    if (opts.argv && opts.argv.length > 0) params.argv = opts.argv;
    if (opts.line) params.line = opts.line;
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.labels) params.labels = opts.labels;
    if (opts.on) params.on = opts.on;
    if (opts.size) params.size = opts.size;
    const t = decodeHcTerminal(await this.call("terminal.run", params));
    if (!t) throw new HcError("bad_reply", "herdr-core started the terminal but didn't return its address");
    return t;
  }

  async killTerminal(terminal: string): Promise<void> {
    await this.call("terminal.kill", { terminal });
  }

  async labelTerminal(terminal: string, labels: Record<string, string>): Promise<HcTerminal | undefined> {
    return decodeHcTerminal(await this.call("terminal.label", { terminal, labels }));
  }

  async getDoc(name: string, on?: string): Promise<HcDocResult> {
    const r = await this.call("doc.get", { name, ...(on ? { on } : {}) });
    return { value: r.value ?? null, version: num(r.version) };
  }

  async setDoc(name: string, version: number, value: unknown, on?: string): Promise<number> {
    const r = await this.call("doc.set", { name, version, value, ...(on ? { on } : {}) });
    return num(r.version);
  }
}
