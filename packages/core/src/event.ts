/**
 * One event as a component sends it to the collector (`POST /ingest/events`):
 * the journey engine's event less `tenant` and `observedAt`, which the
 * collector stamps from the source's workspace and its own clock, and
 * `hashKeyId`, which it stamps from the key the call names.
 *
 * The engine, private to Argus, holds the schema the collector checks; this
 * package holds the same shape as types, so no component imports the
 * engine. The edge's and the browser's tests check every call they send
 * against the contract Argus writes (`packages/contract`).
 */

export const SURFACES = [
  'edge',
  'firewall',
  'browser',
  'http',
  'mcp',
  'a2a',
  'genai',
  'auth',
  'payment',
  'custom',
] as const;
export type Surface = (typeof SURFACES)[number];

/** Whose clock wrote `start` and `end`. */
export type ClockSource = 'edge' | 'backend' | 'browser' | 'third_party';

export type SpanKind =
  'server' | 'client' | 'internal' | 'producer' | 'consumer';

/** What a verified principal is. Self-reported identity is never a principal. */
export type PrincipalKind =
  'user' | 'agent_registration' | 'agent_instance' | 'oauth_client' | 'api_key';

/**
 * What became of a request's Web Bot Auth signature at the component that
 * saw it; only `verified` says who sent the request.
 */
export type SignatureOutcome =
  | 'verified'
  | 'invalid'
  | 'directory_unreachable'
  | 'unsupported'
  | 'unchecked';

export type RegistrationPhase =
  'created' | 'claim_completed' | 'expired' | 'revoked';

export interface SpanContext {
  readonly traceId: string;
  readonly spanId: string;
}

/** Approximate network location, resolved before the client address is hashed. */
export interface IpLocation {
  readonly country: string | null;
  readonly region: string | null;
  readonly city: string | null;
  readonly source: 'dbip' | 'cloudflare' | 'vercel' | 'source';
  readonly observedAt: string;
}

