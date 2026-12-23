// How long recall waits and backs off, in one place so that this repository's
// tests can replace it. The package does not export this module.
export const limits = {
  // One prompt waits this long for the mount and the search together.
  automaticBudgetMs: 2500,
  // An explicit `$wiki` query asked for the result, so it may sit out a container start.
  explicitBudgetMs: 60000,
  // After a failed or late search, automatic recall stays off this long unless a
  // search succeeds first, so an unavailable wiki does not delay every prompt.
  pauseMs: 60000,
  // The MCP client retries a lost server for about 95 s and then stops for good.
  remountCooldownMs: 120000,
  // An update of the repository downloads the kit and a new container image.
  updateBudgetMs: 600000,
}
