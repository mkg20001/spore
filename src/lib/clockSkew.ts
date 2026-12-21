/** How far ahead of our clock a peer's entry may be dated. The contracts can't read a clock (Freenet deprecates it:
 *  merges must be pure), so an entry dated later, up to u64::MAX, would outrank every honest one: readers drop it. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export const notFuture = (ts: number, now = Date.now()): boolean => ts <= now + MAX_CLOCK_SKEW_MS;
