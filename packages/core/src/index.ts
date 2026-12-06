/**
 * What every Agentrail component shares, in any runtime with the Fetch API
 * and WebCrypto: the event the collector takes, markers, the keyed hash,
 * trace context, the session, the header a CLI sends its own API, the
 * client that sends events, and Actor Trust's checkpoint client, Self-Test
 * token and webhook check. Nothing here imports Node, the DOM or
 * OpenTelemetry.
 */
export {
  SURFACES,
  type AgentrailEvent,
  type CliFacts,
  type IpLocation,
  type ClockSource,
  type Component,
  type PrincipalKind,
  type RegistrationPhase,
  type SignatureOutcome,
  type SpanContext,
  type SpanKind,
  type Surface,
  type WebMcpOutcome,
  type WebMcpRun,
} from './event.js';
export {
  MAX_LINK_INDEX,
  MarkerError,
  linkMarker,
  mintMarker,
  newMarker,
  parseMarker,
  type ParsedMarker,
} from './marker.js';
export {
  SessionTimeoutError,
  newSessionId,
  sessionCookie,
  sessionStartOf,
  type SessionCookie,
  type SessionCookieOptions,
} from './session.js';
export { hashKeyIdOf, keyedHash } from './hash.js';
export {
  TRACE_HANDOFF_HEADER,
  TraceHandoffInputError,
  readTraceHandoff,
  encodeTraceHandoff,
  signTraceHandoff,
  traceHandoffTarget,
  verifyTraceHandoff,
  type TraceHandoffInput,
  type TraceHandoffVerification,
  type TraceHandoffVerificationInput,
  type TraceHandoffRefusal,
} from './trace-handoff.js';
export {
  CLI_HEADER,
  CLI_MODES,
  CLI_SESSION_SOURCES,
  CliHeaderInputError,
  formatCliHeader,
  readCliHeader,
  type CliHeader,
  type CliMode,
  type CliSessionSource,
} from './cli-header.js';
export { newId } from './id.js';
export {
  KNOWN_SIGNERS,
  SIGNATURE_CHECK_OUTCOMES,
  createSignatureVerifier,
  keyThumbprint,
  type SignatureCheckOutcome,
  type SignatureVerifier,
  type SignatureVerifierOptions,
  type SignedAgent,
  type SignedRequest,
} from './web-bot-auth.js';
export { VERSION } from './version.js';
export {
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
} from './trace.js';
export {
  CollectorFailedError,
  CollectorRefusedError,
  CollectorUnavailableError,
  createCollector,
  type Collector,
  type CollectorOptions,
} from './collector.js';
export {
  SELF_TEST_HEADER,
  SELF_TEST_PARAMETERS,
  readSelfTestToken,
  selfTestTokenOf,
} from './self-test.js';
export {
  ACTOR_TOKEN_COOKIE,
  DEFAULT_TRUST_ENDPOINT,
  TRUST_CHECKPOINT_KINDS,
  TRUST_DELIVERY_ID_HEADER,
  TRUST_RECOMMENDED_ACTIONS,
  TRUST_SIGNATURE_HEADER,
  TRUST_SURFACES,
  TrustCheckpointHttpError,
  TrustCheckpointInvalidResponseError,
  TrustClientConfigError,
  createTrustClient,
  effectiveTrustAction,
  formatAgentTrustResponse,
  mcpTrustFacts,
  verifyTrustWebhook,
  type ActorTrustClient,
  type AgentTrustGuidanceResponse,
  type AgentTrustResponseOptions,
  type TrustAccountability,
  type TrustActorClass,
  type TrustBehavioralDisposition,
  type TrustCheckpointInput,
  type TrustCheckpointKind,
  type TrustCheckpointOutcome,
  type TrustCheckpointVerdict,
  type TrustCliStartedBy,
  type TrustClient,
  type TrustClientOptions,
  type TrustConfidence,
  type TrustDegradedOutcome,
  type TrustDegradedReason,
  type TrustIncomingRequest,
  type TrustMatchedRule,
  type TrustMode,
  type TrustRecommendedAction,
  type TrustRequestFacts,
  type TrustRiskLevel,
  type TrustRung,
  type TrustSurface,
  type TrustWebhookOptions,
  type TrustWebhookVerificationResult,
} from './trust.js';
export {
  MAX_TRUST_RESPONSE_BYTES,
  TrustResponseJsonError,
  TrustResponseTooLargeError,
} from './trust-body.js';
export {
  TrustGrantHttpError,
  TrustGrantInvalidResponseError,
  parseTrustGrantRevokedWebhook,
  type TrustAccountKind,
  type TrustGrantDto,
  type TrustGrantOptions,
  type TrustGrantOutcome,
  type TrustGrantRevokedWebhook,
  type TrustGrantState,
} from './trust-grants.js';
