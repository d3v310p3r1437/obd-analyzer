import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Share, Text, View } from "react-native";
import {
  type AccessErrorKey,
  GUEST_DURATIONS,
  type InviteDraft,
  accessApi,
  accessErrorOf,
  approveShare,
  createInvite,
  defaultLocationAllowed,
  inviteDeps,
  setShareLocation,
  shareChangeDeps,
} from "../../../access";
import type { CarOrg, CreatedInvite, DeviceAccess, ShareRole } from "../../../api/schemas";
import { SHARE_ROLES } from "../../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../../auth";
import { ErrorCard, Field, NotConfiguredCard, SignInCard } from "../../../components/telematics-ui";
import {
  Badge,
  Button,
  Card,
  Label,
  ListRow,
  Notice,
  Screen,
  SectionTitle,
  Segmented,
  Toggle,
} from "../../../components/ui";
import { confirmAction } from "../../../platform/confirm";
import { useTheme } from "../../../theme/useTheme";

/**
 * The owner shares one device (docs/specs/access-control.md): who has it, open invites, and a new invite
 * for a driver, viewer or temporary guest. The code is shown once, here, and never stored by the app.
 */
export default function DeviceAccessScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const session = useSession((s) => s.status);
  const [access, setAccess] = useState<DeviceAccess | null>(null);
  const [fleets, setFleets] = useState<CarOrg[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<AccessErrorKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const [draft, setDraft] = useState<InviteDraft>({
    role: "driver",
    engineAllowed: false,
    locationAllowed: defaultLocationAllowed("driver"),
    guestHours: 24,
    label: "",
  });

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    try {
      setAccess(await accessApi.listForDevice(id));
      setFleets(await accessApi.carOrgs(id));
      setError(null);
    } catch (err) {
      setError(accessErrorOf(err));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in") void load();
    }, [load, session]),
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("access.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in" || !id) {
    return (
      <Screen title={t("access.title")} back="back">
        <SignInCard text={t("access.signInNeeded")} />
      </Screen>
    );
  }

  const date = (ms: number) => new Date(ms).toLocaleString(i18n.language);
  const roleName = (role: ShareRole) => t(`access.role.${role}`);
  const hoursLabel = (h: number) =>
    h % 24 === 0 ? t("access.days", { count: h / 24 }) : t("access.hours", { count: h });

  const submit = async () => {
    setBusy(true);
    setCreated(null);
    const r = await createInvite(inviteDeps, id, draft, {
      message: t("access.confirmPrompt"),
      cancelLabel: t("access.cancel"),
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setError(null);
    setCreated(r.invite);
    setDraft((d) => ({ ...d, label: "" }));
    void load();
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
      setError(null);
    } catch (err) {
      setError(accessErrorOf(err));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const revoke = (grantId: string) =>
    confirmAction({
      title: t("access.revokeTitle"),
      message: t("access.revokeText"),
      cancelLabel: t("access.cancel"),
      confirmLabel: t("access.revoke"),
      destructive: true,
      onConfirm: () => void run(() => accessApi.endGrant(id, grantId)),
    });

  const prompt = { message: t("access.confirmPrompt"), cancelLabel: t("access.cancel") };

  /** Approve who joined, or turn their position on/off: the phone's gate and a server proof where needed. */
  const change = async (action: () => Promise<{ ok: true } | { ok: false; error: AccessErrorKey }>) => {
    setBusy(true);
    const r = await action();
    setBusy(false);
    setError(r.ok ? null : r.error);
    void load();
  };

  const leaveFleet = (orgId: string) =>
    confirmAction({
      title: t("access.fleets.leaveTitle"),
      message: t("access.fleets.leaveText"),
      cancelLabel: t("access.cancel"),
      confirmLabel: t("access.fleets.leave"),
      destructive: true,
      onConfirm: () => void run(() => accessApi.leaveOrg(id, orgId)),
    });

  return (
    <Screen title={t("access.title")} subtitle={id} back="back">
      <Label muted>{t("access.intro")}</Label>
      {error !== null && <ErrorCard>{t(`access.error.${error}`)}</ErrorCard>}

      <Button
        variant="outline"
        icon="list-outline"
        title={t("access.activity.open")}
        onPress={() => router.push({ pathname: "/devices/activity/[id]", params: { id } })}
      />
      <Label variant="caption" muted>
        {t("access.activity.openHint")}
      </Label>

      {created !== null && (
        <Notice
          tone="success"
          title={t("access.codeTitle")}
          action={
            <Button
              icon="share-outline"
              title={t("access.shareCode")}
              onPress={() => void Share.share({ message: t("access.shareMessage", { code: created.token }) })}
            />
          }
        >
          <Text
            selectable
            accessibilityLabel={t("access.codeTitle")}
            style={{ ...theme.typography.label, color: theme.colors.text, fontFamily: "monospace" }}
          >
            {created.token}
          </Text>
          <Label variant="caption" muted>
            {t("access.codeHint")}
          </Label>
        </Notice>
      )}

      <SectionTitle>
        {t("access.people", { count: access?.grants.length ?? 0, max: access?.maxShares ?? 0 })}
      </SectionTitle>
      {loading && access === null && <ActivityIndicator color={theme.colors.primary} />}
      {access !== null && access.grants.length === 0 && <Label muted>{t("access.nobody")}</Label>}
      {access !== null && access.grants.length > 0 && (
        <Card padded={false}>
          {access.grants.map((g, i) => (
            <ListRow
              key={g.grantId}
              divider={i > 0}
              icon={g.role === "viewer" ? "eye-outline" : g.role === "guest" ? "time-outline" : "car-outline"}
              title={g.label ?? roleName(g.role)}
              subtitle={[
                roleName(g.role),
                g.expiresAt === null ? t("access.noEnd") : t("access.until", { date: date(g.expiresAt) }),
                ...(g.engineAllowed ? [t("access.engineOn")] : []),
                ...(g.pending ? [t("access.pendingApproval")] : []),
              ].join(" · ")}
              value={
                <View style={{ gap: theme.spacing.xs }}>
                  {g.pending && (
                    <Button
                      icon="checkmark-circle-outline"
                      title={t("access.approve")}
                      disabled={busy}
                      onPress={() => void change(() => approveShare(shareChangeDeps, id, g.grantId, prompt))}
                    />
                  )}
                  <Button
                    variant="outline"
                    title={t("access.revoke")}
                    disabled={busy}
                    onPress={() => revoke(g.grantId)}
                  />
                </View>
              }
            />
          ))}
        </Card>
      )}
      {access !== null && access.grants.length > 0 && (
        <Card>
          <Label variant="caption" muted>
            {t("access.locationIntro")}
          </Label>
          {access.grants.map((g) => (
            <Toggle
              key={g.grantId}
              label={t("access.locationFor", { name: g.label ?? roleName(g.role) })}
              value={g.locationAllowed}
              disabled={busy}
              onValueChange={(allowed) =>
                void change(() => setShareLocation(shareChangeDeps, id, g.grantId, allowed, prompt))
              }
            />
          ))}
        </Card>
      )}

      {access !== null && access.invites.length > 0 && (
        <>
          <SectionTitle>{t("access.pending")}</SectionTitle>
          <Card padded={false}>
            {access.invites.map((inv, i) => (
              <ListRow
                key={inv.inviteId}
                divider={i > 0}
                icon="mail-outline"
                title={inv.label ?? roleName(inv.role)}
                subtitle={`${roleName(inv.role)} · ${t("access.until", { date: date(inv.expiresAt) })}`}
                value={
                  <Button
                    variant="outline"
                    title={t("access.cancelInvite")}
                    disabled={busy}
                    onPress={() => void run(() => accessApi.cancelInvite(id, inv.inviteId))}
                  />
                }
              />
            ))}
          </Card>
        </>
      )}

      {fleets.map((f) => (
        <View key={f.linkId} style={{ gap: theme.spacing.xs }}>
          <SectionTitle>{`${t("access.fleets.title")}: ${f.orgName}`}</SectionTitle>
          <Label variant="caption" muted>
            {t("access.fleets.intro")}
          </Label>
          <Label variant="caption" muted>
            {[
              f.groupName === null
                ? t("access.fleets.noGroup")
                : t("access.fleets.group", { name: f.groupName }),
              f.yourRole === null
                ? t("access.fleets.notMember")
                : t("access.fleets.yourRole", { role: t(`orgs.role.${f.yourRole}`) }),
            ].join(" · ")}
          </Label>
          <Label variant="caption" muted>
            {t("access.fleets.keyHolders", { count: f.keyHolders.length })}
          </Label>
          {f.keyHolders.length === 0 ? (
            <Label muted>{t("access.fleets.nobody")}</Label>
          ) : (
            <Card padded={false}>
              {f.keyHolders.map((k, i) => (
                <ListRow
                  key={k.memberId}
                  divider={i > 0}
                  icon={k.engineAllowed ? "flash-outline" : "person-outline"}
                  title={k.label ?? t(`orgs.role.${k.role}`)}
                  subtitle={[
                    t(`orgs.role.${k.role}`),
                    k.commands.join(", "),
                    ...(k.engineAllowed ? [t("access.fleets.engineOn")] : []),
                    ...(k.keySlot ? [] : [t("access.fleets.noSlot")]),
                  ].join(" · ")}
                />
              ))}
            </Card>
          )}
          <Button
            variant="outline"
            icon="exit-outline"
            title={t("access.fleets.leave")}
            disabled={busy}
            onPress={() => leaveFleet(f.orgId)}
          />
        </View>
      ))}

      <SectionTitle>{t("access.create")}</SectionTitle>
      <Card>
        <Segmented
          value={draft.role}
          accessibilityLabel={t("access.title")}
          options={SHARE_ROLES.map((r) => ({ value: r, label: roleName(r) }))}
          onChange={(role) =>
            setDraft((d) => ({ ...d, role, locationAllowed: defaultLocationAllowed(role) }))
          }
        />
        <Label variant="caption" muted>
          {t(`access.roleHint.${draft.role}`)}
        </Label>
        {draft.role === "driver" && (
          <Toggle
            label={t("access.engine")}
            hint={t("access.engineHint")}
            value={draft.engineAllowed}
            onValueChange={(engineAllowed) => setDraft((d) => ({ ...d, engineAllowed }))}
          />
        )}
        <Toggle
          label={t("access.location")}
          hint={t("access.locationHint")}
          value={draft.locationAllowed}
          onValueChange={(locationAllowed) => setDraft((d) => ({ ...d, locationAllowed }))}
        />
        {draft.role === "guest" && (
          <View style={{ gap: theme.spacing.xs }}>
            <Label variant="caption" muted>
              {t("access.duration")}
            </Label>
            <Segmented
              value={String(draft.guestHours)}
              accessibilityLabel={t("access.duration")}
              options={GUEST_DURATIONS.map((h) => ({ value: String(h), label: hoursLabel(h) }))}
              onChange={(v) =>
                setDraft((d) => ({ ...d, guestHours: Number(v) as InviteDraft["guestHours"] }))
              }
            />
          </View>
        )}
        <Field
          label={t("access.label")}
          placeholder={t("access.labelHint")}
          value={draft.label}
          onChangeText={(label) => setDraft((d) => ({ ...d, label }))}
          maxLength={40}
          editable={!busy}
        />
        {draft.role === "driver" && draft.engineAllowed && (
          <>
            <Badge tone="warning" icon="warning-outline" text={t("access.engineOn")} />
            <Label variant="caption" muted>
              {t("access.approvalHint")}
            </Label>
          </>
        )}
      </Card>
      <Button
        icon="person-add-outline"
        title={t("access.create")}
        loading={busy}
        disabled={busy}
        onPress={() => void submit()}
      />
    </Screen>
  );
}
