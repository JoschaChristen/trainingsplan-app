import { test, expect, type Page } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

const ORIGIN = "http://localhost:8787";
const CALLBACK = "http://127.0.0.1:9999/callback";

// Stands in for the client app that receives the redirect after consent.
let callbackServer: Server;
test.beforeAll(async () => {
  callbackServer = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) =>
    callbackServer.listen(9999, "127.0.0.1", resolve),
  );
});
test.afterAll(
  () => new Promise<void>((resolve) => callbackServer.close(() => resolve())),
);

// A platform authenticator with user verification, like a phone's passkey.
async function addAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

const b64url = (b: Buffer) => b.toString("base64url");

async function authorize(page: Page, clientId: string, decision: RegExp) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-123",
    resource: `${ORIGIN}/api`,
    scope: "training:read offline_access",
  });
  await page.goto(`/authorize?${params}`);
  await expect(page.locator("h1")).toHaveText("Zugriff erlauben?");
  await expect(page.getByText("E2E Client")).toBeVisible();
  await expect(page.getByText("Angemeldet bleiben")).toBeVisible();
  // page.route() does not see the target of a redirect, so read the callback
  // URL from the Location header of the consent form's 302 answer.
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === "/authorize",
    ),
    page.getByRole("button", { name: decision }).click(),
  ]);
  expect(response.status()).toBe(302);
  const location = (await response.allHeaders())["location"];
  expect(location?.startsWith(CALLBACK)).toBe(true);
  await page.waitForURL((url) => url.href.startsWith(CALLBACK));
  return { callback: new URL(location!), verifier };
}

test("passkey setup, OAuth sign-in, refresh, deny and recovery", async ({
  page,
  request,
}) => {
  await addAuthenticator(page);
  expect(await (await request.get("/health")).json()).toEqual({
    ok: true,
    passkey: false,
  });

  // Unauthenticated API access is challenged (MCP discovery starts here).
  const anonymous = await request.get("/api/me");
  expect(anonymous.status()).toBe(401);
  expect(anonymous.headers()["www-authenticate"]).toContain(
    `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api"`,
  );

  // Setup: a wrong code is refused, the right one creates the passkey.
  await page.goto("/setup");
  await expect(page.locator("h1")).toHaveText("Passkey einrichten");
  await page.getByLabel("Einrichtungscode").fill("wrong");
  await page.getByRole("button", { name: "Passkey erstellen" }).click();
  await expect(page.locator("#error")).toHaveText(
    "Der Einrichtungscode stimmt nicht.",
  );
  await page.getByLabel("Einrichtungscode").fill("test-setup-token");
  await page.getByRole("button", { name: "Passkey erstellen" }).click();
  const code = page.locator("#recovery");
  await expect(code).toHaveText(/^([A-Z2-9]{5}-){4}[A-Z2-9]{5}$/);
  const recovery = (await code.textContent())!;
  expect((await (await request.get("/health")).json()).passkey).toBe(true);

  // The setup token stops working once a passkey exists.
  const again = await request.post("/webauthn/register/options", {
    headers: { Origin: ORIGIN },
    data: { code: "test-setup-token" },
  });
  expect(again.status()).toBe(403);
  // JSON endpoints refuse other origins.
  const foreign = await request.post("/webauthn/login/options", {
    headers: { Origin: "https://evil.example" },
    data: {},
  });
  expect(foreign.status()).toBe(403);

  // Dynamic client registration, as claude.ai falls back to.
  const registered = await request.post("/oauth/register", {
    data: {
      client_name: "E2E Client",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  });
  expect(registered.status()).toBe(201);
  const clientId = (await registered.json()).client_id as string;

  // Consent with the passkey, then the code exchange.
  const { callback, verifier } = await authorize(page, clientId, /Erlauben/i);
  expect(callback.searchParams.get("state")).toBe("state-123");
  expect(callback.searchParams.get("iss")).toBe(ORIGIN);
  const token = await request.post("/oauth/token", {
    form: {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: CALLBACK,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${ORIGIN}/api`,
    },
  });
  expect(token.status()).toBe(200);
  const tokens = await token.json();
  const me = await request.get("/api/me", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  expect(me.status()).toBe(200);
  const body = await me.json();
  expect(body.userId).toBe("owner");
  expect([...body.scope].sort()).toEqual([
    "offline_access",
    "training:read",
    "training:write",
  ]);

  // Refresh tokens rotate and keep the grant alive.
  const refreshed = await request.post("/oauth/token", {
    form: {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    },
  });
  expect(refreshed.status()).toBe(200);
  expect((await refreshed.json()).access_token).toBeTruthy();

  // Declining sends access_denied back to the client.
  const denied = await authorize(page, clientId, /Ablehnen/);
  expect(denied.callback.searchParams.get("error")).toBe("access_denied");

  // Recovery: a wrong code is refused; the right one replaces the passkey
  // and issues a new recovery code.
  await page.goto("/setup");
  await expect(page.locator("h1")).toHaveText("Passkey ersetzen");
  await page.getByLabel("Wiederherstellungscode").fill("AAAAA-AAAAA");
  await page.getByRole("button", { name: "Passkey erstellen" }).click();
  await expect(page.locator("#error")).toHaveText(
    "Der Wiederherstellungscode stimmt nicht.",
  );
  await page
    .getByLabel("Wiederherstellungscode")
    .fill(recovery.toLowerCase().replace(/-/g, " "));
  await page.getByRole("button", { name: "Passkey erstellen" }).click();
  await expect(code).toHaveText(/^([A-Z2-9]{5}-){4}[A-Z2-9]{5}$/);
  expect(await code.textContent()).not.toBe(recovery);
  const reused = await request.post("/webauthn/register/options", {
    headers: { Origin: ORIGIN },
    data: { code: recovery },
  });
  expect(reused.status()).toBe(403);

  // The new passkey signs in.
  const after = await authorize(page, clientId, /Erlauben/i);
  expect(after.callback.searchParams.get("code")).toBeTruthy();
});
