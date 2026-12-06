// Creates a NEW random deployer wallet for Sumagent, directly to an
// encrypted keystore. NEVER prints the private key or mnemonic.
// Output: only the address + file paths. Password is written to a
// separate 0600 file, never printed.
import { Wallet } from "ethers";
import { randomBytes } from "node:crypto";
import { writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const dir = join(homedir(), "workspace", "wallets");
mkdirSync(dir, { recursive: true });

const wallet = Wallet.createRandom();
const password = randomBytes(24).toString("base64url");
const keystore = await wallet.encrypt(password);

const ksPath = join(dir, `sumagent-deployer-${wallet.address}.json`);
const pwPath = join(dir, `sumagent-deployer-${wallet.address}-password.txt`);
writeFileSync(ksPath, keystore, { mode: 0o600 });
chmodSync(ksPath, 0o600);
writeFileSync(pwPath, password + "\n", { mode: 0o600 });
chmodSync(pwPath, 0o600);

console.log(JSON.stringify({ address: wallet.address, keystore: ksPath, passwordFile: pwPath }));
