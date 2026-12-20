/**
 * Fedora workstation helper: create the separate gmail.send-only Desktop
 * OAuth credential used by the VM's backup-failure email sender.
 *
 * Run it on the workstation (not the VM). It opens the browser, captures the
 * loopback callback, and writes the credential JSON below the user's config
 * directory (mode 0600). No client secret, authorization code or token is
 * accepted on the command line or printed.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import {
  defaultGmailAlertCredentialsFile,
  GmailAlertAuthError,
  resolveGmailAlertOAuthClientConfig,
  runGmailAlertAuthorizationFlow,
  type GmailAlertOAuthClientConfig,
  type GmailAlertOAuthTokenClient,
} from "../ops/gmailBackupAlertAuth";

function createGoogleClient(config: GmailAlertOAuthClientConfig, redirectUri: string): GmailAlertOAuthTokenClient {
  // Established maintained Google OAuth/Gmail client already used by the app.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { google } = require("googleapis") as typeof import("googleapis");
  return new google.auth.OAuth2(config.clientId, config.clientSecret, redirectUri) as unknown as GmailAlertOAuthTokenClient;
}

function openBrowser(url: string, printUrlFirst: boolean): Promise<boolean> {
  if (printUrlFirst) console.log(`Open this Google authorization URL:\n${url}`);
  return new Promise((resolve) => {
    try {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.once("error", () => {
        console.log(`Could not open a browser automatically. Open this Google authorization URL:\n${url}`);
        resolve(false);
      });
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      console.log(`Open this Google authorization URL:\n${url}`);
      resolve(false);
    }
  });
}

async function readManualCallback(): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readline.question("Paste the full loopback callback URL from the browser, then press Enter: ");
  } finally {
    readline.close();
  }
}

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    console.error("gmail backup-alert authorization accepts no command-line arguments. Configure the private OAuth client file shown in docs/backup-failure-gmail-alerts.md.");
    process.exitCode = 2;
    return;
  }

  const manual = process.env.GMAIL_ALERT_AUTH_MANUAL === "1";
  const result = await runGmailAlertAuthorizationFlow({
    clientConfig: resolveGmailAlertOAuthClientConfig(),
    credentialsFile: defaultGmailAlertCredentialsFile(),
    clientFactory: createGoogleClient,
    openBrowser: (url) => openBrowser(url, manual),
    readManualCallback: manual ? readManualCallback : undefined,
    manual,
  });
  console.log(`Gmail backup-alert authorization saved to ${result.credentialsFile}`);
  console.log("Granted scope: gmail.send only. Copy that file to the VM only by your approved private transfer method; do not paste its contents into chat or Git.");
}

main().catch((error: unknown) => {
  if (error instanceof GmailAlertAuthError) {
    console.error(`Gmail backup-alert authorization failed (${error.code}). No credentials were printed.`);
  } else {
    console.error("Gmail backup-alert authorization failed. No credentials were printed.");
  }
  process.exitCode = 1;
});
