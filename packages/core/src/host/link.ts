import { checkHcHello, decodeHcTerminal, HcError, type HcCall, type HcTerminal } from "../hc/api.ts";
import { HerdrError, subscriptions, type HerdrCall } from "../herdr/api.ts";
import { posix, quote, ShellError, type Shell } from "./shell.ts";

/**
 * Everything Moshlet does on the computer, as shell commands over SSH: herdr's API through
 * `herdr remote-api-bridge`, herdr-core's API through `hc connect`, and mosh-server for
 * terminals. Nothing of Moshlet's is installed there.
 */

export type HostBackend = "herdr" | "hc";

export interface SessionInfo {
  name: string;
  running: boolean;
  default: boolean;
}

export interface MoshEndpoint {
  port: number;
  /** mosh's base64 session key. */
  key: string;
  /** mosh-server's pid on the computer, to end it later. */
  pid: number;
}

/** What the computer has, for setup: each missing piece comes with a way to fix it. */
export interface HostCheck {
  hostname: string;
  user: string;
  home: string | null;
  /** Path of herdr, or null when it isn't installed (or not on PATH). */
  herdr: string | null;
  herdrVersion: string | null;
  /** herdr has the stdio bridge Moshlet uses (herdr 0.9 and later). */
  bridge: boolean;
  /** Path of hc (herdr-core, used by the Herdr desktop app), or null. */
  hc: string | null;
  hcVersion: string | null;
  hcGeneration: number | null;
  /** hc speaks a compatible protocol generation and exposes every method Moshlet needs. */
  hcOk: boolean;
  /** Why hc can't be used, when it's installed but incompatible or failed to answer. */
  hcError: string | null;
  /** Path of mosh-server, or null. */
  mosh: string | null;
  sessions: SessionInfo[];
}

export interface HcWatch {
  initial: { seq: number; terminals: HcTerminal[] };
  close(): void;
}

/**
 * How long a mosh-server survives without hearing from its phone (app killed, phone off). While
 * it lives, its pane keeps the phone's size on the desktop; herdr keeps the real state, so
 * reattaching is cheap.
 */
export const MOSH_IDLE_TIMEOUT_SEC = 20;

/**
 * The environment variable that picks a herdr session; "default" means none. A shell inside a
 * herdr pane also has HERDR_SOCKET_PATH, which wins over it, so that goes.
 */
const sessionEnv = (session: string): string =>
  "unset HERDR_SOCKET_PATH; " + (session === "default" ? "unset HERDR_SESSION; " : `HERDR_SESSION=${quote(session)}; export HERDR_SESSION; `);

const hcSessionEnv = (session: string): string =>
  session === "default" ? "unset HC_SESSION; " : `HC_SESSION=${quote(session)}; export HC_SESSION; `;

const NO_HERDR = "MOSHLET-NO-HERDR";
const NO_HC = "MOSHLET-NO-HC";
const NO_MOSH = "MOSHLET-NO-MOSH";
const findHerdr = `h=$(command -v herdr) || { echo ${NO_HERDR} >&2; exit 127; }; `;
const findHc = `hc=$(command -v hc) || { echo ${NO_HC} >&2; exit 127; }; `;

/** Tags this device's mosh-servers on the computer, so leftovers from a killed app can be found. */
export const safeTag = (tag: string): string => tag.replace(/[^A-Za-z0-9]/g, "").slice(0, 24);

/** An OpenSSH public key line we're willing to put in authorized_keys. */
const KEY_LINE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [A-Za-z0-9._@+-]+)?$/;

export class HostLink {
  private readonly shell: Shell;

  constructor(shell: Shell) {
    this.shell = shell;
  }

  /** herdr's sessions on the computer. */
  async sessions(): Promise<SessionInfo[]> {
    const r = await this.shell.exec(posix(`${findHerdr}exec "$h" session list --json`));
    if (r.stderr.includes(NO_HERDR)) throw new ShellError("no_herdr", "herdr isn't installed on the computer (or isn't on PATH).");
    if (r.status !== 0) throw new ShellError("herdr_failed", `couldn't list herdr sessions: ${firstLine(r.stderr) || `exit ${r.status}`}`);
    return parseSessions(r.stdout);
  }

