// Entry point of the API Worker (docs/CONNECTOR-PLAN.md, stage 8).
// Routes: /health, passkey setup and login, /authorize (consent), the OAuth
// endpoints owned by the library, and the protected /api resource.
import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  insufficientScope,
} from "@cloudflare/workers-oauth-provider";
import {
  AuthFailure,
  hasCredential,
  loginOptions,
  rateLimit,
  registrationOptions,
  verifyLogin,
  verifyRegistration,
} from "./auth";
import { SCOPES, grantedScopes } from "./scopes";
import { consentPage, messagePage, securityHeaders, setupPage } from "./pages";

export interface AuthProps {
  userId: string;
}

interface Servers {
  authorization: OAuthAuthorizationServer<Env>;
  api: OAuthResourceServer<Env, AuthProps>;
}

// Built on first use: the issuer comes from PUBLIC_ORIGIN, which differs
// between production and local development.
let servers: { origin: string; value: Servers } | undefined;
function getServers(env: Env): Servers {
  const origin = env.PUBLIC_ORIGIN as string;
  if (servers?.origin === origin) return servers.value;
  const apiResource = `${origin}/api`;
  const authorization = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [apiResource],
    scopesSupported: SCOPES,
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    // A grant lives while it is used: 60 days after the last refresh.
    refreshTokenIdleTTL: 60 * 24 * 3600,
  });
  const api = new OAuthResourceServer<Env, AuthProps>({
    resourceMetadata: {
      resource: apiResource,
      authorization_servers: [origin],
      resource_name: "Trainingsplan API",
    },
    requiredScopes: ["training:read"],
    validateToken: (e) => (resource, token) =>
      authorization.validateToken(resource, token, e),
    handler: {
      async fetch(request, _env, ctx) {
        if (!ctx.auth.scope.includes("training:read"))
          return insufficientScope(ctx.auth, ["training:read"]);
        const path = new URL(request.url).pathname;
        if (path === "/api/me" && request.method === "GET")
          return Response.json({
            userId: ctx.props.userId,
            scope: ctx.auth.scope,
          });
        return json({ error: "Nicht gefunden." }, 404);
      },
    },
  });
  const value = { authorization, api };
  servers = { origin, value };
  return value;
}

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

const nonce = () => crypto.randomUUID().replace(/-/g, "");

function html(
  body: (nonce: string) => string,
  status = 200,
  headers?: Headers,
) {
  const n = nonce();
  return new Response(body(n), {
    status,
    headers: securityHeaders(n, headers),
  });
}

async function readJson(request: Request) {
  if (!request.headers.get("Content-Type")?.includes("application/json"))
    throw new AuthFailure("Ungültige Anfrage.", 415);
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    throw new AuthFailure("Ungültige Anfrage.");
  }
}

// JSON endpoints are only for pages served by this Worker.
function sameOrigin(request: Request, env: Env) {
  if (request.headers.get("Origin") !== env.PUBLIC_ORIGIN)
    throw new AuthFailure("Ungültige Herkunft.", 403);
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = getServers(env).authorization.getOAuthApi(env);
  if (request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    if (!(await hasCredential(env)))
      return html(
        (n) =>
          messagePage(
            n,
            "Noch kein Passkey",
            "Richte zuerst unter /setup einen Passkey ein und starte die Anmeldung dann erneut.",
          ),
        409,
      );
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    const scope = grantedScopes(details.scope);
    return html(
      (n) => consentPage(n, details, scope, consent.handle),
      200,
      consent.headers,
    );
  }
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  let assertion: unknown;
  try {
    assertion = JSON.parse(String(form.get("assertion") ?? ""));
  } catch {
    throw new AuthFailure("Die Anmeldung ist unvollständig.");
  }
  const userId = await verifyLogin(
    env,
    String(form.get("challengeId") ?? ""),
    assertion as Parameters<typeof verifyLogin>[2],
  );
  // The page lists the scopes it showed; approveConsent() accepts only
  // scopes in SCOPES, and the handle binds the form to this browser.
  const approved = await oauth.approveConsent(request, handle, {
    scope: form.getAll("scope").map(String),
  });
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId,
    metadata: {},
    scope: approved.request.scope,
    props: { userId } satisfies AuthProps,
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/health")
    return json({ ok: true, passkey: await hasCredential(env) });
  if (pathname === "/setup" && request.method === "GET") {
    const recover = await hasCredential(env);
    return html((n) => setupPage(n, recover));
  }
  if (pathname === "/webauthn/register/options" && request.method === "POST") {
    sameOrigin(request, env);
    await rateLimit(env, request, "register", 10);
    const body = await readJson(request);
    return json(await registrationOptions(env, String(body.code ?? "")));
  }
  if (pathname === "/webauthn/register/verify" && request.method === "POST") {
    sameOrigin(request, env);
    const body = await readJson(request);
    return json(
      await verifyRegistration(
        env,
        String(body.challengeId ?? ""),
        body.response as Parameters<typeof verifyRegistration>[2],
      ),
    );
  }
  if (pathname === "/webauthn/login/options" && request.method === "POST") {
    sameOrigin(request, env);
    await rateLimit(env, request, "login", 30);
    return json(await loginOptions(env));
  }
  if (pathname === "/authorize") return authorize(request, env);
  const { authorization, api } = getServers(env);
  // The resource also serves its RFC 9728 metadata document.
  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/.well-known/oauth-protected-resource/api"
  )
    return api.fetch(request, env, ctx);
  return authorization.fetch(request, env, ctx);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo)
        return Response.redirect(error.redirectTo, 302);
      const wantsHtml = request.headers.get("Accept")?.includes("text/html");
      if (
        error instanceof AuthFailure ||
        error instanceof AuthorizationError ||
        error instanceof CimdFetchError
      ) {
        const status = error instanceof AuthFailure ? error.status : 400;
        const message =
          error instanceof AuthFailure
            ? error.message
            : error instanceof AuthorizationError
              ? "Die Anmeldung ist abgelaufen oder ungültig. Bitte in der App neu starten."
              : "Diese App konnte nicht geprüft werden.";
        return wantsHtml
          ? html(
              (n) => messagePage(n, "Anmeldung nicht möglich", message),
              status,
            )
          : json({ error: message }, status);
      }
      console.error(error);
      return wantsHtml
        ? html(
            (n) =>
              messagePage(
                n,
                "Fehler",
                "Ein unerwarteter Fehler ist aufgetreten.",
              ),
            500,
          )
        : json({ error: "Ein unerwarteter Fehler ist aufgetreten." }, 500);
    }
  },
  async scheduled(_controller, env) {
    let cursor: string | undefined;
    do {
      const result = await getServers(env).authorization.purgeExpiredData(env, {
        cursor,
      });
      cursor = result.done ? undefined : result.cursor;
    } while (cursor);
  },
} satisfies ExportedHandler<Env>;
