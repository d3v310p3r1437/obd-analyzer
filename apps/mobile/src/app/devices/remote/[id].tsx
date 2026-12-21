import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../../platform/confirm";
import { ActivityIndicator, Platform, View } from "react-native";
import { BACKEND_CONFIGURED, maskPhone, useSession } from "../../../auth";
import {
  ErrorCard,
  Field,
  NotConfiguredCard,
  SignInCard,
  useAgeText,
  useNow,
} from "../../../components/telematics-ui";
import { Button, Card, Label, Notice, Screen, type IconName } from "../../../components/ui";
import { type AccessErrorKey, accessApi, accessErrorOf } from "../../../access";
import type { SharedDeviceDetail } from "../../../api/schemas";
import { MapView } from "../../../map/MapView";
import {
  type CommandAvailability,
  type CommandCode,
  SMS_COMMANDS,
  commandAvailability,
  describeCurrent,
  reasonKey,
  remoteStore,
  statusKey,
  useRemote,
} from "../../../remote";
import { devicesStore, useDevices } from "../../../telematics";
import { useTheme } from "../../../theme/useTheme";

/** Icon and emphasis per command: actions that open or start the car stand out as "danger". */
const COMMAND_STYLE: Partial<
  Record<CommandCode, { icon: IconName; variant: "primary" | "secondary" | "danger" }>
> = {
  STATUS: { icon: "information-circle-outline", variant: "secondary" },
  LOCATE: { icon: "locate-outline", variant: "secondary" },
  LOCK: { icon: "lock-closed-outline", variant: "primary" },
  UNLOCK: { icon: "lock-open-outline", variant: "danger" },
  MIRROR_FOLD: { icon: "contract-outline", variant: "secondary" },
  MIRROR_UNFOLD: { icon: "expand-outline", variant: "secondary" },
  ENGINE_START: { icon: "power", variant: "danger" },
  ENGINE_STOP: { icon: "stop-circle-outline", variant: "secondary" },
};

/**
 * Remote control of one T2 device (P4-05): command buttons, status tracking and the SMS fallback. With
 * `?shared=1` the same screen serves a car someone shared with this user (docs/specs/access-control.md):
 * only the commands the share allows, no SMS fallback (its key is the owner's).
 */
