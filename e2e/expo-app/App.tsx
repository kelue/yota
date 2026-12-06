import { SpaceMono_400Regular, useFonts } from "@expo-google-fonts/space-mono";
import { StatusBar } from "expo-status-bar";
import * as Updates from "expo-updates";
import { type ReactNode, useState } from "react";
import { Button, Image, ScrollView, StyleSheet, Text, View } from "react-native";
import { MARKER } from "./src/marker";

/**
 * One screen that shows what the app is running and drives expo-updates by hand. The testIDs are
 * stable so UI automation (such as Maestro) can read them.
 */
export default function App() {
  // Loaded at runtime, so the font ships as an Asset of each Update rather than in the binary.
  const [fontsLoaded] = useFonts({ SpaceMono_400Regular });
  const {
    currentlyRunning,
    availableUpdate,
    isUpdateAvailable,
    isUpdatePending,
    isChecking,
    isDownloading,
    checkError,
    downloadError,
  } = Updates.useUpdates();
  const [status, setStatus] = useState("idle");
  const [logs, setLogs] = useState<string[]>([]);

  const run = (label: string, action: () => Promise<unknown>) => async () => {
    setStatus(`${label}...`);
    try {
      await action();
      setStatus(`${label}: done`);
    } catch (error) {
      setStatus(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const showLogs = run("read log", async () => {
    const entries = await Updates.readLogEntriesAsync(60 * 60 * 1000);
    setLogs(entries.slice(-12).map((entry) => `[${entry.level}] ${entry.code}: ${entry.message}`));
  });

  const mono = fontsLoaded ? { fontFamily: "SpaceMono_400Regular" } : undefined;

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text testID="marker" style={[styles.marker, mono]}>
        {MARKER}
      </Text>
      <Image testID="image-asset" source={require("./assets/icon.png")} style={styles.image} />

      {!Updates.isEnabled && (
        <Text testID="updates-disabled" style={styles.warning}>
          expo-updates is disabled in this build. Use a release build to test OTA updates.
        </Text>
      )}

      <Section title="Running">
        <Row id="update-id" label="Update id" value={currentlyRunning.updateId ?? "none"} />
        <Row
          id="launch-source"
          label="Launched from"
          value={currentlyRunning.isEmbeddedLaunch ? "embedded update" : "downloaded update"}
        />
        <Row id="channel" label="Channel" value={currentlyRunning.channel ?? "none"} />
        <Row
          id="runtime-version"
          label="Runtime version"
          value={currentlyRunning.runtimeVersion ?? "none"}
        />
        <Row
          id="created-at"
          label="Created at"
          value={currentlyRunning.createdAt?.toISOString() ?? "none"}
        />
        {currentlyRunning.isEmergencyLaunch && (
          <Row
            id="emergency-launch"
            label="Emergency launch"
            value={currentlyRunning.emergencyLaunchReason ?? "yes"}
          />
        )}
      </Section>

      <Section title="Updates">
        <Row
          id="update-state"
          label="State"
          value={
            isChecking
              ? "checking"
              : isDownloading
                ? "downloading"
                : isUpdatePending
                  ? "downloaded, restart to apply"
                  : isUpdateAvailable
                    ? "update available"
                    : "up to date"
          }
        />
        <Row id="available-id" label="Available" value={availableUpdate?.updateId ?? "none"} />
        {checkError && <Row id="check-error" label="Check error" value={checkError.message} />}
        {downloadError && (
          <Row id="download-error" label="Download error" value={downloadError.message} />
        )}
        <Row id="status" label="Last action" value={status} />
      </Section>

      <View style={styles.buttons}>
        <Button
          testID="check"
          title="Check for update"
          onPress={run("check", Updates.checkForUpdateAsync)}
        />
        <Button
          testID="download"
          title="Download update"
          disabled={!isUpdateAvailable}
          onPress={run("download", Updates.fetchUpdateAsync)}
        />
        <Button
          testID="restart"
          title="Restart into update"
          disabled={!isUpdatePending}
          onPress={run("restart", () => Updates.reloadAsync())}
        />
        <Button testID="show-log" title="Show expo-updates log" onPress={showLogs} />
      </View>

      {logs.length > 0 && (
        <Section title="expo-updates log (last hour)">
          {logs.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: log lines have no stable id
            <Text key={index} style={styles.log}>
              {line}
            </Text>
          ))}
        </Section>
      )}
      <StatusBar style="auto" />
    </ScrollView>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function Row({ id, label, value }: { id: string; label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text testID={id} style={styles.value} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { padding: 24, paddingTop: 72, gap: 16, backgroundColor: "#fff" },
  marker: { fontSize: 32, textAlign: "center" },
  image: { width: 64, height: 64, alignSelf: "center" },
  warning: { color: "#9a3412", backgroundColor: "#ffedd5", padding: 12, borderRadius: 8 },
  section: { gap: 6 },
  sectionTitle: { fontSize: 13, fontWeight: "600", color: "#6b7280", textTransform: "uppercase" },
  row: { gap: 2 },
  label: { fontSize: 12, color: "#6b7280" },
  value: { fontSize: 15, color: "#111827" },
  buttons: { gap: 8 },
  log: { fontSize: 11, color: "#374151" },
});
