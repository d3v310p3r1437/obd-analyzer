import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { ORG_KINDS, type OrgKind, type OrgSummary } from "../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, Field, NotConfiguredCard, SignInCard } from "../../components/telematics-ui";
import { Button, Card, Label, ListRow, Notice, Screen, SectionTitle, Segmented } from "../../components/ui";
import { type OrgErrorKey, orgErrorOf, orgsApi, parseCode } from "../../orgs";
import { useTheme } from "../../theme/useTheme";

/**
 * Fleets and workshops the user belongs to (docs/specs/access-control.md §6): open one, make a new one, or
 * join with a code someone sent. The code goes to the server only when it is a well-formed `org_` code.
 */
export default function OrgsScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const session = useSession((s) => s.status);
  const [items, setItems] = useState<OrgSummary[] | null>(null);
  const [error, setError] = useState<OrgErrorKey | "invalid_code" | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<OrgKind>("fleet");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [joined, setJoined] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await orgsApi.list());
      setError(null);
    } catch (err) {
      setError(orgErrorOf(err));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in") void load();
    }, [load, session]),
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("orgs.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("orgs.title")} back="back">
        <SignInCard text={t("orgs.signInNeeded")} />
      </Screen>
    );
  }

  const open = (orgId: string) => router.push({ pathname: "/orgs/[id]", params: { id: orgId } });

  const create = async () => {
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    setBusy(true);
    try {
      const org = await orgsApi.create({ kind, name: trimmed.slice(0, 80) });
      setName("");
      setError(null);
      open(org.orgId);
    } catch (err) {
      setError(orgErrorOf(err));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const join = async () => {
    const token = parseCode("org", code);
    if (token === null) {
      setError("invalid_code");
      return;
    }
    setBusy(true);
    try {
      const org = await orgsApi.accept(token);
      setCode("");
      setError(null);
      setJoined(org.name);
    } catch (err) {
      setError(orgErrorOf(err));
    } finally {
      setBusy(false);
      void load();
    }
  };

  return (
    <Screen title={t("orgs.title")} back="back">
      <Label muted>{t("orgs.intro")}</Label>
      {error !== null && <ErrorCard>{t(`orgs.error.${error}`)}</ErrorCard>}
      {joined !== null && <Notice tone="success">{t("orgs.joined", { name: joined })}</Notice>}

      {items === null && error === null && <ActivityIndicator color={theme.colors.primary} />}
      {items !== null && items.length === 0 && <Label muted>{t("orgs.empty")}</Label>}
      {items !== null && items.length > 0 && (
        <Card padded={false}>
          {items.map((o, i) => (
            <ListRow
              key={o.orgId}
              divider={i > 0}
              icon={o.kind === "fleet" ? "car-sport-outline" : "construct-outline"}
              title={o.name}
              subtitle={`${t(`orgs.kind.${o.kind}`)} · ${t(`orgs.role.${o.role}`)}`}
              onPress={() => open(o.orgId)}
            />
          ))}
        </Card>
      )}

      <SectionTitle>{t("orgs.join.title")}</SectionTitle>
      <Card>
        <Label variant="caption" muted>
          {t("orgs.join.intro")}
        </Label>
        <Field
          label={t("orgs.join.code")}
          value={code}
          onChangeText={setCode}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
        />
        <Button
          icon="enter-outline"
          title={t("orgs.join.submit")}
          disabled={busy || code.trim().length === 0}
          onPress={() => void join()}
        />
      </Card>

      <SectionTitle>{t("orgs.create.title")}</SectionTitle>
      <Card>
        <Segmented<OrgKind>
          value={kind}
          accessibilityLabel={t("orgs.create.kind")}
          options={ORG_KINDS.map((k) => ({ value: k, label: t(`orgs.kind.${k}`) }))}
          onChange={setKind}
        />
        <Label variant="caption" muted>
          {t(`orgs.kindHint.${kind}`)}
        </Label>
        <Field
          label={t("orgs.create.name")}
          placeholder={t(`orgs.create.namePlaceholder.${kind}`)}
          value={name}
          onChangeText={setName}
          maxLength={80}
          editable={!busy}
        />
        <Button
          icon="add"
          title={t("orgs.create.submit")}
          loading={busy}
          disabled={busy || name.trim().length === 0}
          onPress={() => void create()}
        />
      </Card>
    </Screen>
  );
}
