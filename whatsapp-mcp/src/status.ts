/**
 * WhatsApp statuses ("stories"): who may see them, publishing, deleting.
 *
 * WhatsApp does not apply the status privacy setting for linked devices: the
 * sender encrypts the status for an explicit list of people. So before every
 * status we read the account's current setting and address book from WhatsApp
 * and build that list ourselves. When anything is missing or not understood we
 * refuse to publish: a status must never reach someone the user has excluded.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  decodePatches,
  decodeSyncdSnapshot,
  extractSyncdPatches,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  jidNormalizedUser,
  newLTHashState,
  proto,
  S_WHATSAPP_NET,
  type ChatMutation,
  type WASocket,
} from "baileys";

export const STATUS_JID = "status@broadcast";
const STATUS_TTL_S = 24 * 3600;

// ---------- privacy setting ----------
export type PrivacyMode = "contacts" | "blacklist" | "whitelist";
export interface StatusPrivacy { mode: PrivacyMode; list: string[] }

const MODES: Record<string, PrivacyMode> = { contacts: "contacts", blacklist: "blacklist", whitelist: "whitelist" };

/** Parse the reply to the status privacy query. Throws on anything not understood. */
export function parseStatusPrivacy(reply: any): StatusPrivacy {
  const node = getBinaryNodeChild(reply, "privacy");
  if (!node) throw new Error("WhatsApp did not return the status privacy setting. Nothing was published.");
  const lists = getBinaryNodeChildren(node, "list");
  // Setting never touched on this account: WhatsApp's default is "My contacts".
  if (!lists.length && !(Array.isArray(node.content) && node.content.length)) return { mode: "contacts", list: [] };
  const active = lists.length === 1 ? lists[0] : lists.find((l) => l.attrs.default === "true");
  const mode = active && MODES[active.attrs.type];
  if (!active || !mode)
    throw new Error(
      `Status privacy setting not supported (${lists.map((l) => l.attrs.type).join(", ") || "unknown"}). ` +
        "Nothing was published. On the phone, choose My contacts, My contacts except... or Only share with... for statuses."
    );
  const users = getBinaryNodeChildren(active, "user");
  const list = users.map((u) => u.attrs.jid).filter(Boolean).map((j) => jidNormalizedUser(j));
  if (list.length !== users.length) throw new Error("Unreadable entry in the status privacy list. Nothing was published.");
  return { mode, list };
}

export async function fetchStatusPrivacy(sock: Pick<WASocket, "query">): Promise<StatusPrivacy> {
  let reply;
  try {
    reply = await sock.query({
      tag: "iq",
      attrs: { xmlns: "status", to: S_WHATSAPP_NET, type: "get" },
      content: [{ tag: "privacy", attrs: {} }],
    });
  } catch (e: any) {
    if (Number(e?.data) === 404) return { mode: "contacts", list: [] }; // never set
    throw new Error(`Could not read the status privacy setting (${e?.message ?? e}). Nothing was published.`);
  }
  return parseStatusPrivacy(reply);
}

// ---------- address book ----------
export interface SavedContact { pn?: string; lid?: string }

const isPn = (j?: string | null): j is string => !!j && j.endsWith("@s.whatsapp.net");
const isLid = (j?: string | null): j is string => !!j && j.endsWith("@lid");

/** Contacts really saved on the phone, from decoded app-state mutations (deleted ones left out). */
export function savedContacts(mutations: Iterable<ChatMutation>): SavedContact[] {
  const out: SavedContact[] = [];
  for (const m of mutations) {
    if (m.operation === proto.SyncdMutation.SyncdOperation.REMOVE) continue;
    const v = m.syncAction.value;
    const id = m.index[1];
    const c = v?.contactAction;
    const l = v?.lidContactAction;
    if (c && (c.fullName || c.firstName))
      out.push({ pn: isPn(id) ? id : isPn(c.pnJid) ? c.pnJid : undefined, lid: isLid(id) ? id : isLid(c.lidJid) ? c.lidJid : undefined });
    else if (l && (l.fullName || l.firstName) && isLid(id)) out.push({ lid: id });
  }
  return out.filter((c) => c.pn || c.lid);
}

/**
 * Read the whole address book from WhatsApp. The local `contacts` table can't be
 * used: it also names people who are not saved, and never forgets a deleted contact.
 * Read-only: Baileys' own sync position is not touched.
 */
