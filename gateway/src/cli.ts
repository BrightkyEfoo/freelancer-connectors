import { createInterface } from "node:readline";
import QRCode from "qrcode";
import { hashPassword, newTotpSecret, otpauthUri, randomToken } from "./security.js";

/** Reads a line without echoing it (falls back to plain input when stdin is not a TTY). */
function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      (rl as any)._writeToOutput = (s: string) => {
        if (s.includes(question)) process.stdout.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

const [cmd, arg] = process.argv.slice(2);

if (cmd === "hash-password") {
  const pw = await ask("Mot de passe admin (12 caractères min.) : ", true);
  if (pw.length < 12) {
    console.error("Trop court : 12 caractères minimum.");
    process.exit(1);
  }
  const again = await ask("Confirme : ", true);
  if (pw !== again) {
    console.error("Les deux saisies sont différentes.");
    process.exit(1);
  }
  console.log(`\nADMIN_PASSWORD_HASH=${hashPassword(pw)}`);
} else if (cmd === "totp-secret") {
  const account = arg ?? "admin";
  const secret = newTotpSecret();
  const uri = otpauthUri(secret, account);
  console.log(await QRCode.toString(uri, { type: "terminal", small: true }));
  console.log("Scanne ce QR avec ton application d'authentification (Google Authenticator, 1Password, Authy...).");
  console.log(`Ou saisis la clé à la main : ${secret}\n`);
  console.log(`ADMIN_TOTP_SECRET=${secret}`);
} else if (cmd === "secret") {
  console.log(randomToken(32));
} else {
  console.log("Usage: node dist/cli.js hash-password | totp-secret [account] | secret");
  process.exit(cmd ? 1 : 0);
}