export interface AgentrailEvent {
  /** Bumped when a field's meaning changes; stored events are read back. */
  readonly schemaVersion: 1;
  /** Minted here, so a duplicate delivery is the same event. */
  readonly id: string;
  readonly surface: Surface;
  /** What happened, e.g. `http.request`, `tool.call`. */
  readonly kind: string;
  /** This component's clock, milliseconds since the epoch. */
  readonly start: number;
  /** Null for a point event. */
  readonly end: number | null;
  readonly clock: ClockSource;
  /** `argus` for our own components; `other` for anything else. */
  readonly emittedBy: 'argus' | 'other';
  /** OpenTelemetry resource: `service.name` and `service.instance.id`. */
  readonly resource: {
    readonly serviceName: string;
    readonly serviceInstanceId: string | null;
  };
  readonly span: {
    readonly traceId: string;
    readonly spanId: string;
    readonly parentSpanId: string | null;
    readonly kind: SpanKind;
    /** Entered from outside: a parent it names came from whoever called. */
    readonly publicEntry: boolean;
    readonly subtreeSpanIds: string[];
    readonly links: SpanContext[];
  } | null;
  /** `session.id` and `session.previous_id`, set by our edge. */
  readonly session: {
    readonly id: string;
    readonly previousId: string | null;
    /**
     * Where the edge got the id: `cookie`, sent back by the caller;
     * `ephemeral`, made for this request; `cli`, from a CLI's header. Only a
     * returned one is evidence of one visitor across requests. The browser
     * script leaves it out: the collector takes it from no page.
     */
    readonly source?: 'cookie' | 'ephemeral' | 'cli';
  } | null;
  readonly http: {
    readonly method: string;
    readonly host: string;
    /** The path with the allowlisted query. */
    readonly path: string;
    readonly status: number | null;
    readonly location: string | null;
    readonly contentType: string | null;
    /** The addresses on the site's own hosts a response named, as requested. */
    readonly linksOut: string[];
  } | null;
  /**
   * Self-reported or network facts: features, never proofs, and what the
   * collector's classifier of who the caller is reads. A component sends
   * each of the later ones where it captured it; the collector fills null
   * where a component sent nothing.
   */
  readonly actor: {
    /** Keyed hash of the client address. */
    readonly egress: string | null;
    readonly location?: IpLocation | null | undefined;
    readonly userAgent: string | null;
    /** MCP `clientInfo` name, or another client self-description. */
    readonly client: string | null;
    /** The client software's own version: an MCP `clientInfo.version`. */
    readonly clientVersion?: string | null | undefined;
    /** The protocol version the client spoke. */
    readonly protocol?: string | null | undefined;
    /** The `Accept` the request sent. */
    readonly accept?: string | null | undefined;
    /**
     * What the caller's HTTP library wrote: its header names, comma-joined
     * and never a value, and the `Accept-Encoding` it sent (null for none).
     */
    readonly transport?:
      | {
          readonly headerNames: string;
          readonly acceptEncoding: string | null;
        }
      | null
      | undefined;
    /** `Sec-Fetch-Site`, `-Mode` and `-Dest`, which a browser sends and a programmatic fetcher does not. */
    readonly fetchMetadata?:
      | {
          readonly site: string;
          readonly mode: string;
          readonly dest: string;
        }
      | null
      | undefined;
    /** What the network said of the client, where the platform tells it: a feature, never a key. */
    readonly network?:
      | {
          readonly asn: number | null;
          readonly country: string | null;
          readonly ja4: string | null;
        }
      | null
      | undefined;
    /** A Web Bot Auth signature: the agent URL it named, its key id, and what became of the check. */
    readonly signature?:
      | {
          readonly agent: string;
          readonly keyId: string | null;
          readonly outcome: SignatureOutcome;
        }
      | null
      | undefined;
    /** A bot the platform verified against its own directory. */
    readonly verifiedBot?:
      | {
          readonly category: string;
          readonly name: string | null;
        }
      | null
      | undefined;
  };
  /** A verified identity, its ids keyed hashes. */
  readonly principal: {
    readonly kind: PrincipalKind;
    readonly id: string;
    readonly actingUserId: string | null;
  } | null;
  readonly registration: {
    readonly id: string;
    readonly phase: RegistrationPhase;
    readonly claimedBy: string | null;
  } | null;
  readonly markers: {
    /** Markers planted in this step's response. */
    readonly served: { readonly value: string; readonly durable: boolean }[];
    /** Marker strings found in this step's request, as received. */
    readonly seen: string[];
  };
  /**
   * A WebMCP tool run's facts (kind `agent.tool.executed`): never its
   * arguments or result, only their JSON size.
   */
  readonly webmcp?: WebMcpRun | null | undefined;
  /**
   * What a customer's CLI said of itself on this request, in its
   * `x-agentrail-cli` header (`readCliHeader`): claims, all of it. The
   * session it named is the step's `session`, as a keyed hash.
   */
  readonly cli?: CliFacts | null | undefined;
  /**
   * The Actor Trust Self-Test token the request carried (`x-agentrail-self-test`
   * or `?agentrail_self_test=`, `readSelfTestToken`): it marks the step as
   * the workspace's own test run. Absent where it carried none.
   */
  readonly selfTestToken?: string | undefined;
  /** What was hashed or dropped here, and why. */
  readonly redactions: { readonly field: string; readonly reason: string }[];
}

/** A CLI's header as an event carries it: everything but its session, which is the step's. */
export interface CliFacts {
  readonly name: string;
  readonly version: string | null;
  /** By the words the CLI's code declared, never its arguments. */
  readonly command: string | null;
  readonly run: string;
  readonly sequence: number;
  readonly mode: 'agent' | 'ci' | 'interactive' | 'non-interactive';
  readonly sessionFrom: 'agent' | 'ci' | 'local' | 'run';
  readonly agent: string | null;
  readonly agentVersion: string | null;
  /** The names of the variables the agent or CI was told by, never their values. */
  readonly evidence: readonly string[];
  readonly sdkVersion: string;
  /**
   * The CLI's machine id (the header's `mid`): 64 hex characters of SHA-256
   * over a random id kept on the machine, never a hardware id. Absent where
   * the CLI kept none.
   */
  readonly machineId?: string | undefined;
}

/** How a WebMCP tool run ended: `is_error` for a result that said it failed. */
export type WebMcpOutcome = 'answered' | 'threw' | 'is_error';

export interface WebMcpRun {
  /** The tool's name; null where it does not match `^[A-Za-z0-9_./-]{1,128}$`. */
  readonly tool: string | null;
  readonly outcome: WebMcpOutcome;
  /** The UTF-8 size of the arguments' JSON; null where they have none. */
  readonly argumentBytes: number | null;
  /** The UTF-8 size of the result's JSON; null where it threw or has none. */
  readonly resultBytes: number | null;
}

/** The capture code that sent a call, and the surfaces it is set up to capture. */
export interface Component {
  readonly name: string;
  readonly version: string;
  readonly surfaces: readonly Surface[];
  /**
   * The id of the workspace hash key it hashes with (`hashKeyIdOf`); absent
   * for a component that hashes nothing. The collector refuses an event
   * carrying a hashed value in a call that names no key.
   */
  readonly hashKeyId?: string;
}
