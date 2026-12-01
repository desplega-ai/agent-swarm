import type { AddressInfo } from "node:net";

/**
 * Base URL that reaches a server bound to `bound` from the same host.
 * A wildcard bind also answers on IPv4 loopback. Any other bind answers only on its own
 * address, so a server on `::1` is not reachable on `127.0.0.1`.
 */
export function loopbackBaseUrl(bound: Pick<AddressInfo, "address" | "family" | "port">): string {
  const wildcard = bound.address === "0.0.0.0" || bound.address === "::";
  const host = wildcard
    ? "127.0.0.1"
    : bound.family === "IPv6"
      ? `[${bound.address}]`
      : bound.address;
  return `http://${host}:${bound.port}`;
}
