import type { HostBackend } from "@moshlet/core";
import * as SecureStore from "expo-secure-store";

/** A computer running herdr (TUI or desktop app / herdr-core) that this device signs in to over SSH. */
export interface Host {
  id: string;
  name: string;
  /** Tailscale name or address. */
  address: string;
  port: number;
  user: string;
  /** The computer's SSH host key as first seen ("SHA256:..."), and its type: a different key is refused. */
  hostKey: string;
  keyType: string;
  /** Which herdr runtime on this computer Moshlet connects to; defaults to "herdr" (TUI) for older entries. */
  backend?: HostBackend;
  /** herdr or hc session last used on this host. */
  session: string;
  /** Pane last open, per session. */
  lastPane: Record<string, string>;
  addedAt: number;
  lastUsedAt?: number;
}

export const hostBackend = (h: Pick<Host, "backend">): HostBackend => (h.backend === "hc" ? "hc" : "herdr");

export const hostSessionLabel = (h: Pick<Host, "backend" | "session">): string =>
  hostBackend(h) === "hc" ? (h.session === "default" ? "herdr app" : `herdr app · ${h.session}`) : h.session;

const LIST_KEY = "moshlet.hosts";

export async function loadHosts(): Promise<Host[]> {
  try {
    const raw = await SecureStore.getItemAsync(LIST_KEY);
    // Entries without a user predate SSH sign-in; they need setting up again.
    return raw ? (JSON.parse(raw) as Host[]).filter((h) => typeof h.user === "string" && typeof h.hostKey === "string") : [];
  } catch {
    return [];
  }
}

export async function saveHosts(hosts: Host[]): Promise<void> {
  await SecureStore.setItemAsync(LIST_KEY, JSON.stringify(hosts));
}

export const newHostId = (): string => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/** "user@name" plus the port when it isn't 22. */
export const hostLabel = (h: Pick<Host, "address" | "port" | "user">): string => `${h.user}@${h.address}${h.port === 22 ? "" : `:${h.port}`}`;
