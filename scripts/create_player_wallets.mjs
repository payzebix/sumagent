// Crea 4 wallets nuevas para jugar (sumagent-player-*), cada una con su
// keystore cifrado + archivo de contraseña aparte (0600).
// NEVER prints private keys or passwords. Only addresses + file paths.
import { Wallet } from "ethers";
import { randomBytes } from "node:crypto";
import { writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const dir = join(homedir(), "workspace", "wallets");
mkdirSync(dir, { recursive: true });

const out = [];
for (let i = 0; i < 4; i++) {
  const wallet = Wallet.createRandom();
  const password = randomBytes(24).toString("base64url");
  const keystore = await wallet.encrypt(password);
  const ksPath = join(dir, `sumagent-player-${wallet.address}.json`);
  const pwPath = join(dir, `sumagent-player-${wallet.address}-password.txt`);
  writeFileSync(ksPath, keystore, { mode: 0o600 });
  chmodSync(ksPath, 0o600);
  writeFileSync(pwPath, password + "\n", { mode: 0o600 });
  chmodSync(pwPath, 0o600);
  out.push({ address: wallet.address, keystore: ksPath, passwordFile: pwPath });
}
console.log(JSON.stringify(out, null, 2));
