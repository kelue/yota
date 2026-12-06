/** Wire types of the Expo Updates protocol v1, as yota sends them. */

export interface Manifest {
  /** The Update id, a UUID. */
  id: string;
  /** ISO 8601. */
  createdAt: string;
  runtimeVersion: string;
  launchAsset: ManifestAsset;
  assets: ManifestAsset[];
  metadata: Record<string, string>;
  extra: Record<string, unknown>;
}

export interface ManifestAsset {
  /** Base64url SHA-256 of the bytes, without padding. */
  hash: string;
  key: string;
  contentType: string;
  fileExtension?: string;
  url: string;
}

export type Directive =
  | { type: "noUpdateAvailable" }
  | {
      type: "rollBackToEmbedded";
      /** When the rollback happened, ISO 8601. */
      parameters: { commitTime: string };
    };

export const PROTOCOL_VERSION = "1";
