import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { fullFormats } from 'ajv-formats/dist/formats.js';

/**
 * What the Argus collector takes and how its engine reads a marker, from
 * `sdk-contract.json` (README.md): the engine is private to Argus, so these
 * packages' tests check what they build against this instead.
 */

interface Contract {
  readonly ingestRequest: IngestRequestSchema;
  readonly browserCall: object;
  readonly browserPayloadCall: object;
  readonly markers: Markers;
  readonly traceHandoff: TraceHandoffContract;
  readonly otlp: OtlpContract;
  readonly cliHeader: CliHeaderContract;
  readonly gatewayCall: GatewayCallContract;
}

/** What a server reads of an assertion's claims, in `agentrail-node/gateway`'s names. */
export interface GatewayCallCaller {
  readonly subject: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentIdentityId: string;
  readonly agentGrade: string;
  readonly verificationMethod: string;
  readonly grantId: string;
  readonly sessionHash: string;
  readonly scopes: readonly string[];
}

export interface GatewayCallContract {
  readonly notes: readonly string[];
  readonly wire: {
    readonly jwksPath: string;
    readonly assertionHeader: string;
    readonly jwsType: string;
    readonly algorithm: string;
    readonly baggageKeys: readonly string[];
    readonly metaKeys: readonly string[];
    readonly claims: readonly string[];
  };
  readonly jwks: {
    readonly keys: readonly Readonly<Record<string, string>>[];
  };
  readonly nowUnixSeconds: number;
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly validToken: {
    readonly token: string;
    readonly expectedClaims: GatewayCallCaller & {
      readonly jti: string;
      readonly issuedAt: number;
      readonly expiresAt: number;
    };
  };
  /** Each differs from the valid token in the one thing `fault` names. */
  readonly invalidTokens: readonly {
    readonly name: string;
    readonly fault: string;
    readonly token: string;
  }[];
  readonly propagationCases: readonly {
    readonly name: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly meta: Readonly<Record<string, string>> | null;
    readonly read: {
      readonly proven: boolean;
      readonly mismatch: boolean;
      readonly caller: Partial<GatewayCallCaller> | null;
      readonly traceparent: string;
      readonly tracestate: string | null;
    };
    readonly outboundHeaders: Readonly<Record<string, string>>;
    readonly outboundMeta: Readonly<Record<string, string>>;
  }[];
}

/** What a CLI's `x-agentrail-cli` header reads as, in `agentrail-core`'s names. */
export interface CliHeaderReads {
  readonly sdkVersion: string;
  readonly cli: string;
  readonly cliVersion?: string;
  readonly run: string;
  readonly sequence: number;
  readonly session: string;
  readonly sessionFrom: string;
  readonly mode: string;
  readonly agent?: string;
  readonly agentVersion?: string;
  readonly evidence?: readonly string[];
  readonly command?: string;
}

export interface CliHeaderContract {
  readonly header: string;
  readonly notes: readonly string[];
  readonly vectors: {
    readonly header: { readonly value: string; readonly reads: CliHeaderReads };
    readonly later: { readonly value: string; readonly reads: CliHeaderReads };
    readonly unread: readonly string[];
    readonly sessionKeys: readonly {
      readonly scope: string;
      readonly from: string;
      readonly source: string;
      readonly key: string;
    }[];
    readonly sessionFiles: readonly {
      readonly scope: string;
      readonly agent: string | null;
      readonly file: string;
    }[];
    readonly keyedSession: {
      readonly hashKey: string;
      readonly session: string;
      readonly hash: string;
    };
  };
}

