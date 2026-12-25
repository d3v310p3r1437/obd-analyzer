import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { type AccessErrorKey, accessApi, accessErrorOf, activityActor, activityWhat } from "../../../access";
import type { ActivityEntry } from "../../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../../auth";
import { ErrorCard, NotConfiguredCard, SignInCard } from "../../../components/telematics-ui";
import { Card, Label, ListRow, Screen } from "../../../components/ui";
import { useTheme } from "../../../theme/useTheme";

const ICON: Record<ActivityEntry["source"], "key-outline" | "people-outline" | "business-outline"> = {
  command: "key-outline",
  access: "people-outline",
  fleet: "business-outline",
};

/**
 * The car owner's activity feed (SECURITY-REVIEW area 4): what the people they shared the car with and the
 * members of a fleet it is in did, when and with what result, plus share and fleet changes. Owner only.
 */
export default function DeviceActivityScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const session = useSession((s) => s.status);
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [error, setError] = useState<AccessErrorKey | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      setEntries(await accessApi.activity(id));
      setError(null);
    } catch (err) {
      setError(accessErrorOf(err));
    }
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in") void load();
    }, [load, session]),
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("access.activity.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in" || !id) {
    return (
      <Screen title={t("access.activity.title")} back="back">
        <SignInCard text={t("access.signInNeeded")} />
      </Screen>
    );
  }

  const tr = (key: string, values?: Record<string, string | number>) => t(key, values ?? {});
  return (
    <Screen title={t("access.activity.title")} subtitle={id} back="back">
      <Label muted>{t("access.activity.intro")}</Label>
      <Label variant="caption" muted>
        {t("access.activity.pushNote")}
      </Label>
      {error !== null && <ErrorCard>{t(`access.error.${error}`)}</ErrorCard>}
      {entries === null && error === null && <ActivityIndicator color={theme.colors.primary} />}
      {entries !== null && entries.length === 0 && <Label muted>{t("access.activity.empty")}</Label>}
      {entries !== null && entries.length > 0 && (
        <Card padded={false}>
          {entries.map((e, i) => (
            <ListRow
              key={`${e.at}-${i}`}
              divider={i > 0}
              icon={ICON[e.source]}
              title={activityWhat(e, tr)}
              subtitle={`${activityActor(e.actor, tr)} · ${new Date(e.at).toLocaleString(i18n.language)}`}
            />
          ))}
        </Card>
      )}
    </Screen>
  );
}
