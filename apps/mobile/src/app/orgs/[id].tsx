import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Share, Text } from "react-native";
import type { OrgDetail, OrgDevice, OrgInvite, OrgMember, OrgRole } from "../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, Field, NotConfiguredCard, SignInCard } from "../../components/telematics-ui";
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
} from "../../components/ui";
import {
  type OrgErrorKey,
  addCar,
  assignableGroups,
  carTitle,
  engineCandidates,
  invitableRoles,
  inviteMember,
  managesOrg,
  memberChange,
  needsGroup,
  orgErrorOf,
  orgFlowDeps,
  transferOrg,
  orgsApi,
  parseCode,
  setEngine,
  showsFleetLocationNotice,
} from "../../orgs";
import { confirmAction } from "../../platform/confirm";
import { devicesStore, summarizeDevice, useDevices } from "../../telematics";
import { useTheme } from "../../theme/useTheme";

const NO_GROUP = "none";

/**
 * One fleet or workshop (docs/specs/access-control.md §6): its cars as the member's role sees them, and for
 * those who manage it groups, members, invites and the owner's own cars to add. A workshop redeems a car
 * owner's code here. Invite codes are shown once and never stored by the app.
 */
export default function OrgScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const session = useSession((s) => s.status);
  const myDevices = useDevices((s) => s.list);
  const [org, setOrg] = useState<OrgDetail | null>(null);
  const [cars, setCars] = useState<OrgDevice[]>([]);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [invites, setInvites] = useState<OrgInvite[]>([]);
  const [error, setError] = useState<OrgErrorKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ title: string; token: string; hint: string; message: string } | null>(
    null,
  );
  const [draft, setDraft] = useState<{ role: OrgRole | null; groupIds: string[]; label: string }>({
    role: null,
    groupIds: [],
    label: "",
  });
  const [groupName, setGroupName] = useState("");
  const [carGroup, setCarGroup] = useState<string>(NO_GROUP);
  const [serviceCode, setServiceCode] = useState("");
  const [editing, setEditing] = useState<{ memberId: string; role: OrgRole; groupIds: string[] } | null>(
    null,
  );

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const o = await orgsApi.get(id);
      setOrg(o);
      setCars(await orgsApi.devices(id));
      const invitable = invitableRoles(o.kind, o.role).length > 0;
      setMembers(invitable ? await orgsApi.members(id) : []);
      setInvites(invitable ? await orgsApi.invites(id) : []);
      setError(null);
    } catch (err) {
      setError(orgErrorOf(err));
    }
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      if (!BACKEND_CONFIGURED || session !== "signed_in") return;
      void load();
      void devicesStore.getState().loadList();
    }, [load, session]),
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("orgs.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in" || !id) {
    return (
      <Screen title={t("orgs.title")} back="back">
        <SignInCard text={t("orgs.signInNeeded")} />
      </Screen>
    );
  }
  if (org === null) {
    return (
      <Screen title={t("orgs.title")} back="back">
        {error !== null ? (
          <ErrorCard>{t(`orgs.error.${error}`)}</ErrorCard>
        ) : (
          <ActivityIndicator color={theme.colors.primary} />
        )}
      </Screen>
    );
  }

  const manages = managesOrg(org.role);
  const isFleet = org.kind === "fleet";
  const roles = invitableRoles(org.kind, org.role);
  const inviteRole = draft.role !== null && roles.includes(draft.role) ? draft.role : (roles[0] ?? null);
  const groupsToAssign = assignableGroups(org.groups, org.role, org.groupIds);
  // Fleet managers put everyone they invite or edit in one of their groups (the server requires it).
  const groupRequired = needsGroup(org.kind, org.role);
  const inviteMissingGroup = groupRequired && draft.groupIds.length === 0;
  const groupLabel = (gid: string | null) =>
    gid === null ? t("orgs.groups.none") : (org.groups.find((g) => g.groupId === gid)?.name ?? "?");
  const date = (ms: number) => new Date(ms).toLocaleString(i18n.language);
  const prompt = { message: t("orgs.confirmPrompt"), cancelLabel: t("orgs.cancel") };
  const inOrg = new Set(cars.map((c) => c.deviceId));
  // Cars the signed-in user owns: only their owner turns engine start on for a member.
  const ownCars = new Set(myDevices.devices.map((d) => d.id));
  const addable = myDevices.devices
    .map((d) => summarizeDevice(d, myDevices.vehicles))
    .filter((d) => d.active && !inOrg.has(d.id));

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      setError(null);
    } catch (err) {
      setError(orgErrorOf(err));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const invite = async () => {
    if (inviteRole === null) return;
    setBusy(true);
    setCode(null);
    const r = await inviteMember(orgFlowDeps, org.orgId, { ...draft, role: inviteRole }, prompt);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setError(null);
    setCode({
      title: t("orgs.invite.codeTitle"),
      token: r.value.token,
      hint: t("orgs.invite.codeHint"),
      message: t("orgs.invite.shareMessage", { name: org.name, code: r.value.token }),
    });
    setDraft((d) => ({ ...d, label: "" }));
    void load();
  };

  const add = async (deviceId: string) => {
    setBusy(true);
    const r = await addCar(orgFlowDeps, org.orgId, deviceId, carGroup === NO_GROUP ? null : carGroup, prompt);
    setBusy(false);
    if (!r.ok) setError(r.error);
    else setError(null);
    void load();
  };

  const toggleEngine = async (deviceId: string, memberId: string, allowed: boolean) => {
    setBusy(true);
    const r = await setEngine(orgFlowDeps, org.orgId, deviceId, memberId, allowed, {
      message: t(allowed ? "orgs.engine.confirmOn" : "orgs.engine.confirmOff"),
      cancelLabel: t("orgs.cancel"),
    });
    setBusy(false);
    setError(r.ok ? null : r.error);
    void load();
  };

  const editedMember =
    editing === null ? null : (members.find((m) => m.memberId === editing.memberId) ?? null);
  const saveMember = () => {
    if (editing === null || editedMember === null) return;
    const change = memberChange(editedMember, editing);
    if (change === null) {
      setEditing(null);
      return;
    }
    void run(async () => {
      await orgsApi.updateMember(org.orgId, editing.memberId, change);
      setEditing(null);
    });
  };

  const redeem = () => {
    const token = parseCode("svc", serviceCode);
    if (token === null) {
      setError("invalid_code");
      return;
    }
    void run(async () => {
      await orgsApi.redeemService(org.orgId, token);
      setServiceCode("");
    });
  };

  const confirm = (title: string, message: string, label: string, action: () => Promise<unknown>) =>
    confirmAction({
      title,
      message,
      cancelLabel: t("orgs.cancel"),
      confirmLabel: label,
      destructive: true,
      onConfirm: () => void run(action),
    });

  const leave = () =>
    confirm(t("orgs.leaveTitle"), t("orgs.leaveText"), t("orgs.leave"), async () => {
      await orgsApi.removeMember(org.orgId, org.memberId);
      router.back();
    });
  /** The owner hands the organization to this admin (phone gate and `org:<org>:transfer` proof). */
  const transfer = (memberId: string) =>
    confirmAction({
      title: t("orgs.transfer.title"),
      message: t("orgs.transfer.text"),
      cancelLabel: t("orgs.cancel"),
      confirmLabel: t("orgs.transfer.confirm"),
      destructive: true,
      onConfirm: () =>
        void (async () => {
          setBusy(true);
          const r = await transferOrg(orgFlowDeps, org.orgId, memberId, {
            message: t("orgs.transfer.prompt"),
            cancelLabel: t("orgs.cancel"),
          });
          setBusy(false);
          setError(r.ok ? null : r.error);
          if (r.ok) setEditing(null);
          void load();
        })(),
    });
  const closeOrg = () =>
    confirm(t("orgs.closeTitle"), t("orgs.closeText"), t("orgs.close"), async () => {
      await orgsApi.close(org.orgId);
      router.back();
    });

  return (
    <Screen
      title={org.name}
      subtitle={`${t(`orgs.kind.${org.kind}`)} · ${t(`orgs.role.${org.role}`)}`}
      back="back"
    >
      {error !== null && <ErrorCard>{t(`orgs.error.${error}`)}</ErrorCard>}

      {showsFleetLocationNotice(org.kind, org.role) && (
        <Notice tone="info" title={t("orgs.locationNotice.title")}>
          {t("orgs.locationNotice.text")}
        </Notice>
      )}

      {code !== null && (
        <Notice
          tone="success"
          title={code.title}
          action={
            <Button
              icon="share-outline"
              title={t("orgs.shareCode")}
              onPress={() => void Share.share({ message: code.message })}
            />
          }
        >
          <Text
            selectable
            accessibilityLabel={code.title}
            style={{ ...theme.typography.label, color: theme.colors.text, fontFamily: "monospace" }}
          >
            {code.token}
          </Text>
          <Label variant="caption" muted>
            {code.hint}
          </Label>
        </Notice>
      )}

      <SectionTitle>{t("orgs.cars.title", { count: cars.length })}</SectionTitle>
      {cars.length === 0 && (
        <Label muted>{t(isFleet ? "orgs.cars.emptyFleet" : "orgs.cars.emptyWorkshop")}</Label>
      )}
      {cars.map((c) => (
        <Card key={c.linkId}>
          <Label variant="heading">{carTitle(c)}</Label>
          <Label variant="caption" muted>
            {[
              c.deviceId,
              ...(isFleet ? [groupLabel(c.groupId)] : []),
              t(`devices.status.${c.status}`, { defaultValue: c.status }),
              ...(c.expiresAt !== null ? [t("orgs.until", { date: date(c.expiresAt) })] : []),
            ].join(" · ")}
          </Label>
          {c.latest?.dtcs != null && (
            <Label variant="caption" muted>
              {c.latest.dtcs.length === 0
                ? t("orgs.cars.noDtcs")
                : t("orgs.cars.dtcs", { list: c.latest.dtcs.join(", ") })}
            </Label>
          )}
          {c.latest?.batteryMv !== undefined && (
            <Label variant="caption" muted>
              {t("orgs.cars.battery", { volts: (c.latest.batteryMv / 1000).toFixed(1) })}
            </Label>
          )}
          {!c.keySlot && <Badge tone="warning" icon="key-outline" text={t("orgs.cars.noKeySlot")} />}
          {c.kind === "fleet" && ownCars.has(c.deviceId) && (
            <>
              <Label variant="caption">{t("orgs.engine.title")}</Label>
              <Label variant="caption" muted>
                {t("orgs.engine.intro")}
              </Label>
              {engineCandidates(members, c.groupId).length === 0 && (
                <Label variant="caption" muted>
                  {t("orgs.engine.nobody")}
                </Label>
              )}
              {engineCandidates(members, c.groupId).map((m) => (
                <Toggle
                  key={m.memberId}
                  label={m.label ?? t(`orgs.role.${m.role}`)}
                  hint={t(`orgs.role.${m.role}`)}
                  value={c.engineMemberIds?.includes(m.memberId) === true}
                  disabled={busy}
                  onValueChange={(on) => void toggleEngine(c.deviceId, m.memberId, on)}
                />
              ))}
              {(c.engineMemberIds?.length ?? 0) > 0 && (
                <Badge
                  tone="warning"
                  icon="warning-outline"
                  text={t("orgs.engine.count", { count: c.engineMemberIds?.length ?? 0 })}
                />
              )}
            </>
          )}
          {c.commands.length > 0 && (
            <Button
              icon="key-outline"
              title={t("orgs.cars.control")}
              onPress={() =>
                router.push({ pathname: "/devices/remote/[id]", params: { id: c.deviceId, org: org.orgId } })
              }
            />
          )}
          {manages && (
            <Button
              variant="outline"
              title={t(c.kind === "service" ? "orgs.cars.endService" : "orgs.cars.remove")}
              disabled={busy}
              onPress={() =>
                confirm(t("orgs.cars.removeTitle"), t("orgs.cars.removeText"), t("orgs.cars.remove"), () =>
                  orgsApi.removeDevice(org.orgId, c.deviceId),
                )
              }
            />
          )}
        </Card>
      ))}

      {!isFleet && (
        <Card>
          <Label variant="heading">{t("orgs.service.redeemTitle")}</Label>
          <Label variant="caption" muted>
            {t("orgs.service.redeemIntro")}
          </Label>
          <Field
            label={t("orgs.service.code")}
            value={serviceCode}
            onChangeText={setServiceCode}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
          />
          <Button
            icon="enter-outline"
            title={t("orgs.service.redeem")}
            disabled={busy || serviceCode.trim().length === 0}
            onPress={redeem}
          />
        </Card>
      )}

      {isFleet && manages && (
        <>
          <SectionTitle>{t("orgs.addCar.title")}</SectionTitle>
          <Card>
            <Label variant="caption" muted>
              {t("orgs.addCar.intro")}
            </Label>
            {org.groups.length > 0 && (
              <Segmented
                value={carGroup}
                accessibilityLabel={t("orgs.groups.title")}
                options={[
                  { value: NO_GROUP, label: t("orgs.groups.none") },
                  ...org.groups.map((g) => ({ value: g.groupId, label: g.name })),
                ]}
                onChange={setCarGroup}
              />
            )}
            {addable.length === 0 && <Label muted>{t("orgs.addCar.none")}</Label>}
            {addable.map((d) => (
              <ListRow
                key={d.id}
                icon="car-outline"
                title={d.vehicleName ?? d.id}
                subtitle={d.id}
                value={<Button title={t("orgs.addCar.add")} disabled={busy} onPress={() => void add(d.id)} />}
              />
            ))}
          </Card>

          <SectionTitle>{t("orgs.groups.title")}</SectionTitle>
          <Card>
            {org.groups.length === 0 && <Label muted>{t("orgs.groups.empty")}</Label>}
            {org.groups.map((g) => (
              <Label key={g.groupId}>{g.name}</Label>
            ))}
            <Field
              label={t("orgs.groups.new")}
              value={groupName}
              onChangeText={setGroupName}
              maxLength={80}
              editable={!busy}
            />
            <Button
              variant="outline"
              icon="add"
              title={t("orgs.groups.add")}
              disabled={busy || groupName.trim().length === 0}
              onPress={() =>
                void run(async () => {
                  await orgsApi.createGroup(org.orgId, groupName.trim().slice(0, 80));
                  setGroupName("");
                })
              }
            />
          </Card>
        </>
      )}

      {roles.length > 0 && (
        <>
          <SectionTitle>{t("orgs.members.title", { count: members.length })}</SectionTitle>
          <Card padded={false}>
            {members.map((m, i) => (
              <ListRow
                key={m.memberId}
                divider={i > 0}
                icon={m.you ? "person-circle-outline" : "person-outline"}
                title={m.you ? t("orgs.members.you") : (m.label ?? t(`orgs.role.${m.role}`))}
                subtitle={[
                  t(`orgs.role.${m.role}`),
                  ...(isFleet && m.groupIds.length > 0 ? [m.groupIds.map(groupLabel).join(", ")] : []),
                ].join(" · ")}
                {...(!m.you && roles.includes(m.role)
                  ? {
                      onPress: () =>
                        setEditing({ memberId: m.memberId, role: m.role, groupIds: [...m.groupIds] }),
                      value: (
                        <Label variant="caption" muted>
                          {t("orgs.members.edit")}
                        </Label>
                      ),
                    }
                  : {})}
              />
            ))}
          </Card>

          {editing !== null && editedMember !== null && (
            <Card>
              <Label variant="heading">
                {t("orgs.members.editTitle", {
                  name: editedMember.label ?? t(`orgs.role.${editedMember.role}`),
                })}
              </Label>
              <Segmented<OrgRole>
                value={editing.role}
                accessibilityLabel={t("orgs.invite.role")}
                options={roles.map((r) => ({ value: r, label: t(`orgs.role.${r}`) }))}
                onChange={(role) => setEditing((e) => (e === null ? e : { ...e, role }))}
              />
              <Label variant="caption" muted>
                {t(`orgs.roleHint.${editing.role}`)}
              </Label>
              {isFleet &&
                groupsToAssign.map((g) => (
                  <Toggle
                    key={g.groupId}
                    label={g.name}
                    value={editing.groupIds.includes(g.groupId)}
                    onValueChange={(on) =>
                      setEditing((e) =>
                        e === null
                          ? e
                          : {
                              ...e,
                              groupIds: on
                                ? [...e.groupIds, g.groupId]
                                : e.groupIds.filter((x) => x !== g.groupId),
                            },
                      )
                    }
                  />
                ))}
              <Label variant="caption" muted>
                {t("orgs.members.editHint")}
              </Label>
              {groupRequired && editing.groupIds.length === 0 && (
                <Label variant="caption" muted>
                  {t("orgs.invite.pickGroup")}
                </Label>
              )}
              <Button
                icon="checkmark"
                title={t("orgs.members.save")}
                disabled={busy || (groupRequired && editing.groupIds.length === 0)}
                onPress={saveMember}
              />
              {org.role === "owner" && editedMember.role === "admin" && (
                <>
                  <Button
                    variant="outline"
                    icon="swap-horizontal-outline"
                    title={t("orgs.transfer.open")}
                    disabled={busy}
                    onPress={() => transfer(editedMember.memberId)}
                  />
                  <Label variant="caption" muted>
                    {t("orgs.transfer.hint")}
                  </Label>
                </>
              )}
              <Button
                variant="outline"
                title={t("orgs.members.remove")}
                disabled={busy}
                onPress={() =>
                  confirm(
                    t("orgs.members.removeTitle"),
                    t("orgs.members.removeText"),
                    t("orgs.members.remove"),
                    async () => {
                      await orgsApi.removeMember(org.orgId, editedMember.memberId);
                      setEditing(null);
                    },
                  )
                }
              />
              <Button
                variant="ghost"
                title={t("orgs.cancel")}
                disabled={busy}
                onPress={() => setEditing(null)}
              />
            </Card>
          )}

          {invites.length > 0 && (
            <>
              <SectionTitle>{t("orgs.invite.pending")}</SectionTitle>
              <Card padded={false}>
                {invites.map((inv, i) => (
                  <ListRow
                    key={inv.inviteId}
                    divider={i > 0}
                    icon="mail-outline"
                    title={inv.label ?? t(`orgs.role.${inv.role}`)}
                    subtitle={`${t(`orgs.role.${inv.role}`)} · ${t("orgs.until", { date: date(inv.expiresAt) })}`}
                    value={
                      <Button
                        variant="outline"
                        title={t("orgs.invite.cancel")}
                        disabled={busy}
                        onPress={() => void run(() => orgsApi.cancelInvite(org.orgId, inv.inviteId))}
                      />
                    }
                  />
                ))}
              </Card>
            </>
          )}

          <SectionTitle>{t("orgs.invite.title")}</SectionTitle>
          <Card>
            {inviteRole !== null && (
              <Segmented
                value={inviteRole}
                accessibilityLabel={t("orgs.invite.role")}
                options={roles.map((r) => ({ value: r, label: t(`orgs.role.${r}`) }))}
                onChange={(role) => setDraft((d) => ({ ...d, role }))}
              />
            )}
            {inviteRole !== null && (
              <Label variant="caption" muted>
                {t(`orgs.roleHint.${inviteRole}`)}
              </Label>
            )}
            {isFleet &&
              groupsToAssign.map((g) => (
                <Toggle
                  key={g.groupId}
                  label={g.name}
                  value={draft.groupIds.includes(g.groupId)}
                  onValueChange={(on) =>
                    setDraft((d) => ({
                      ...d,
                      groupIds: on ? [...d.groupIds, g.groupId] : d.groupIds.filter((x) => x !== g.groupId),
                    }))
                  }
                />
              ))}
            {isFleet && groupsToAssign.length === 0 && (
              <Label variant="caption" muted>
                {t("orgs.invite.noGroups")}
              </Label>
            )}
            {inviteMissingGroup && groupsToAssign.length > 0 && (
              <Label variant="caption" muted>
                {t("orgs.invite.pickGroup")}
              </Label>
            )}
            <Field
              label={t("orgs.invite.label")}
              placeholder={t("orgs.invite.labelHint")}
              value={draft.label}
              onChangeText={(label) => setDraft((d) => ({ ...d, label }))}
              maxLength={40}
              editable={!busy}
            />
          </Card>
          <Button
            icon="person-add-outline"
            title={t("orgs.invite.submit")}
            loading={busy}
            disabled={busy || inviteRole === null || inviteMissingGroup}
            onPress={() => void invite()}
          />
        </>
      )}

      {org.role === "owner" ? (
        <Button variant="outline" title={t("orgs.close")} disabled={busy} onPress={closeOrg} />
      ) : (
        <Button variant="outline" title={t("orgs.leave")} disabled={busy} onPress={leave} />
      )}
    </Screen>
  );
}
