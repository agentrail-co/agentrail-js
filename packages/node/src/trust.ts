import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  mcpTrustFacts,
  type TrustIncomingRequest,
  type TrustCheckpointInput,
  type TrustCheckpointOutcome,
  type TrustClient,
  type TrustRequestFacts,
} from 'agentrail-core';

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

export interface TrustCheckpointMiddlewareOptions extends TrustRequestOptions {
  input(
    request: IncomingMessage,
  ): TrustCheckpointInput | Promise<TrustCheckpointInput>;
  onOutcome?(
    outcome: TrustCheckpointOutcome,
    request: IncomingMessage,
    response: ServerResponse,
  ): void | Promise<void>;
}

/** Run a checkpoint before handing control to the next request handler. */
export function createTrustCheckpointMiddleware(
  client: Pick<TrustClient, 'checkpoint'>,
  options: TrustCheckpointMiddlewareOptions,
) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
    next: (error?: unknown) => void,
  ): Promise<void> => {
    try {
      const input = await options.input(request);
      const outcome = await client.checkpoint({
        ...input,
        incomingRequest:
          input.incomingRequest ?? trustRequestOf(request, options),
      });
      await options.onOutcome?.(outcome, request, response);
    } catch (error) {
      next(error);
      return;
    }
    if (!response.writableEnded) next();
  };
}

/** Read MCP initialize facts with the transport's protocol header taking precedence. */
export function extractMcpTrustContext(
  headers: TrustIncomingRequest['headers'],
  initParams?: unknown,
): TrustRequestFacts {
  const version =
    headers instanceof Headers
      ? headers.get('mcp-protocol-version')
      : Object.entries(headers).find(
          ([name]) => name.toLowerCase() === 'mcp-protocol-version',
        )?.[1];
  return {
    ...mcpTrustFacts(initParams),
    ...(typeof version === 'string'
      ? mcpTrustFacts({ protocolVersion: version })
      : {}),
  };
}
