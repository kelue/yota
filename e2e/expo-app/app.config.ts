import type { ExpoConfig } from "expo/config";

// The update URL, Channel and certificate are compiled into the binary when the native projects
// are generated, exactly as in a real app. Changing any of them means rebuilding.
const updateUrl = process.env.YOTA_UPDATE_URL ?? "http://localhost:8787/e2e/manifest";
const channel = process.env.YOTA_CHANNEL ?? "production";

const config: ExpoConfig = {
  name: "yota e2e",
  slug: "yota-e2e",
  version: "1.0.0",
  // A fixed string, so a publish reaches this binary only when it targets the same value.
  runtimeVersion: "1.0.0",
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "light",
  ios: {
    bundleIdentifier: "dev.yotajs.e2e",
    supportsTablet: true,
  },
  android: {
    package: "dev.yotajs.e2e",
    adaptiveIcon: {
      backgroundColor: "#E6F4FE",
      foregroundImage: "./assets/android-icon-foreground.png",
      backgroundImage: "./assets/android-icon-background.png",
      monochromeImage: "./assets/android-icon-monochrome.png",
    },
  },
  updates: {
    enabled: true,
    url: updateUrl,
    checkAutomatically: "ON_LOAD",
    fallbackToCacheTimeout: 0,
    // Generated locally by `npm run keys`; never committed.
    codeSigningCertificate: "./signing/certificate.pem",
    codeSigningMetadata: { keyid: "e2e", alg: "rsa-v1_5-sha256" },
    // Builds made without EAS Build don't send a Channel unless the app config sets one.
    requestHeaders: { "expo-channel-name": channel },
  },
  plugins: [
    // Android release builds block plain HTTP; the local server speaks HTTP.
    ["expo-build-properties", { android: { usesCleartextTraffic: true } }],
  ],
};

export default config;
