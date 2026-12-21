import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Share, Text } from "react-native";
import type { CreatedServiceToken, ServiceAccess } from "../../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../../auth";
import { ErrorCard, NotConfiguredCard, SignInCard } from "../../../components/telematics-ui";
import {
  Button,
  Card,
  Label,
  ListRow,
  Notice,
  Screen,
  SectionTitle,
  Segmented,
} from "../../../components/ui";
import {
  type OrgErrorKey,
  SERVICE_DURATIONS,
  makeServiceCode,
  orgErrorOf,
  orgFlowDeps,
  orgsApi,
} from "../../../orgs";
import { confirmAction } from "../../../platform/confirm";
import { useTheme } from "../../../theme/useTheme";

/**
 * The car owner lets one workshop look at the car for a while (docs/specs/access-control.md §6.3): a
 * single-use code for the workshop, the workshops that can see the car now, and ending either early. A
 * workshop sees faults and battery, never the position, and cannot send commands. The code is shown once.
 */
export default function ServiceAccessScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const session = useSession((s) => s.status);
  const [access, setAccess] = useState<ServiceAccess | null>(null);
  const [error, setError] = useState<OrgErrorKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [hours, setHours] = useState<(typeof SERVICE_DURATIONS)[number]>(24);
  const [created, setCreated] = useState<CreatedServiceToken | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      setAccess(await orgsApi.serviceAccess(id));
      setError(null);
    } catch (err) {
      setError(orgErrorOf(err));
    }
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in") void load();
    }, [load, session]),
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("orgs.service.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in" || !id) {
    return (
      <Screen title={t("orgs.service.title")} back="back">
        <SignInCard text={t("orgs.signInNeeded")} />
      </Screen>
    );
  }

  const date = (ms: number) => new Date(ms).toLocaleString(i18n.language);
  const hoursLabel = (h: number) =>
    h % 24 === 0 ? t("access.days", { count: h / 24 }) : t("access.hours", { count: h });

  const create = async () => {
    setBusy(true);
    setCreated(null);
    const r = await makeServiceCode(orgFlowDeps, id, hours, {
      message: t("orgs.confirmPrompt"),
      cancelLabel: t("orgs.cancel"),
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setError(null);
    setCreated(r.value);
    void load();
  };

  const end = (accessId: string, title: string) =>
    confirmAction({
      title,
      message: t("orgs.service.endText"),
      cancelLabel: t("orgs.cancel"),
      confirmLabel: t("orgs.service.end"),
      destructive: true,
      onConfirm: () =>
        void (async () => {
          setBusy(true);
          try {
            await orgsApi.endServiceAccess(id, accessId);
            setError(null);
          } catch (err) {
            setError(orgErrorOf(err));
          } finally {
            setBusy(false);
            void load();
          }
        })(),
    });

  return (
    <Screen title={t("orgs.service.title")} subtitle={id} back="back">
      <Label muted>{t("orgs.service.intro")}</Label>
      {error !== null && <ErrorCard>{t(`orgs.error.${error}`)}</ErrorCard>}

      {created !== null && (
        <Notice
          tone="success"
          title={t("orgs.service.codeTitle")}
          action={
            <Button
              icon="share-outline"
              title={t("orgs.shareCode")}
              onPress={() =>
                void Share.share({ message: t("orgs.service.shareMessage", { code: created.token }) })
              }
            />
          }
        >
          <Text
            selectable
            accessibilityLabel={t("orgs.service.codeTitle")}
            style={{ ...theme.typography.label, color: theme.colors.text, fontFamily: "monospace" }}
          >
            {created.token}
          </Text>
          <Label variant="caption" muted>
            {t("orgs.service.codeHint", { hours: hoursLabel(created.durationHours) })}
          </Label>
        </Notice>
      )}

      <SectionTitle>{t("orgs.service.now")}</SectionTitle>
      {access === null && error === null && <ActivityIndicator color={theme.colors.primary} />}
      {access !== null && access.links.length === 0 && <Label muted>{t("orgs.service.nobody")}</Label>}
      {access !== null && access.links.length > 0 && (
        <Card padded={false}>
          {access.links.map((l, i) => (
            <ListRow
              key={l.linkId}
              divider={i > 0}
              icon="construct-outline"
              title={l.orgName}
              subtitle={l.expiresAt === null ? undefined : t("orgs.until", { date: date(l.expiresAt) })}
              value={
                <Button
                  variant="outline"
                  title={t("orgs.service.end")}
                  disabled={busy}
                  onPress={() => end(l.linkId, t("orgs.service.endTitle", { name: l.orgName }))}
                />
              }
            />
          ))}
        </Card>
      )}

      {access !== null && access.tokens.length > 0 && (
        <>
          <SectionTitle>{t("orgs.service.unused")}</SectionTitle>
          <Card padded={false}>
            {access.tokens.map((tok, i) => (
              <ListRow
                key={tok.tokenId}
                divider={i > 0}
                icon="ticket-outline"
                title={hoursLabel(tok.durationHours)}
                subtitle={t("orgs.service.usableUntil", { date: date(tok.expiresAt) })}
                value={
                  <Button
                    variant="outline"
                    title={t("orgs.service.cancelCode")}
                    disabled={busy}
                    onPress={() => end(tok.tokenId, t("orgs.service.cancelCodeTitle"))}
                  />
                }
              />
            ))}
          </Card>
        </>
      )}

      <SectionTitle>{t("orgs.service.create")}</SectionTitle>
      <Card>
        <Label variant="caption" muted>
          {t("orgs.service.duration")}
        </Label>
        <Segmented
          value={String(hours)}
          accessibilityLabel={t("orgs.service.duration")}
          options={SERVICE_DURATIONS.map((h) => ({ value: String(h), label: hoursLabel(h) }))}
          onChange={(v) => setHours(Number(v) as (typeof SERVICE_DURATIONS)[number])}
        />
      </Card>
      <Button
        icon="construct-outline"
        title={t("orgs.service.create")}
        loading={busy}
        disabled={busy}
        onPress={() => void create()}
      />
    </Screen>
  );
}
