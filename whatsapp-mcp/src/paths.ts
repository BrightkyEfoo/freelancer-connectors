import { homedir } from "node:os";
import { join } from "node:path";

export const DIR = join(
  process.env.FREELANCER_CONNECTORS_DIR ?? join(homedir(), ".config", "freelancer-connectors"),
  "whatsapp"
);
export const DB_PATH = join(DIR, "messages.db");
export const AUTH_DB_PATH = join(DIR, "auth.db");
export const BRIDGE_FILE = join(DIR, "bridge.json"); // { port, token }