export async function fetchAddressBook(sock: Pick<WASocket, "query" | "authState" | "getMediaHost">): Promise<SavedContact[]> {
  const name = "critical_unblock_low" as const;
  const getKey = async (id: string) => (await sock.authState.keys.get("app-state-sync-key", [id]))[id];
  const all = new Map<string, ChatMutation>();
  let state = newLTHashState();
  try {
    for (let page = 0; ; page++) {
      if (page >= 50) throw new Error("too many pages");
      const reply = await sock.query({
        tag: "iq",
        attrs: { to: S_WHATSAPP_NET, xmlns: "w:sync:app:state", type: "set" },
        content: [
          { tag: "sync", attrs: {}, content: [{ tag: "collection", attrs: { name, version: String(state.version), return_snapshot: String(!state.version) } }] },
        ],
      });
      const answer = getBinaryNodeChild(getBinaryNodeChild(reply, "sync"), "collection");
      if (!answer || answer.attrs.type === "error") throw new Error("request refused");
      const { [name]: data } = await extractSyncdPatches(reply, {}, sock.getMediaHost());
      const before = state.version;
      if (data.snapshot) {
        const r = await decodeSyncdSnapshot(name, data.snapshot, getKey, undefined, true);
        state = r.state;
        all.clear();
        for (const m of Object.values(r.mutationMap)) all.set(m.index.join("\u0000"), m);
      }
      if (data.patches.length) {
        const r = await decodePatches(name, data.patches, state, getKey, {}, undefined, undefined, true, sock.getMediaHost());
        state = r.state;
        for (const m of Object.values(r.mutationMap)) all.set(m.index.join("\u0000"), m);
      }
      if (!data.hasMorePatches) break;
      if (state.version <= before) throw new Error("sync did not advance");
    }
  } catch (e: any) {
    throw new Error(`Could not read the WhatsApp address book (${e?.message ?? e}). Nothing was published.`);
  }
  return savedContacts(all.values());
}

// ---------- audience ----------
type Mapping = { pn: string; lid: string };
export interface IdResolver {
  getLIDsForPNs(pns: string[]): Promise<Mapping[] | null>;
  getPNsForLIDs(lids: string[]): Promise<Mapping[] | null>;
}

export interface Audience { mode: PrivacyMode; listed: number; recipients: string[] }

/** Find both ids (phone number and LID) of a few people, in one batch. Privacy lists may use either. */
async function identify(jids: string[], r: IdResolver): Promise<SavedContact[]> {
  const pns = jids.filter(isPn);
  const lids = jids.filter(isLid);
  if (pns.length + lids.length !== jids.length) throw new Error("Unknown kind of id in a WhatsApp privacy list. Nothing was published.");
  const pairs = [
    ...((pns.length && (await r.getLIDsForPNs(pns))) || []),
    ...((lids.length && (await r.getPNsForLIDs(lids))) || []),
  ].map((m) => ({ pn: jidNormalizedUser(m.pn), lid: jidNormalizedUser(m.lid) }));
  return jids.map((j) => pairs.find((m) => m.pn === j || m.lid === j) ?? (isLid(j) ? { lid: j } : { pn: j }));
}

export async function buildAudience(o: {
  privacy: StatusPrivacy;
  addressBook: () => Promise<SavedContact[]>;
  blocked: string[];
  me: SavedContact;
  resolver: IdResolver;
}): Promise<Audience> {
  const { privacy, resolver } = o;
  const listed = await identify(privacy.list, resolver);
  const removed = new Set<string>();
  const remove = (c: SavedContact) => [c.pn, c.lid].forEach((j) => j && removed.add(j));

  let people = listed;
  if (privacy.mode !== "whitelist") {
    people = await o.addressBook();
    if (!people.length) throw new Error("WhatsApp returned an empty address book, so the audience can't be worked out. Nothing was published.");
  }
  if (privacy.mode === "blacklist") {
    for (const c of listed) {
      const match = people.find((p) => (c.pn && p.pn === c.pn) || (c.lid && p.lid === c.lid));
      const full = { pn: c.pn ?? match?.pn, lid: c.lid ?? match?.lid };
      // Known by one id only: any contact saved without that id could be this excluded person.
      if ((!full.pn && people.some((p) => !p.lid)) || (!full.lid && people.some((p) => !p.pn)))
        throw new Error("One excluded person could not be identified, so they might still receive the status. Nothing was published.");
      remove(full);
    }
  }
  (await identify(o.blocked.map((j) => jidNormalizedUser(j)), resolver)).forEach(remove);
  remove(o.me);

  const recipients: string[] = [];
  for (const c of people) {
    const ids = [c.pn, c.lid].filter((j): j is string => !!j);
    if (!ids.length || ids.some((j) => removed.has(j))) continue;
    remove(c); // never list the same person twice
    recipients.push(ids[0]);
  }
  return { mode: privacy.mode, listed: privacy.list.length, recipients };
}

// ---------- publishing ----------
export interface StatusContent {
  text?: string;
  media?: { kind: "image" | "video"; data: Buffer; mimetype: string };
  background?: string;
  font?: number;
}

