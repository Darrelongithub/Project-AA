// The TEST_MIGRATIONS binding is injected only by vitest.config.ts (miniflare
// test bindings), so it is not in wrangler.toml / worker-configuration.d.ts.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: D1Migration[];
  }
}

declare module "cloudflare:test" {
  interface ProvidedEnv extends Cloudflare.Env {}
}
