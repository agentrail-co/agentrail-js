import type { IncomingMessage } from 'node:http';

import type { TrustIncomingRequest } from 'agentrail-core';

export interface TrustRequestOptions {
  /**
   * Whether the TCP peer's address is the client's: true only for a server
   * nothing stands in front of. Behind a load balancer or a proxy it is the
   * proxy's, and every visitor would share it.
   */
  readonly socketAddress?: boolean;
}

/**
 * A Node request as Actor Trust's checkpoint reads it (`incomingRequest`):
 * its headers and URL, and the client's address only where something
 * trustworthy resolved it. That is the framework's `req.ip` (Express and
 * Fastify resolve it under their own trusted-proxy setting), else the TCP
 * peer when `socketAddress` says nothing stands in front of this server.
 * Forwarding headers are never read here: any caller can write them, and
 * the trust client reads them only when told they are trusted
 * (`trustedProxyHeaders`).
 */
export function trustRequestOf(
  request: IncomingMessage & { readonly ip?: unknown },
  options?: TrustRequestOptions,
): TrustIncomingRequest {
  const ip =
    typeof request.ip === 'string'
      ? request.ip
      : options?.socketAddress === true
        ? request.socket.remoteAddress
        : undefined;
  return {
    headers: request.headers,
    url: request.url,
    ...(ip === undefined ? {} : { ip }),
  };
}
