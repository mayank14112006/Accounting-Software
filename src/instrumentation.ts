/**
 * Runs once when the app starts. Loading the request context here makes sure the sign-in and
 * permission check is in place before the first screen or address is served.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./lib/request-context");
  }
}
