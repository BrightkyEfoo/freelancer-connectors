import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CONFIG_DIR = process.env.FREELANCER_CONNECTORS_DIR ?? join(homedir(), ".config", "freelancer-connectors");
const FILE = join(CONFIG_DIR, "facebook-pages.json");

export interface StoredPage {
  id: string;
  name: string;
  /** Page token from a long-lived user token: no expiry date, but Meta can invalidate it (password change, access removed...). */
  access_token: string;
}

export interface FacebookAccount {
  user_name?: string;
  connected_at: string;
  pages: StoredPage[];
}

export async function loadAccount(): Promise<FacebookAccount | null> {
  try {
    return JSON.parse(await readFile(FILE, "utf8")) as FacebookAccount;
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

export async function saveAccount(account: FacebookAccount): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(FILE, JSON.stringify(account, null, 2), { mode: 0o600 });
  await chmod(FILE, 0o600);
}
