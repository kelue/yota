// Public entry point of @yotajs/core.

export {
  type AppSettings,
  ConfigError,
  configFromEnv,
  configOverridesFromEnv,
  DEFAULT_SIGNED_URL_EXPIRY_SECONDS,
  isAppSlug,
  type KeySource,
  type R2StoreSettings,
  type S3StoreSettings,
  type StoreSettings,
  validateConfig,
  type YotaConfig,
} from "./config.ts";
export { createMemoryStore } from "./memory-store.ts";
export type { Directive, Manifest, ManifestAsset } from "./protocol.ts";
export {
  type ExportReader,
  history,
  type PauseOptions,
  type PauseResult,
  type PublishOptions,
  type PublishResult,
  pause,
  publish,
  type ReleaseLineHistory,
  type ReleaseLineOptions,
  type ReleaseStateChange,
  ReleaseStateConflictError,
  ReleaseStateError,
  type RollBackToUpdateOptions,
  type RollBackToUpdateResult,
  resume,
  rollBackToEmbedded,
  rollBackToUpdate,
  UpdateNotFoundError,
} from "./publisher.ts";
export {
  type AppConfig,
  createServer,
  type ErrorLogEntry,
  type Handler,
  type LogEntry,
  type ServerConfig,
  type UpdateCheckLogEntry,
  type UpdateCheckOutcome,
} from "./server.ts";
export type {
  AssetBlob,
  AssetDelivery,
  AssetDeliveryMode,
  AssetReference,
  AssetUrlDelivery,
  Platform,
  ReleaseLine,
  ReleaseState,
  Store,
  StoredAsset,
  StoredManifest,
  SwapResult,
  UpdateRecord,
  VersionedReleaseState,
} from "./store.ts";
export {
  type AssetDownload,
  type CodeSigningOptions,
  type ReceivedDirective,
  type UpdateCheckOptions,
  type UpdateCheckResult,
  VerificationError,
  verifyUpdateCheck,
} from "./verifier.ts";
