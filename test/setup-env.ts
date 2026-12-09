/**
 * Test environment defaults.
 *
 * Integration credentials are stored encrypted (src/util/secretbox.ts), so any
 * test that saves a mailbox connection or a billing secret needs a key. This is
 * a fixed, public, test-only key — never a deployment key.
 */
if (!process.env.SECRETS_ENCRYPTION_KEY) {
  process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
}
