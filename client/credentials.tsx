import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { verifyCredentials } from "../shared/contracts";
import { credentialSettings } from "../shared/settings";

export function Credentials({ theme }: PluginSurfaceProps) {
  const settings = useSettings(credentialSettings);
  const verify = useRpc(verifyCredentials);
  const [draft, setDraft] = useState<{ text: string; revision: string } | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  if (settings.status === "loading") return <Loading />;
  const colors = theme.colors;
  if (settings.status !== "ready") return <Text style={{ color: colors.foreground, padding: 16 }}>Could not load credential settings.</Text>;
  const envFile = (draft?.text ?? settings.values.envFile).trim();
  const working = checking || settings.saving;
  const disabled = working || (!envFile && !settings.values.envFile);

  return <View style={{ padding: 18, maxWidth: 560, gap: 10 }}>
    <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>OpenAI env file</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
      Enter a path on this Paseo host to a dotenv file containing OPENAI_API_KEY. Paseo checks the key with Luna before saving the path.
    </Text>
    <TextInput value={draft?.text ?? settings.values.envFile} maxLength={4096} editable={!working}
      accessibilityLabel="OpenAI env file" autoCapitalize="none" autoCorrect={false}
      placeholder="Absolute path to .env" placeholderTextColor={colors.foregroundMuted}
      style={{ color: colors.foreground, backgroundColor: colors.surface0, borderColor: colors.border,
        borderWidth: 1, borderRadius: 6, minHeight: 38, paddingHorizontal: 10 }}
      onChangeText={(text) => {
        setDraft((previous) => ({ text, revision: previous?.revision ?? settings.revision }));
        setStatus("");
        setError("");
      }} />
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={async () => {
      setChecking(true);
      setStatus("");
      setError("");
      try {
        const checked = envFile ? await verify({ envFile }) : null;
        if (!await settings.save({ envFile }, draft?.revision ?? settings.revision)) return;
        setDraft(null);
        setStatus(checked?.daemonOverride ? "Key verified and path saved. The daemon's OpenAI credentials take precedence."
          : checked ? "OpenAI key verified. Path saved." : "OpenAI env file path cleared.");
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Could not verify the OpenAI key.");
      } finally {
        setChecking(false);
      }
    }}>
      <Text style={{ color: colors.foreground, fontWeight: "600", paddingVertical: 8 }}>
        {settings.saving ? "Saving…" : checking ? "Checking key…" : envFile ? "Verify and save" : "Clear path"}
      </Text>
    </Pressable>
    {(error || settings.saveError) && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error || settings.saveError}</Text>}
    {status && <Text accessibilityLiveRegion="polite" style={{ color: colors.statusSuccess }}>{status}</Text>}
  </View>;
}
