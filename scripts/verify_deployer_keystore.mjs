// Verifies the deployer keystore decrypts to the expected address.
// Prints only the address and whether it matches — never the key/password.
import { Wallet } from "ethers";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const dir = join(homedir(), "workspace", "wallets");
const ksFile = readdirSync(dir).find((f) => f.startsWith("sumagent-deployer-") && f.endsWith(".json"));
if (!ksFile) throw new Error("keystore not found");
const address = ksFile.replace("sumagent-deployer-", "").replace(".json", "");
const keystore = readFileSync(join(dir, ksFile), "utf8");
const password = readFileSync(join(dir, `sumagent-deployer-${address}-password.txt`), "utf8").trim();
const wallet = await Wallet.fromEncryptedJson(keystore, password);
console.log(JSON.stringify({ address, decryptedAddress: wallet.address, match: wallet.address.toLowerCase() === address.toLowerCase() }));
