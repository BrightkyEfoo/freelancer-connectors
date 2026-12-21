import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR =
  process.env.FREELANCER_CONNECTORS_DIR ?? join(homedir(), ".config", "freelancer-connectors");
const TOKEN_FILE = join(CONFIG_DIR, "linkedin-token.json");
const DRAFTS_FILE = join(CONFIG_DIR, "linkedin-drafts.json");

export interface StoredToken {
  access_token: string;
  expires_at: number; // epoch ms
  scope: string;
  person_urn: string; // urn:li:person:xxxx
  name?: string;
  email?: string;
}

export interface Draft {
  id: string;
  text: string;
  visibility: "PUBLIC" | "CONNECTIONS";
  media_paths?: string[];
  media_urls?: string[];
  media_title?: string;
  alt_texts?: string[];
  /** @deprecated v0.1 drafts; read as media_paths */
  image_path?: string;
  image_alt?: string;
  article_url?: string;
  created_at: string;
  updated_at: string;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (err: any) {
    if (err?.code === "ENOENT") return fallback;
    throw err;
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  await chmod(file, 0o600);
}

export async function loadToken(): Promise<StoredToken | null> {
  return readJson<StoredToken | null>(TOKEN_FILE, null);
}

export async function saveToken(token: StoredToken): Promise<string> {
  await writeJson(TOKEN_FILE, token);
  return TOKEN_FILE;
}

export async function loadDrafts(): Promise<Draft[]> {
  return readJson<Draft[]>(DRAFTS_FILE, []);
}

export async function saveDrafts(drafts: Draft[]): Promise<void> {
  await writeJson(DRAFTS_FILE, drafts);
}
