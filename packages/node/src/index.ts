export {
  CaptureError,
  ConfigurationError,
  type NodeOptions,
  type VerifiedIdentity,
  type MilestoneContext,
  type PerformanceContext,
  type AuthorizedOperation,
  type PluginInvocation,
  type QueueOptions,
} from './options.js';
export type { AgentrailNode } from './client.js';
export type { StructuredLog } from './privacy.js';
export { init } from './init.js';
export {
  ACTOR_TOKEN_COOKIE,
  DEFAULT_TRUST_ENDPOINT,
  SELF_TEST_HEADER,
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
  type TrustCheckpointInput,
  type TrustCheckpointOutcome,
  type TrustCheckpointVerdict,
  type TrustClient,
  type TrustClientOptions,
  type TrustDegradedReason,
  type TrustIncomingRequest,
  type TrustRecommendedAction,
  type TrustWebhookVerificationResult,
} from 'agentrail-core';
export { trustRequestOf, type TrustRequestOptions } from './trust.js';
export {
  createTrustCheckpointMiddleware,
  extractMcpTrustContext,
  type TrustCheckpointMiddlewareOptions,
} from './trust.js';
export {
  parseTrustGrantRevokedWebhook,
  type TrustAccountKind,
  type TrustGrantDto,
  type TrustGrantOptions,
  type TrustGrantOutcome,
  type TrustGrantRevokedWebhook,
  type TrustGrantState,
} from 'agentrail-core';
