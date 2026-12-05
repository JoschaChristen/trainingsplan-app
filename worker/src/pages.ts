// Server-rendered pages: passkey setup and the OAuth consent page.
// Everything from a client (name, scopes, hosts) is escaped.
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

export const escape = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const scopeLabels: Record<string, string> = {
  "training:read": "Trainingsdaten und Athletenprofil lesen",
  "training:write": "Trainingsdaten ändern und Entwürfe anlegen",
  offline_access: "Angemeldet bleiben",
};

// WebAuthn JSON <-> ArrayBuffer conversion in the browser, without libraries.
const webauthnScript = `
const b64u = {
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
  enc: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""),
};
function creationOptions(o) {
  return { ...o, challenge: b64u.dec(o.challenge), user: { ...o.user, id: b64u.dec(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: b64u.dec(c.id) })) };
}
function requestOptions(o) {
  return { ...o, challenge: b64u.dec(o.challenge),
    allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: b64u.dec(c.id) })) };
}
function registrationJSON(c) {
  return { id: c.id, rawId: b64u.enc(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(),
    authenticatorAttachment: c.authenticatorAttachment || undefined,
    response: { clientDataJSON: b64u.enc(c.response.clientDataJSON), attestationObject: b64u.enc(c.response.attestationObject),
      transports: c.response.getTransports ? c.response.getTransports() : [] } };
}
function authenticationJSON(c) {
  return { id: c.id, rawId: b64u.enc(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(),
    authenticatorAttachment: c.authenticatorAttachment || undefined,
    response: { clientDataJSON: b64u.enc(c.response.clientDataJSON), authenticatorData: b64u.enc(c.response.authenticatorData),
      signature: b64u.enc(c.response.signature), userHandle: c.response.userHandle ? b64u.enc(c.response.userHandle) : undefined } };
}
async function postJSON(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Die Anfrage ist fehlgeschlagen.");
  return data;
}
function showError(e) {
  const el = document.getElementById("error");
  el.textContent = e && e.name === "NotAllowedError" ? "Der Passkey wurde abgebrochen oder nicht gefunden." : (e && e.message) || "Unbekannter Fehler.";
  el.hidden = false;
}
`;

function layout(title: string, nonce: string, body: string, script = "") {
  return `<!doctype html>
<html lang="de-CH">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>${escape(title)}</title>
<style nonce="${nonce}">
  :root { color-scheme: dark; --bg: #0A1628; --surface: #12233A; --border: #213D5E; --text: #EAF2FB; --muted: #A9BED3; --lime: #C9F23D; --navy: #0A1628; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif;
    padding: max(24px, env(safe-area-inset-top)) 16px max(24px, env(safe-area-inset-bottom)); }
  main { max-width: 430px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  h1 { font-size: 26px; margin: 0; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 21px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
  p, li { color: var(--muted); margin: 0; }
  strong { color: var(--text); }
  ul { margin: 0; padding-left: 20px; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 14px; color: var(--muted); }
  input { min-height: 46px; border-radius: 11px; border: 1px solid #2b4d72; background: var(--bg); color: var(--text); padding: 11px 12px; font-size: 16px; }
  button { min-height: 50px; border-radius: 14px; font: inherit; font-weight: 600; border: 1px solid var(--border); background: transparent; color: var(--text); width: 100%; }
  button.primary { background: var(--lime); color: var(--navy); border-color: var(--lime); }
  button:disabled { opacity: 0.6; }
  .warning { color: #FFB4A8; }
  #error { color: #FFB4A8; }
  .code { font: 600 20px/1.4 ui-monospace, monospace; letter-spacing: 1px; color: var(--lime); word-break: break-all; user-select: all; }
</style>
</head>
<body>
<main>
${body}
<p id="error" role="alert" hidden></p>
</main>
${script ? `<script nonce="${nonce}">${webauthnScript}${script}</script>` : ""}
</body>
</html>`;
}

export function securityHeaders(nonce: string, headers = new Headers()) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  return headers;
}