  /** A HerdrCall bound to one session: each request is one short-lived bridge process. */
  herdr(session: string): HerdrCall {
    const command = posix(`${sessionEnv(session)}${findHerdr}exec "$h" remote-api-bridge`);
    return async (method, params) => {
      const r = await this.shell.exec(command, { stdin: JSON.stringify({ id: "1", method, params: params ?? {} }) + "\n" });
      const line = r.stdout.split("\n").find((l) => l.trim() !== "");
      if (!line) {
        if (r.stderr.includes(NO_HERDR)) throw new ShellError("no_herdr", "herdr isn't installed on the computer (or isn't on PATH).");
        if (/remote Herdr API socket/.test(r.stderr)) throw new ShellError("herdr_unavailable", `herdr session ${session} isn't running.`);
        throw new ShellError("herdr_unavailable", `herdr didn't answer: ${firstLine(r.stderr) || `exit ${r.status}`}`);
      }
      let msg: { result?: Record<string, unknown>; error?: { code?: string; message?: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        throw new HerdrError("bad_reply", `herdr's reply wasn't readable: ${line.slice(0, 80)}`);
      }
      if (msg.error) throw new HerdrError(msg.error.code ?? "error", msg.error.message ?? "herdr error");
      return msg.result ?? {};
    };
  }

  /** An HcCall bound to one hc session: each request runs one short-lived `hc connect`. */
  hc(session = "default"): HcCall {
    const command = posix(`${hcSessionEnv(session)}${findHc}exec "$hc" connect`);
    return async (method, params) => {
      const r = await this.shell.exec(command, {
        stdin: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? {} }) + "\n",
      });
      const line = r.stdout.split("\n").find((l) => l.trim() !== "");
      if (!line) {
        if (r.stderr.includes(NO_HC)) throw new ShellError("no_hc", "hc (herdr-core) isn't installed on the computer (or isn't on PATH).");
        throw new ShellError("hc_unavailable", hcFailure(r.stderr, r.status));
      }
      let msg: { result?: Record<string, unknown>; error?: { message?: string; data?: { kind?: string; hint?: string } } };
      try {
        msg = JSON.parse(line);
      } catch {
        throw new HcError("bad_reply", `herdr-core's reply wasn't readable: ${line.slice(0, 80)}`);
      }
      if (msg.error) {
        throw new HcError(msg.error.data?.kind ?? "error", msg.error.message ?? "herdr-core error", msg.error.data?.hint);
      }
      return msg.result ?? {};
    };
  }

  /**
   * Streams herdr-core events over plain `hc connect` (`events.subscribe`). Resolves with the
   * initial terminal snapshot once confirmed, then forwards every `event` and `missed` notification.
   */
  watchHc(
    session: string,
    onMessage: (msg: Record<string, unknown>) => void,
    onEnd: (reason: string) => void,
  ): Promise<HcWatch> {
    const command = posix(`${hcSessionEnv(session)}${findHc}exec "$hc" connect`);
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events.subscribe", params: {} }) + "\n";
    return new Promise((resolve, reject) => {
      let started = false;
      let ended = false;
      let handle: { close(): void } | null = null;
      const end = (reason: string, byUs = false) => {
        if (ended) return;
        ended = true;
        handle?.close();
        if (!started) reject(new ShellError("hc_unavailable", reason));
        else if (!byUs) onEnd(reason);
      };
      const onLine = (line: string) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        const err = msg.error as { message?: string; data?: { hint?: string } } | undefined;
        if (err) {
          const hint = err.data?.hint ? ` (${err.data.hint})` : "";
          return end(`subscribe failed: ${err.message ?? "error"}${hint}`);
        }
        if (!started && msg.id === 1 && typeof msg.result === "object" && msg.result !== null) {
          const res = msg.result as { seq?: unknown; terminals?: unknown };
          const seq = typeof res.seq === "number" ? res.seq : 0;
          const terminals = Array.isArray(res.terminals)
            ? res.terminals.map(decodeHcTerminal).filter((t): t is HcTerminal => t !== undefined)
            : [];
          started = true;
          resolve({ initial: { seq, terminals }, close: () => end("closed", true) });
          return;
        }
        if (started && typeof msg.method === "string") onMessage(msg);
      };
      this.shell.stream(command, request, onLine, (reason) => end(reason || "herdr-core closed the event stream")).then(
        (h) => {
          handle = h;
          if (ended) h.close();
        },
        (e: Error) => end(e.message),
      );
    });
  }

  /**
   * Streams a session's events (herdr allows agent-status subscriptions one pane each, so callers
   * pass the panes they care about). Resolves once herdr confirms, so nothing after it is missed.
   */
  watch(session: string, statusPanes: readonly string[], onEvent: (event: Record<string, unknown>) => void, onEnd: (reason: string) => void): Promise<{ close(): void }> {
    const command = posix(`${sessionEnv(session)}${findHerdr}exec "$h" remote-api-bridge`);
    const request = JSON.stringify({ id: "sub", method: "events.subscribe", params: { subscriptions: subscriptions(statusPanes) } }) + "\n";
    return new Promise((resolve, reject) => {
      let started = false;
      let ended = false;
      let handle: { close(): void } | null = null;
      const end = (reason: string, byUs = false) => {
        if (ended) return;
        ended = true;
        handle?.close();
        if (!started) reject(new ShellError("herdr_unavailable", reason));
        else if (!byUs) onEnd(reason);
      };
      const onLine = (line: string) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        const err = msg.error as { message?: string } | undefined;
        if (err) return end(`subscribe failed: ${err.message ?? "error"}`);
        if ((msg.result as { type?: string } | undefined)?.type === "subscription_started") {
          if (started) return;
          started = true;
          resolve({ close: () => end("closed", true) });
        } else if ("event" in msg && started) onEvent(msg);
      };
      this.shell.stream(command, request, onLine, (reason) => end(reason || "herdr closed the event stream")).then(
        (h) => {
          handle = h;
          if (ended) h.close();
        },
        (e: Error) => end(e.message),
      );
    });
  }

  /**
   * Starts mosh-server running `herdr terminal attach <terminalId> --takeover` (herdr allows one
   * viewer per terminal; the newest wins, which also clears out viewers a killed app left). `-s`
   * binds it to the address this SSH connection arrived on: the Tailscale address.
   */
  async startMosh(session: string, terminalId: string, tag: string): Promise<MoshEndpoint> {
    const script =
      `LANG="\${LANG:-C.UTF-8}"; export LANG MOSH_SERVER_NETWORK_TMOUT=${MOSH_IDLE_TIMEOUT_SEC}; ${sessionEnv(session)}` +
      `command -v mosh-server >/dev/null || { echo ${NO_MOSH} >&2; exit 127; }; ${findHerdr}` +
      `exec mosh-server new -s -c 256 -l LANG="$LANG" -l MOSHLET_CLIENT=${safeTag(tag)} -- "$h" terminal attach ${quote(terminalId)} --takeover`;
    const r = await this.shell.exec(posix(script), { timeoutMs: 20_000 });
    const connect = /MOSH CONNECT (\d+) (\S+)/.exec(r.stdout);
    if (!connect) {
      if (r.stderr.includes(NO_MOSH)) throw new ShellError("no_mosh", "mosh-server isn't installed on the computer.");
      if (r.stderr.includes(NO_HERDR)) throw new ShellError("no_herdr", "herdr isn't installed on the computer (or isn't on PATH).");
      throw new ShellError("mosh_failed", `mosh-server didn't start: ${r.stderr.trim().slice(0, 300) || `exit ${r.status}`}`);
    }
    const pid = Number(/detached, pid = (\d+)/.exec(r.stderr)?.[1] ?? 0);
    return { port: Number(connect[1]), key: connect[2], pid };
  }

  /**
   * Starts mosh-server running `hc attach <terminal> --history <rows>`. Unlike herdr TUI,
   * herdr-core lets several viewers share a terminal (last to type or resize sets its size), so
   * the phone and desktop app stay attached together without taking panes from each other.
   */
  async startMoshHc(session: string, terminal: string, tag: string, historyRows = 0): Promise<MoshEndpoint> {
    const rows = Math.max(0, Math.floor(historyRows));
    const script =
      `LANG="\${LANG:-C.UTF-8}"; export LANG MOSH_SERVER_NETWORK_TMOUT=${MOSH_IDLE_TIMEOUT_SEC}; ${hcSessionEnv(session)}` +
      `command -v mosh-server >/dev/null || { echo ${NO_MOSH} >&2; exit 127; }; ${findHc}` +
      `exec mosh-server new -s -c 256 -l LANG="$LANG" -l MOSHLET_CLIENT=${safeTag(tag)} -- "$hc" attach ${quote(terminal)} --history ${rows}`;
    const r = await this.shell.exec(posix(script), { timeoutMs: 20_000 });
    const connect = /MOSH CONNECT (\d+) (\S+)/.exec(r.stdout);
    if (!connect) {
      if (r.stderr.includes(NO_MOSH)) throw new ShellError("no_mosh", "mosh-server isn't installed on the computer.");
      if (r.stderr.includes(NO_HC)) throw new ShellError("no_hc", "hc (herdr-core) isn't installed on the computer (or isn't on PATH).");
      throw new ShellError("mosh_failed", `mosh-server didn't start: ${r.stderr.trim().slice(0, 300) || `exit ${r.status}`}`);
    }
    const pid = Number(/detached, pid = (\d+)/.exec(r.stderr)?.[1] ?? 0);
    return { port: Number(connect[1]), key: connect[2], pid };
  }

  /**
   * Ends one of this device's mosh-servers; herdr then gives its pane back its desktop size. With
   * a phone connected, mosh-server takes the first signal as "shut down politely" and waits for an
   * acknowledgement; a second makes it quit, and SIGKILL is the last resort. Runs in the
   * background on the computer, and only ever signals a process that is still that mosh-server.
   */
  async stopMosh(pid: number, tag: string): Promise<void> {
    if (!(pid > 0)) return;
    const script =
      `p=${pid}; alive() { ps -p $p -o args= 2>/dev/null | grep -q "mosh-server.*MOSHLET_CLIENT=${safeTag(tag)} "; }; ` +
      `alive || exit 0; ( kill $p; sleep 0.3; alive && kill $p; sleep 1.7; alive && kill -9 $p ) </dev/null >/dev/null 2>&1 &`;
    await this.shell.exec(posix(script));
  }

  /** Ends every mosh-server this device left behind (app killed, phone gone). Returns how many processes it signalled. */
  async endMoshSessions(tag: string): Promise<number> {
    // "[m]osh" keeps the pattern from matching this command's own shell.
    const pattern = quote(`[m]osh-server new .*MOSHLET_CLIENT=${safeTag(tag)} `);
    const r = await this.shell.exec(posix(`n=$(pgrep -f ${pattern} | wc -l); pkill -f ${pattern}; echo $n`));
    return Number(r.stdout.trim()) || 0;
  }

  /** What's installed and running, for setup (both herdr TUI and herdr-core / hc). */
  async check(): Promise<HostCheck> {
    const helloReq = quote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } }));
    const script =
      `echo "host=$(uname -n)"; echo "user=$(id -un)"; echo "home=$HOME"; ` +
      `m=$(command -v mosh-server) && echo "mosh=$m"; ` +
      `if hc=$(command -v hc); then echo "hc=$hc"; echo "hcVersion=$("$hc" --version 2>/dev/null)"; ` +
      `hh=$(echo ${helloReq} | "$hc" connect 2>/dev/null | head -n 1); echo "hcHello=$hh"; fi; ` +
      `if h=$(command -v herdr); then echo "herdr=$h"; echo "herdrVersion=$("$h" --version 2>/dev/null)"; ` +
      `b=$("$h" remote-api-bridge --check 2>/dev/null) && echo "bridge=$b"; printf "sessions="; "$h" session list --json 2>/dev/null; fi; true`;
    const r = await this.shell.exec(posix(script));
    const lines = r.stdout.split("\n");
    const value = (k: string): string | null => {
      const l = lines.find((x) => x.startsWith(`${k}=`));
      return l === undefined ? null : l.slice(k.length + 1).trim();
    };
    const sessionsAt = r.stdout.indexOf("sessions=");
    let sessions: SessionInfo[] = [];
    if (sessionsAt >= 0) {
      try {
        sessions = parseSessions(r.stdout.slice(sessionsAt + "sessions=".length));
      } catch {
        // herdr is there but couldn't list sessions; shown as "no sessions".
      }
    }
    const hc = value("hc");
    const hcVersion = value("hcVersion")?.replace(/^hc\s+/, "") || null;
    const hcHelloRaw = value("hcHello");
    let hcGeneration: number | null = null;
    let hcOk = false;
    let hcError: string | null = null;
    if (hc) {
      if (!hcHelloRaw) {
        hcError = "hc didn't answer hello";
      } else {
        try {
          const parsed = JSON.parse(hcHelloRaw) as { result?: unknown; error?: { message?: string; data?: { hint?: string } } };
          if (parsed.error) {
            hcError = parsed.error.data?.hint ? `${parsed.error.message ?? "hc error"} (${parsed.error.data.hint})` : (parsed.error.message ?? "hc error");
          } else {
            const compat = checkHcHello(parsed.result);
            if (compat.ok) {
              hcOk = true;
              hcGeneration = compat.hello.generation;
            } else {
              hcError = compat.message;
            }
          }
        } catch {
          hcError = "hc's hello reply wasn't readable";
        }
      }
    }
    return {
      hostname: value("host") ?? "",
      user: value("user") ?? "",
      home: value("home"),
      herdr: value("herdr"),
      herdrVersion: value("herdrVersion")?.replace(/^herdr\s+/, "") || null,
      bridge: !!value("bridge"),
      hc,
      hcVersion,
      hcGeneration,
      hcOk,
      hcError,
      mosh: value("mosh"),
      sessions,
    };
  }

  /** Adds this phone's public key to ~/.ssh/authorized_keys, once (as ssh-copy-id would), restricted (see authorizedKeyLine). */
  async installKey(publicKeyLine: string): Promise<void> {
    const k = quote(authorizedKeyLine(publicKeyLine));
    const f = `"$HOME/.ssh/authorized_keys"`;
    const script =
      `umask 077; mkdir -p "$HOME/.ssh" && touch ${f} && { grep -qxF ${k} ${f} || { ` +
      // Don't glue the key onto a last line that has no newline.
      `if [ -s ${f} ] && [ -n "$(tail -c 1 ${f})" ]; then echo >> ${f}; fi; echo ${k} >> ${f}; }; }`;
    const r = await this.shell.exec(posix(script));
    if (r.status !== 0) throw new ShellError("install_failed", `Couldn't add the key: ${firstLine(r.stderr) || `exit ${r.status}`}`);
  }
}

