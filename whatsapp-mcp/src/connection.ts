/**
 * Life of the WhatsApp connection: open, reconnect, and what to do when it can't.
 *
 * The bridge process must stay up whatever WhatsApp answers. It used to exit when
 * the session was logged out; Docker then restarted it in a loop, so the admin page
 * could reach neither the reason nor a new QR code.
 */
import { DisconnectReason, type WASocket } from "baileys";

export type State =
  | "starting" | "waiting_for_qr" | "connected" | "reconnecting"
  // Stopped until the user acts on the admin page:
  | "logged_out" | "replaced" | "forbidden" | "qr_expired";

export interface Status {
  state: State;
  since: string;
  me?: string;
  qr?: string;
  /** Why the last connection ended, kept while reconnecting. */
  last_error?: string;
}

export interface ConnectionOptions {
  /** Open the saved session (or a blank one) and a socket on it. `close` releases the session file. */
  open: () => Promise<{ sock: WASocket; close: () => void }>;
  /** Set the saved session aside, so the next `open` starts blank. */
  archiveSession: () => Promise<void>;
  onOpen?: (sock: WASocket) => void | Promise<void>;
  onQr?: (qr: string) => void;
  log?: (...a: unknown[]) => void;
  minDelayMs?: number;
  maxDelayMs?: number;
}

const STOPPED: Partial<Record<number, State>> = {
  [DisconnectReason.loggedOut]: "logged_out",
  [DisconnectReason.connectionReplaced]: "replaced",
  [DisconnectReason.forbidden]: "forbidden",
};

export function createConnection(o: ConnectionOptions) {
  const minDelay = o.minDelayMs ?? 3000;
  const maxDelay = o.maxDelayMs ?? 60_000;
  let status: Status = { state: "starting", since: new Date().toISOString() };
  let current: { sock: WASocket; close: () => void } | null = null;
  let timer: NodeJS.Timeout | undefined;
  let run = 0; // events of an older socket are ignored
  let failures = 0;
  let stopped = false;
  let relinking = false;

  const set = (state: State, extra: Partial<Status> = {}) => (status = { state, since: new Date().toISOString(), ...extra });

  /** Drop the current socket and release the session file. */
  function drop() {
    run++;
    clearTimeout(timer);
    const c = current;
    current = null;
    if (!c) return;
    try {
      void Promise.resolve(c.sock.end(undefined)).catch(() => undefined);
    } catch {}
    try {
      c.close();
    } catch {}
  }

  function retry(reason: string, immediately = false) {
    if (stopped) return;
    set("reconnecting", { last_error: reason });
    const delay = immediately ? 0 : Math.min(minDelay * 2 ** failures++, maxDelay);
    o.log?.(`Connection closed (${reason}), reconnecting in ${Math.round(delay / 1000)} s...`);
    clearTimeout(timer);
    timer = setTimeout(() => void start(), delay);
  }

  async function start(): Promise<void> {
    drop();
    if (stopped) return;
    const mine = run;
    let opened;
    try {
      opened = await o.open();
    } catch (e: any) {
      if (mine === run) retry(`could not start: ${e?.message ?? e}`);
      return;
    }
    if (mine !== run || stopped) {
      try {
        void Promise.resolve(opened.sock.end(undefined)).catch(() => undefined);
        opened.close();
      } catch {}
      return;
    }
    current = opened;
    const { sock } = opened;
    let qrShown = false;
    sock.ev.on("connection.update", (u) => {
      if (mine !== run) return;
      if (u.qr) {
        qrShown = true;
        set("waiting_for_qr", { qr: u.qr });
        o.onQr?.(u.qr);
      }
      if (u.connection === "open") {
        failures = 0;
        set("connected", { me: sock.user?.id });
        o.log?.(`Connected as ${sock.user?.name ?? ""} (${sock.user?.id})`);
        Promise.resolve(o.onOpen?.(sock)).catch((e) => o.log?.("After connecting:", e?.message ?? e));
      }
      if (u.connection === "close") {
        const err = u.lastDisconnect?.error as any;
        const code: number | undefined = err?.output?.statusCode;
        const reason = `${code ?? "unknown"}${err?.message ? `: ${err.message}` : ""}`;
        const final = code === undefined ? undefined : STOPPED[code];
        if (final || (qrShown && code === DisconnectReason.timedOut)) {
          drop();
          set(final ?? "qr_expired", { last_error: reason });
          o.log?.(`WhatsApp stopped (${status.state}, ${reason}). Waiting for an action on the admin page.`);
          return;
        }
        retry(reason, code === DisconnectReason.restartRequired);
      }
    });
  }

  return {
    start,
    status: () => status,
    socket: () => current?.sock ?? null,
    /** Unexpected error outside a connection event: note it, and reconnect if asked. */
    failed(reason: string, reconnect: boolean) {
      if (reconnect && !(status.state in { logged_out: 1, replaced: 1, forbidden: 1, qr_expired: 1 })) retry(reason);
      else status = { ...status, last_error: reason };
    },
    /** Try again with the saved session. */
    async reconnect() {
      if (status.state === "connected") throw new Error("already linked");
      failures = 0;
      set("starting");
      await start();
    },
    /** Forget the saved session and ask for a new QR code. Messages are kept. */
    async relink() {
      if (status.state === "connected") throw new Error("already linked");
      if (relinking) return;
      relinking = true;
      try {
        drop();
        failures = 0;
        set("starting");
        await o.archiveSession();
        await start();
      } catch (e: any) {
        retry(`could not reset the session: ${e?.message ?? e}`);
        throw e;
      } finally {
        relinking = false;
      }
    },
    stop() {
      stopped = true;
      drop();
    },
  };
}
