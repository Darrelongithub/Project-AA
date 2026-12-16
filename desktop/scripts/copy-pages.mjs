// Copies the shell's local HTML pages next to the compiled main process.
import { cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
cpSync(join(root, "src", "pages"), join(root, "dist", "pages"), { recursive: true });
console.log("copied src/pages -> dist/pages");