/**
 * The authorized_keys line for this phone's public key. `restrict` turns off port, agent and X11
 * forwarding and terminal (pty) allocation, none of which Moshlet uses (it runs commands, and
 * mosh-server makes its own terminal), so a stolen key couldn't reach the computer's network.
 */
export function authorizedKeyLine(publicKeyLine: string): string {
  const line = publicKeyLine.trim();
  if (!KEY_LINE.test(line)) throw new Error("that doesn't look like this app's public key");
  return `restrict ${line}`;
}

function parseSessions(json: string): SessionInfo[] {
  let parsed: { sessions?: unknown };
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ShellError("herdr_failed", "herdr's session list wasn't readable");
  }
  const list = Array.isArray(parsed?.sessions) ? (parsed.sessions as { name?: unknown; running?: unknown; default?: unknown }[]) : [];
  return list.filter((s) => typeof s?.name === "string").map((s) => ({ name: s.name as string, running: !!s.running, default: !!s.default }));
}

const firstLine = (s: string): string => s.trim().split("\n")[0] ?? "";

function hcFailure(stderr: string, status: number | null): string {
  const trimmed = stderr.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: string; data?: { hint?: string }; hint?: string } };
      const msg = parsed.error?.message;
      const hint = parsed.error?.data?.hint ?? parsed.error?.hint;
      if (msg) return hint ? `${msg} (${hint})` : msg;
    } catch {
      // plain stderr text
    }
    return firstLine(trimmed);
  }
  return `herdr-core didn't answer (exit ${status})`;
}
