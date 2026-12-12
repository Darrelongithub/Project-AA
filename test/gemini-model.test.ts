/** Task models are server-owned runtime policy, not a credential-page preference. */
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db";
import { Repo } from "../src/db/repo";
import { seedDefaults } from "../src/db/seed";
import { hashPassword } from "../src/util/password";
import { createApp } from "../src/web/server";
import { MockSender, type PipelineContext } from "../src/pipeline/adapters";
import { DEFAULT_GEMINI_MODEL } from "../src/extraction/gemini";
import { webLogin } from "./helpers";

let repo: Repo | undefined;
let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;
let base = "";

function boot(withLegacyStoredModel: boolean): void {
  repo = new Repo(openDb(":memory:"));
  seedDefaults(repo);
  repo.createStaff("admin", "Admin", hashPassword("admin123"), "admin");
  if (withLegacyStoredModel) repo.setSetting("gemini_model", "gemini-1.5-flash");
  repo.setPlatformAdmin(repo.getStaffByUsername("admin")!.id, true);
  const ctx: PipelineContext = {
    repo,
    adapters: { vision: null as never, watcher: null as never, sender: new MockSender() },
  };
  server = createApp({ repo, ctx }).listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
  server = undefined;
  repo?.db.close();
  repo = undefined;
});

describe("Gemini task model authority", () => {
  it("retains a current SDK display fallback without making it an authorization default", () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-3.8-flash");
  });

  it("does not present a model selector on the platform credential form", async () => {
    boot(false);
    const { cookie } = await webLogin(base, "admin", "admin123");
    const html = await (await fetch(`${base}/platform`, { headers: { cookie } })).text();
    expect(html).toContain("AI_RUNTIME_POLICY_JSON");
    expect(html).toContain("this credential form does not select or change them");
    expect(html).not.toContain('name="gemini_model"');
  });

  it("does not show a legacy saved model as active or request an irrelevant replacement", async () => {
    boot(true);
    const { cookie } = await webLogin(base, "admin", "admin123");
    const html = await (await fetch(`${base}/platform`, { headers: { cookie } })).text();
    expect(html).toContain("AI_RUNTIME_POLICY_JSON");
    expect(html).not.toContain("gemini-1.5-flash");
    expect(html).not.toContain("no longer exists");
    expect(html).not.toContain('name="gemini_model"');
  });
});