export interface TraceHandoffContract {
  readonly header: string;
  readonly maxAgeMs: number;
  readonly fixtures: readonly {
    readonly hashKey: string;
    readonly token: string;
    readonly input: {
      readonly traceparent: string;
      readonly hashKeyId: string;
      readonly issuedAt: number;
      readonly method: string;
      readonly target: string;
    };
  }[];
}
export interface OtlpContract {
  readonly traces: { readonly path: string; readonly messageType: string };
  readonly logs: { readonly path: string; readonly messageType: string };
  readonly resourceAttributes: Readonly<Record<string, string>>;
  readonly spanAttributes: Readonly<
    Record<
      | 'verifiedIdentity'
      | 'principalKind'
      | 'principalHash'
      | 'actingUserHash'
      | 'clientAddressHash'
      | 'explicitStep'
      | 'stepSurface'
      | 'stepKind'
      | 'verifiedIngress'
      | 'operationNamespace'
      | 'operationHash'
      | 'performanceEnvironment'
      | 'workflowRole'
      | 'workflowEventName'
      | 'pluginBinding'
      | 'pluginInvocation',
      string
    >
  >;
  readonly logAttributes: Readonly<Record<string, string>>;
  /** The MCP attributes the collector reads, by role. */
  readonly mcpAttributes: Readonly<
    Record<
      | 'layer'
      | 'method'
      | 'sessionHash'
      | 'errorCode'
      | 'isError'
      | 'requestBytes'
      | 'responseBytes'
      | 'requestPayload'
      | 'responsePayload'
      | 'requestTruncated'
      | 'responseTruncated'
      | 'headerNames'
      | 'accept'
      | 'acceptEncoding'
      | 'jsonrpcId'
      | 'clientName'
      | 'clientVersion'
      | 'protocolVersion',
      string
    >
  >;
  /** The attributes a server SDK sets from a CLI's header, by role. */
  readonly cliAttributes: Readonly<
    Record<
      | 'name'
      | 'version'
      | 'command'
      | 'run'
      | 'sequence'
      | 'mode'
      | 'sessionHash'
      | 'sessionFrom'
      | 'agent'
      | 'agentVersion'
      | 'evidence'
      | 'sdkVersion',
      string
    >
  >;
  /** What a CLI's request span carries, in words. */
  readonly cliSpans: string;
  /** What an MCP span is, in words: its name, layers, error types, sizes, session and payloads. */
  readonly mcpSpans: Readonly<
    Record<
      | 'name'
      | 'transport'
      | 'errorTypes'
      | 'handler'
      | 'sizes'
      | 'requestFacts'
      | 'session'
      | 'payloads',
      string
    >
  >;
  /**
   * Two MCP requests as their clients wrote them, and the request-fact
   * attributes an SDK's step span carries for each (`mcpSpans.requestFacts`).
   */
  readonly mcpRequestFacts: {
    readonly source: string;
    readonly requests: readonly McpRecordedRequest[];
  };
  /** The header names no caller writes, and how many names an event keeps. */
  readonly headerNames: {
    readonly addedOnTheWay: {
      readonly pattern: string;
      readonly flags: string;
    };
    readonly maxNames: number;
    readonly maxCharacters: number;
  };
  readonly limits: {
    readonly bodyBytes: number;
    readonly records: number;
    readonly recordIdCharacters: number;
    readonly selectedTextCharacters: number;
    /** A span's two MCP payloads together, UTF-8, at most. */
    readonly mcpPayloadBytes: number;
    /** An SDK closes an export batch before its size passes this. */
    readonly exportBatchBytes: number;
  };
  readonly fixtures: {
    readonly accepted: readonly {
      readonly name: string;
      readonly signal: 'traces' | 'logs';
      readonly request: unknown;
      readonly expected: {
        readonly spans: number;
        readonly events: readonly unknown[];
        readonly logs: readonly unknown[];
        /** What the collector reads of each MCP transport span. */
        readonly mcp?: readonly McpCallFacts[];
        readonly payloads?: readonly (McpPayloadFacts | null)[];
      };
    }[];
    readonly refused: readonly {
      readonly name: string;
      readonly signal: 'traces' | 'logs';
      readonly request: unknown;
    }[];
  };
}

export interface McpRecordedRequest {
  readonly name: string;
  readonly harness: string;
  readonly method: string;
  readonly url: string;
  /** Name and value, in the order and the case the client wrote them. */
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Readonly<Record<string, unknown>>;
  readonly attributes: Readonly<Record<string, string>>;
}
export interface McpCallFacts {
  readonly layer: 'transport' | 'handler';
  readonly method: string;
  readonly errorCode: number | null;
  readonly isError: boolean | null;
  readonly requestBytes: number | null;
  readonly responseBytes: number | null;
}
export interface McpPayloadFacts {
  readonly request: string | null;
  readonly response: string | null;
  readonly requestTruncated: boolean;
  readonly responseTruncated: boolean;
}

/** The part of the ingest body's schema a test reads directly. */
interface IngestRequestSchema {
  readonly properties: {
    readonly component: {
      readonly properties: {
        readonly surfaces: { readonly items: { readonly enum: string[] } };
      };
    };
  };
}

export interface Markers {
  readonly maxLinkIndex: number;
  /** A marker minted from eight random bytes, given as hex. */
  readonly minted: readonly {
    readonly random: string;
    readonly marker: string;
  }[];
  readonly linked: readonly {
    readonly marker: string;
    readonly lane: number;
    readonly linked: string;
  }[];
  /** The engine reading a raw value as an agent sent it back. */
  readonly parsed: readonly {
    readonly raw: string;
    readonly result:
      | {
          readonly valid: true;
          readonly base: string;
          readonly link: number | null;
        }
      | {
          readonly valid: false;
          readonly reason: 'length' | 'alphabet' | 'check';
        };
  }[];
}

// A path, not a URL: under jsdom, the browser package's tests' global URL is
// the page's, which Node's file system does not take.
const contract = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'sdk-contract.json'),
    'utf8',
  ),
) as Contract;

export const TRACE_HANDOFF = contract.traceHandoff;
export const CLI_HEADER_CONTRACT = contract.cliHeader;
export const GATEWAY_CALL = contract.gatewayCall;
export const OTLP = contract.otlp;

// Strict: a schema JSON Schema forbids is refused here, not read loosely.
const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addFormat('date-time', fullFormats['date-time']);

/** A body the collector would refuse. */
export class ContractViolationError extends Error {
  override readonly name = 'ContractViolationError';
}

function checker(validate: ValidateFunction, route: string) {
  return (body: unknown): void => {
    if (!validate(body))
      throw new ContractViolationError(
        `The collector would refuse this ${route} body: ${ajv.errorsText(validate.errors)}`,
      );
  };
}

/** Throws unless `POST /ingest/events` takes `body`. */
export const checkIngestRequest = checker(
  ajv.compile(contract.ingestRequest),
  'POST /ingest/events',
);

/** Throws unless `POST /ingest/browser` takes `body`. */
export const checkBrowserCall = checker(
  ajv.compile(contract.browserCall),
  'POST /ingest/browser',
);

/** Throws unless `POST /ingest/browser/payloads` takes `body`. */
export const checkBrowserPayloadCall = checker(
  ajv.compile(contract.browserPayloadCall),
  'POST /ingest/browser/payloads',
);

/** The surfaces the collector takes, in its order. */
export const SURFACES: readonly string[] =
  contract.ingestRequest.properties.component.properties.surfaces.items.enum;

export const MARKERS: Markers = contract.markers;

/** Eight random bytes, from the contract's hex. */
export function bytesOf(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );
}