export function setupPage(nonce: string, recover: boolean) {
  const body = `
<h1>${recover ? "Passkey ersetzen" : "Passkey einrichten"}</h1>
<section class="card">
  <p>${
    recover
      ? "Gib deinen Wiederherstellungscode ein. Danach erstellst du einen neuen Passkey; der bisherige funktioniert nicht mehr."
      : "Gib den Einrichtungscode ein und erstelle einen Passkey auf diesem Gerät. Damit meldest du dich künftig an."
  }</p>
  <form id="setup">
    <label>${recover ? "Wiederherstellungscode" : "Einrichtungscode"}
      <input id="code" name="code" autocomplete="off" autocapitalize="characters" required>
    </label>
  </form>
  <button class="primary" id="create" type="submit" form="setup">Passkey erstellen</button>
</section>
<section class="card" id="done" hidden>
  <h2>Passkey eingerichtet</h2>
  <p><strong>Wiederherstellungscode:</strong> Speichere ihn jetzt in deinem Passwort-Manager. Er wird nur einmal angezeigt und ist der einzige Weg zurück, wenn du dein Handy verlierst.</p>
  <p class="code" id="recovery"></p>
</section>`;
  const script = `
document.getElementById("setup").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const button = document.getElementById("create");
  button.disabled = true;
  document.getElementById("error").hidden = true;
  try {
    const { challengeId, options } = await postJSON("/webauthn/register/options", { code: document.getElementById("code").value });
    const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
    const { recoveryCode } = await postJSON("/webauthn/register/verify", { challengeId, response: registrationJSON(credential) });
    document.getElementById("recovery").textContent = recoveryCode;
    document.getElementById("done").hidden = false;
    document.getElementById("setup").closest(".card").hidden = true;
  } catch (e) {
    showError(e);
    button.disabled = false;
  }
});`;
  return layout(
    recover ? "Passkey ersetzen" : "Passkey einrichten",
    nonce,
    body,
    script,
  );
}

export function consentPage(
  nonce: string,
  details: ConsentDescription,
  scope: string[],
  handle: string,
) {
  const name = escape(details.clientName || "Unbekannte App");
  const origin = details.clientDomain
    ? `Herausgegeben von <strong>${escape(details.clientDomain)}</strong>.`
    : "Diese App hat sich selbst registriert; ihr Name ist nicht geprüft.";
  const scopes = scope
    .map((s) => `<li>${escape(scopeLabels[s] ?? s)}</li>`)
    .join("");
  const scopeInputs = scope
    .map((s) => `<input type="hidden" name="scope" value="${escape(s)}">`)
    .join("");
  const body = `
<h1>Zugriff erlauben?</h1>
<section class="card">
  <p><strong>${name}</strong> möchte auf deinen Trainingsplan zugreifen. ${origin}</p>
  <p>Der Zugang geht an <strong>${escape(details.redirectHost)}</strong>.</p>
  ${
    details.redirectIsLoopback
      ? '<p class="warning"><strong>Der Zugang geht an eine App auf diesem Computer.</strong> Fahre nur fort, wenn du die Anmeldung gerade dort gestartet hast.</p>'
      : ""
  }
  ${scopes ? `<ul>${scopes}</ul>` : ""}
  <form method="post" id="consent">
    <input type="hidden" name="handle" value="${escape(handle)}">
    ${scopeInputs}
    <input type="hidden" name="challengeId" id="challengeId">
    <input type="hidden" name="assertion" id="assertion">
    <input type="hidden" name="decision" id="decision">
  </form>
  <button class="primary" id="allow" type="button">Mit Passkey erlauben</button>
  <button id="deny" type="button">Ablehnen</button>
</section>`;
  const script = `
const form = document.getElementById("consent");
document.getElementById("deny").addEventListener("click", () => {
  document.getElementById("decision").value = "deny";
  form.submit();
});
document.getElementById("allow").addEventListener("click", async () => {
  const button = document.getElementById("allow");
  button.disabled = true;
  document.getElementById("error").hidden = true;
  try {
    const { challengeId, options } = await postJSON("/webauthn/login/options", {});
    const credential = await navigator.credentials.get({ publicKey: requestOptions(options) });
    document.getElementById("challengeId").value = challengeId;
    document.getElementById("assertion").value = JSON.stringify(authenticationJSON(credential));
    document.getElementById("decision").value = "approve";
    form.submit();
  } catch (e) {
    showError(e);
    button.disabled = false;
  }
});`;
  return layout("Zugriff erlauben", nonce, body, script);
}

export function messagePage(nonce: string, title: string, text: string) {
  return layout(
    title,
    nonce,
    `<h1>${escape(title)}</h1><section class="card"><p>${escape(text)}</p></section>`,
  );
}
