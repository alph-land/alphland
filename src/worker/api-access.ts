/**
 * Every /api/* route needs a live session unless it is listed here. Handlers
 * still do their own ownership checks; this gate only makes a forgotten
 * session check fail closed instead of open.
 *
 * Adding a route here makes it reachable by anyone on the internet.
 */
export const PUBLIC_API_ROUTES: ReadonlyArray<{
  method: string;
  pattern: RegExp;
}> = [
  // better-auth sign-in/sign-up/OAuth; rate limited in index.ts
  { method: "*", pattern: /^\/api\/auth\// },
  // Bearer INTERNAL_SECRET, called by the indexer
  { method: "*", pattern: /^\/api\/internal\/active-addresses(\/counts)?$/ },
  // Signed token from the email link
  { method: "*", pattern: /^\/api\/email\/unsubscribe$/ },
  // Static forms in public/submit and public/report, no login flow
  { method: "POST", pattern: /^\/api\/submit-dapp$/ },
  { method: "POST", pattern: /^\/api\/github\/issues$/ },

  { method: "GET", pattern: /^\/api\/db-test$/ },
  { method: "GET", pattern: /^\/api\/price\/alph$/ },
  { method: "GET", pattern: /^\/api\/bounty-overview$/ },
  { method: "GET", pattern: /^\/api\/recent-earners$/ },
  { method: "GET", pattern: /^\/api\/dapp-list$/ },
  { method: "GET", pattern: /^\/api\/bounties$/ },
  { method: "GET", pattern: /^\/api\/bounties\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/comments\/bounty\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/users\/username\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/users\/(?!me$)[^/]+$/ },
  { method: "GET", pattern: /^\/api\/users\/[^/]+\/stats$/ },
  { method: "GET", pattern: /^\/api\/sponsors$/ },
  { method: "GET", pattern: /^\/api\/sponsors\/(?!check-slug$)[^/]+$/ },
  { method: "GET", pattern: /^\/api\/sponsors\/name\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/sponsors\/user\/[^/]+$/ },
  // Non-owners get the public payload (see e49ad26)
  { method: "GET", pattern: /^\/api\/sponsors\/[^/]+\/dashboard$/ },
  { method: "GET", pattern: /^\/api\/proof-of-work\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/images\/.+$/ },
];

export function isPublicApiRoute(method: string, pathname: string): boolean {
  return PUBLIC_API_ROUTES.some(
    (r) =>
      (r.method === "*" || r.method === method) && r.pattern.test(pathname),
  );
}
