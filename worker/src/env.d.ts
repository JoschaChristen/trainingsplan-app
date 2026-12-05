// Secrets are not in wrangler.jsonc, so `wrangler types` does not list them.
interface Env {
  // One-time token that allows registering the first passkey.
  SETUP_TOKEN: string;
}