export interface StatusPublisherOptions {
  db: DatabaseSync;
  /** The live socket. Throws when WhatsApp is not connected. */
  socket: () => WASocket;
  /** Runs the send in the shared, spaced-out send queue. */
  enqueue: <T>(job: () => Promise<T>) => Promise<T>;
  dailyLimit: number;
  addressBook?: (sock: WASocket) => Promise<SavedContact[]>;
  now?: () => number;
}

export function createStatusPublisher(o: StatusPublisherOptions) {
  const { db } = o;
  const now = o.now ?? Date.now;
  const seconds = () => Math.floor(now() / 1000);
  db.exec(`CREATE TABLE IF NOT EXISTS statuses (
    id TEXT PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL, text TEXT,
    mode TEXT NOT NULL, recipients TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`);
  let busy = false;

  async function audience(): Promise<Audience> {
    const s = o.socket();
    const privacy = await fetchStatusPrivacy(s);
    const blocked = ((await s.fetchBlocklist()) ?? []).filter((j): j is string => !!j);
    const me = s.user!;
    return buildAudience({
      privacy,
      blocked,
      addressBook: () => (o.addressBook ?? fetchAddressBook)(s),
      me: { pn: jidNormalizedUser(me.id), lid: me.lid ? jidNormalizedUser(me.lid) : undefined },
      resolver: s.signalRepository.lidMapping,
    });
  }

  const active = () =>
    db.prepare(`SELECT id, ts, type, text FROM statuses WHERE deleted = 0 AND ts > ? ORDER BY ts DESC`).all(seconds() - STATUS_TTL_S) as unknown as {
      id: string; ts: number; type: string; text: string | null;
    }[];

  function checkLimit() {
    const midnight = new Date(now());
    midnight.setHours(0, 0, 0, 0);
    const { n } = db.prepare(`SELECT count(*) AS n FROM statuses WHERE ts >= ?`).get(Math.floor(midnight.getTime() / 1000)) as any;
    if (n >= o.dailyLimit)
      throw new Error(`Daily safety limit reached (${o.dailyLimit} statuses published through Claude today). Set WHATSAPP_STATUS_DAILY_LIMIT to change it.`);
  }

  async function publish(c: StatusContent) {
    if (!c.text && !c.media) throw new Error("Nothing to publish.");
    if (busy) throw new Error("A status is already being published. Check the published statuses before trying again.");
    busy = true;
    try {
      checkLimit();
      return await o.enqueue(async () => {
        // Read as late as possible: the setting may have changed on the phone.
        const a = await audience();
        if (!a.recipients.length) throw new Error("Nobody can see this status with the current privacy setting. Nothing was published.");
        const s = o.socket();
        const content: any = c.media
          ? { [c.media.kind]: c.media.data, mimetype: c.media.mimetype, caption: c.text }
          : { text: c.text };
        const sent = await s.sendMessage(STATUS_JID, content, {
          // Own account included, so the status shows up under "My status" on the phone.
          statusJidList: [...a.recipients, jidNormalizedUser(s.user!.id)],
          ...(c.media ? {} : { backgroundColor: c.background ?? "#2F5BFF", font: c.font ?? 0 }),
        });
        if (!sent?.key.id) throw new Error("WhatsApp did not confirm the status. Check it on the phone before trying again.");
        db.prepare(`INSERT INTO statuses (id, ts, type, text, mode, recipients) VALUES (?, ?, ?, ?, ?, ?)`).run(
          sent.key.id, seconds(), c.media?.kind ?? "text", c.text ?? null, a.mode, JSON.stringify(a.recipients)
        );
        return { id: sent.key.id, mode: a.mode, listed: a.listed, count: a.recipients.length };
      });
    } finally {
      busy = false;
    }
  }

  async function remove(id: string) {
    const row = db.prepare(`SELECT recipients, deleted FROM statuses WHERE id = ?`).get(id) as any;
    if (!row) throw new Error(`No status with id ${id} was published through Claude.`);
    if (row.deleted) throw new Error("This status is already deleted.");
    return o.enqueue(async () => {
      const s = o.socket();
      const me = jidNormalizedUser(s.user!.id);
      // Sent to the people who received it, even if the privacy setting changed since.
      await s.sendMessage(
        STATUS_JID,
        { delete: { remoteJid: STATUS_JID, fromMe: true, id, participant: me } },
        { statusJidList: [...(JSON.parse(row.recipients) as string[]), me] }
      );
      db.prepare(`UPDATE statuses SET deleted = 1 WHERE id = ?`).run(id);
      return { id };
    });
  }

  return {
    publish,
    remove,
    overview: async () => {
      const base = { active: active(), publishing: busy };
      try {
        const a = await audience();
        return { ...base, mode: a.mode, listed: a.listed, count: a.recipients.length };
      } catch (e: any) {
        return { ...base, error: String(e?.message ?? e) }; // still show what is published
      }
    },
  };
}
