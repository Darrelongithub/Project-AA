process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
const repo = new Repo(openDb(process.argv[2]));
// This is the durable state immediately after processEmail's atomic claim and
// before a hard crash / SIGKILL can run the catch-path unmarkProcessed().
const claimed = repo.claimProcessed("m-crash", "thread-crash", 1);
console.log(JSON.stringify({ claimed, isProcessed: repo.isProcessed("m-crash", 1) }));
process.exit(0);
