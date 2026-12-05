export const SCOPES = ["training:read", "training:write", "offline_access"];
// One owner and one kind of data: every client gets read and write (Claude
// writes only drafts, which the owner accepts in the app); refresh tokens
// only when asked for.
export const grantedScopes = (requested: string[]) => [
  "training:read",
  "training:write",
  ...(requested.includes("offline_access") ? ["offline_access"] : []),
];