export default function RemoteControlScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { id, shared } = useLocalSearchParams<{ id: string; shared?: string }>();
  const isShared = shared === "1";
  const [sharedDetail, setSharedDetail] = useState<SharedDeviceDetail | null>(null);
  const [sharedError, setSharedError] = useState<AccessErrorKey | null>(null);
  const session = useSession((s) => s.status);
  const detail = useDevices((s) => s.detail);
  const remote = useRemote((s) => s);
  const now = useNow(5_000);
  const age = useAgeText();
  const [phoneInput, setPhoneInput] = useState("");
  const [replyInput, setReplyInput] = useState("");

  useFocusEffect(
    useCallback(() => {
      if (!BACKEND_CONFIGURED || session !== "signed_in" || !id) return;
      if (isShared) {
        accessApi
          .sharedDetail(id)
          .then((d) => {
            setSharedDetail(d);
            setSharedError(null);
          })
          .catch((err: unknown) => setSharedError(accessErrorOf(err)));
      } else if (devicesStore.getState().detail.deviceId !== id) {
        void devicesStore.getState().loadDetail(id);
      }
      void remoteStore.getState().open(id);
    }, [id, session, isShared]),
  );

  const sharedHere = isShared && sharedDetail?.deviceId === id ? sharedDetail : null;
  const device = isShared ? (sharedHere?.device ?? null) : detail.deviceId === id ? detail.device : null;
  const latest = isShared ? (sharedHere?.latest ?? null) : detail.deviceId === id ? detail.latest : null;
  const allowed = useMemo(
    () => (sharedHere === null ? undefined : new Set(sharedHere.commands as CommandCode[])),
    [sharedHere],
  );
  const current = remote.deviceId === id ? remote.current : null;
  const busy = current?.phase === "step_up" || current?.phase === "sending" || current?.phase === "tracking";

  const buttons = useMemo(
    () =>
      device
        ? commandAvailability({
            deviceStatus: device.status,
            locationConsent: device.locationConsent,
            busy,
            stepUp: remote.stepUp,
            remoteStart: remote.remoteStart,
            unsupported: new Set(remote.unsupported),
            lastRemoteStartAt: remote.lastRemoteStartAt,
            telemetry: latest ? { at: latest.ts, speedKmh: latest.speedKmh, motion: latest.motion } : null,
            now,
            ...(allowed === undefined ? {} : { allowed }),
          })
        : [],
    [
      device,
      latest,
      allowed,
      busy,
      remote.stepUp,
      remote.remoteStart,
      remote.unsupported,
      remote.lastRemoteStartAt,
      now,
    ],
  );
  const currentView = current ? describeCurrent(current) : null;

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("remote.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("remote.title")} back="back">
        <SignInCard text={t("remote.signInNeeded")} />
      </Screen>
    );
  }
  if (!id) return null;

  const commandName = (code: CommandCode) => t(`remote.command.${code}`);
  const prompt = (code: CommandCode) => ({
    message: t("remote.stepUpPrompt", { command: commandName(code) }),
    cancelLabel: t("remote.stepUpCancel"),
  });

  const press = (b: CommandAvailability) => {
    if (!b.confirmDialog) {
      void remoteStore.getState().send(b.code, { prompt: prompt(b.code) });
      return;
    }
    confirmAction({
      title: t(`remote.confirm.title.${b.code}`),
      message: t(`remote.confirm.text.${b.code}`),
      cancelLabel: t("remote.confirm.cancel"),
      confirmLabel: t(`remote.confirm.button.${b.code}`),
      destructive: true,
      onConfirm: () =>
        void remoteStore.getState().send(b.code, {
          // The button itself is the user's garage acknowledgement (SECURITY.md §2 proposal 4).
          ...(b.code === "ENGINE_START" ? { garageAck: true } : {}),
          prompt: prompt(b.code),
        }),
    });
  };

  const sms = remote.deviceId === id ? remote.sms : null;
  const smsReady =
    !!sms && sms.configured && sms.phone !== null && sms.available && !sms.busy && remote.stepUp === "ready";
  // The SMS fallback works without the server: it does not wait for the device to load.
  const smsCommands = SMS_COMMANDS.filter(
    (code) =>
      !remote.unsupported.includes(code) && !(code === "ENGINE_STOP" && remote.remoteStart === "absent"),
  );
  const toneColor =
    currentView?.tone === "success"
      ? theme.colors.severityLow
      : currentView?.tone === "failure"
        ? theme.colors.severityCritical
        : theme.colors.severityInfo;

  return (
    <Screen title={t("remote.title")} back="back">
      <Label variant="caption" muted>
        {t("remote.intro")}
      </Label>

      {current && currentView && (
        <Card>
          <Label variant="heading">{t("remote.current")}</Label>
          <View
            style={{ borderLeftWidth: 4, borderLeftColor: toneColor, paddingLeft: theme.spacing.md, gap: 2 }}
          >
            <Label>
              {t(currentView.commandKey)}: {t(currentView.statusKey)}
            </Label>
            {currentView.reasonKey && <Label>{t(currentView.reasonKey)}</Label>}
            {currentView.reasonKey === "remote.reason.generic" && current.view?.reason && (
              <Label variant="caption" muted>
                {t("remote.reasonCode", { code: current.view.reason.slice(0, 40) })}
              </Label>
            )}
            {currentView.errorKey && <Label>{t(currentView.errorKey)}</Label>}
            {currentView.retryAfterSeconds !== null && (
              <Label variant="caption" muted>
                {t("remote.retryAfter", { seconds: currentView.retryAfterSeconds })}
              </Label>
            )}
            {currentView.result.map((line) => (
              <Label key={line.key}>{t(line.key, line.params ?? {})}</Label>
            ))}
            {busy && <ActivityIndicator color={theme.colors.primary} />}
          </View>
          {currentView.position && (
            <MapView position={currentView.position} at={current.view?.updatedAt ?? null} />
          )}
          {currentView.canRetry && (
            <Button
              variant="secondary"
              icon="refresh"
              title={t("remote.retry")}
              onPress={() => void remoteStore.getState().retry()}
            />
          )}
          {currentView.canRefresh && (
            <Button
              variant="outline"
              icon="sync"
              title={t("remote.refresh")}
              onPress={() => void remoteStore.getState().refresh()}
            />
          )}
          {currentView.canDismiss && !busy && (
            <Button
              variant="ghost"
              title={t("remote.close")}
              onPress={() => remoteStore.getState().dismiss()}
            />
          )}
        </Card>
      )}

      {sharedHere && (
        <Notice tone="info">
          {t("access.shared.asRole", {
            role: t(`access.role.${sharedHere.role}`),
            until:
              sharedHere.expiresAt === null
                ? t("access.noEnd")
                : t("access.until", { date: new Date(sharedHere.expiresAt).toLocaleString(i18n.language) }),
          })}
        </Notice>
      )}

      {!device &&
        (isShared && sharedError !== null ? (
          <ErrorCard>{t(`access.error.${sharedError}`)}</ErrorCard>
        ) : !isShared && detail.deviceId === id && detail.status === "error" && detail.error ? (
          <ErrorCard>{t(`devices.error.${detail.error}`)}</ErrorCard>
        ) : (
          <ActivityIndicator color={theme.colors.primary} />
        ))}

      {device && (
        <Card>
          <Label variant="heading">{t("remote.commands")}</Label>
          {buttons
            .filter((b) => b.visible)
            .map((b) => (
              <View key={b.code} style={{ gap: theme.spacing.xs }}>
                <Button
                  variant={COMMAND_STYLE[b.code]?.variant ?? "secondary"}
                  icon={COMMAND_STYLE[b.code]?.icon}
                  title={commandName(b.code)}
                  disabled={!b.enabled}
                  onPress={() => press(b)}
                />
                {b.disabledReason && (
                  <Label variant="caption" muted>
                    {t(`remote.disabled.${b.disabledReason}`)}
                  </Label>
                )}
                {b.warnings.map((w) => (
                  <Notice key={w} tone="warning">
                    {t(`remote.warning.${w}`)}
                  </Notice>
                ))}
                {b.stepUp && b.enabled && (
                  <Label variant="caption" muted>
                    {t("remote.stepUpNeeded")}
                  </Label>
                )}
              </View>
            ))}
        </Card>
      )}

      {isShared && (
        <Notice tone="info" title={t("remote.sms.title")}>
          {t("access.shared.smsOwnerOnly")}
        </Notice>
      )}
      {!isShared && Platform.OS === "web" && (
        <Notice tone="info" title={t("remote.sms.title")}>
          {t("remote.sms.webOnly")}
        </Notice>
      )}
      {!isShared && sms && Platform.OS !== "web" && (
        <Card>
          <Label variant="heading">{t("remote.sms.title")}</Label>
          <Label variant="caption" muted>
            {t("remote.sms.intro")}
          </Label>
          {sms.configured ? (
            <Label>{t("remote.sms.configured")}</Label>
          ) : (
            <>
              <Label>{t("remote.sms.notConfigured")}</Label>
              <Label variant="caption" muted>
                {t(`remote.sms.keyState.${sms.keyState}`)}
              </Label>
            </>
          )}
          {(sms.keyState === "missing" || sms.keyState === "rotated") && (
            <Button
              title={t("remote.sms.setupKey")}
              disabled={sms.busy || remote.stepUp !== "ready"}
              onPress={() =>
                void remoteStore.getState().setupSmsKey({
                  message: t("remote.sms.setupKeyPrompt"),
                  cancelLabel: t("remote.stepUpCancel"),
                })
              }
            />
          )}
          {!sms.available && <Label muted>{t("remote.sms.unavailable")}</Label>}
          <Label>
            {sms.phone
              ? t("remote.sms.phone", { phone: maskPhone(sms.phone) })
              : t("remote.sms.phoneMissing")}
          </Label>
          <Field
            label={t("remote.sms.phoneLabel")}
            placeholder={t("remote.sms.phonePlaceholder")}
            keyboardType="phone-pad"
            textContentType="none"
            autoComplete="off"
            value={phoneInput}
            onChangeText={setPhoneInput}
          />
          <Button
            title={t("remote.sms.phoneSave")}
            disabled={phoneInput.trim() === ""}
            onPress={() =>
              void remoteStore
                .getState()
                .savePhone(phoneInput)
                .then((ok) => {
                  if (ok) setPhoneInput("");
                })
            }
          />
          {sms.phone && (
            <Button
              title={t("remote.sms.phoneClear")}
              onPress={() => void remoteStore.getState().clearPhone()}
            />
          )}
          {remote.stepUp === "not_enrolled" && (
            <Label variant="caption" muted>
              {t("remote.disabled.step_up_not_enrolled")}
            </Label>
          )}
          {smsCommands.map((code) => (
            <Button
              key={code}
              title={t("remote.sms.send", { command: commandName(code) })}
              disabled={!smsReady}
              onPress={() => void remoteStore.getState().sendSms(code, prompt(code))}
            />
          ))}
          <Label variant="caption" muted>
            {t("remote.sms.estNotOverSms")}
          </Label>
          {sms.error && <ErrorCard>{t(`remote.sms.error.${sms.error}`)}</ErrorCard>}
          {sms.pending && (
            <>
              <Label>
                {t("remote.sms.pending", {
                  ctr: sms.pending.ctr,
                  command: commandName(sms.pending.command),
                  state: t(`remote.sms.composed.${sms.pending.composed}`),
                })}
              </Label>
              <Field
                label={t("remote.sms.replyLabel")}
                autoCapitalize="none"
                value={replyInput}
                onChangeText={setReplyInput}
              />
              <Button
                title={t("remote.sms.replyCheck")}
                disabled={replyInput.trim() === ""}
                onPress={() => void remoteStore.getState().checkReply(replyInput)}
              />
              {sms.reply &&
                (sms.reply.ok ? (
                  <>
                    <Label>{t(`remote.sms.replyStatus.${sms.reply.status}`)}</Label>
                    {sms.reply.data !== "-" && (
                      <Label variant="caption" muted>
                        {t("remote.sms.replyData", { data: sms.reply.data })}
                      </Label>
                    )}
                  </>
                ) : (
                  <ErrorCard>{t(`remote.sms.replyError.${sms.reply.error}`)}</ErrorCard>
                ))}
            </>
          )}
        </Card>
      )}

      <Card>
        <Label variant="heading">{t("remote.history")}</Label>
        {remote.history.items.length === 0 && <Label muted>{t("remote.historyEmpty")}</Label>}
        {remote.history.items.slice(0, 10).map((item) => {
          const reason = reasonKey(item.reason);
          return (
            <View key={item.commandId} style={{ gap: 2 }}>
              <Label>
                {t(`remote.command.${item.command}`, { defaultValue: item.command })}:{" "}
                {t(statusKey(item.status))}
              </Label>
              {reason && (
                <Label variant="caption" muted>
                  {t(reason)}
                </Label>
              )}
              <Label variant="caption" muted>
                {new Date(item.createdAt).toLocaleString()} ({age(item.createdAt, now)})
              </Label>
            </View>
          );
        })}
      </Card>
    </Screen>
  );
}
