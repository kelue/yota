// Public entry point of @yotajs/core.

export { createMemoryStore } from "./memory-store.ts";
export type { Directive, Manifest, ManifestAsset } from "./protocol.ts";
export {
  type ExportReader,
  type PublishOptions,
  type PublishResult,
  publish,
} from "./publisher.ts";
export {
  type AppConfig,
  type AssetDelivery,
  createServer,
  type Handler,
  type LogEntry,
  type ServerConfig,
} from "./server.ts";
export type {
  AssetBlob,
  AssetReference,
  Platform,
  ReleaseLine,
  ReleaseState,
  Store,
  StoredAsset,
  StoredManifest,
  UpdateRecord,
} from "./store.ts";
export {
  type CodeSigningOptions,
  type ReceivedDirective,
  type UpdateCheckOptions,
  type UpdateCheckResult,
  VerificationError,
  verifyUpdateCheck,
} from "./verifier.ts";
