import { useState } from "react";
import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { LanguageSettings } from "./language-settings";
import { WorkflowSettings } from "./workflow-settings";
import { Divider } from "./kit";
import { t } from "../shared/text";
import { lifecycleSettings } from "../shared/lifecycle";

/** What finishing a task does to the sessions it started and the worktree they ran in. */
function LifecycleSettings() {
  const settings = useSettings(lifecycleSettings);
  const [error, setError] = useState<string | null>(null);
  const values = settings.status === "ready" ? settings.values : { archiveOnDone: true, restoreOnReopen: true };
  const save = async (patch: Partial<typeof values>) => {
    if (settings.status !== "ready") return;
    setError(null);
    const saved = await settings.save({ ...settings.values, ...patch }, settings.revision);
    if (!saved) setError(settings.saveError ?? t("lifecycle.saveFailed"));
  };
  return <SettingsSection title={t("lifecycle.title")} info={t("lifecycle.info")}>
    <SettingsCard>
      <SettingsSwitch label={t("lifecycle.archiveLabel")} hint={t("lifecycle.archiveHint")} value={values.archiveOnDone}
        onValueChange={value => void save({ archiveOnDone: value })} disabled={settings.status !== "ready" || settings.saving} error={error} />
      <SettingsSwitch label={t("lifecycle.restoreLabel")} hint={t("lifecycle.restoreHint")} value={values.restoreOnReopen}
        onValueChange={value => void save({ restoreOnReopen: value })} disabled={settings.status !== "ready" || settings.saving} />
    </SettingsCard>
  </SettingsSection>;
}

export function NotesLanguageSettings({ theme }: PluginSurfaceProps) {
  return <View style={{ gap: 20 }}>
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "600" }}>{t("settings.title")}</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>{t("settings.description")}</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{t("settings.sectionsInfo")}</Text>
    </View>
    <LanguageSettings />
    <Divider theme={theme} />
    <LifecycleSettings />
    <Divider theme={theme} />
    <WorkflowSettings theme={theme} />
  </View>;
}
