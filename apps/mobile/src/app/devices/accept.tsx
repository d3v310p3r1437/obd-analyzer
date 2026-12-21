import { router } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { type AccessErrorKey, accessApi, accessErrorOf, parseInviteCode } from "../../access";
import type { SharedDevice } from "../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, Field, NotConfiguredCard, SignInCard } from "../../components/telematics-ui";
import { Button, Card, Label, Notice, Screen } from "../../components/ui";

/**
 * Accepting a car someone shared (docs/specs/access-control.md): the invitee pastes the code or the whole
 * message; only the code itself is sent.
 */
export default function AcceptInviteScreen() {
  const { t } = useTranslation();
  const session = useSession((s) => s.status);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AccessErrorKey | "invalid" | null>(null);
  const [done, setDone] = useState<SharedDevice | null>(null);

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("access.accept.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("access.accept.title")} back="back">
        <SignInCard text={t("access.signInNeeded")} />
      </Screen>
    );
  }

  const submit = async () => {
    const code = parseInviteCode(text);
    if (code === null) {
      setError("invalid");
      return;
    }
    setBusy(true);
    try {
      setDone(await accessApi.accept(code));
      setError(null);
      setText("");
    } catch (err) {
      setError(accessErrorOf(err));
    } finally {
      setBusy(false);
    }
  };

  if (done !== null) {
    return (
      <Screen title={t("access.accept.title")} back="back">
        <Notice tone="success" title={t("access.accept.done")}>
          <Label>
            {[done.vehicle?.make, done.vehicle?.model, done.vehicle?.year]
              .filter((v) => v != null)
              .join(" ") || done.deviceId}
          </Label>
          <Label variant="caption" muted>
            {t(`access.role.${done.role}`)}
          </Label>
        </Notice>
        <Button title={t("access.shared.open")} onPress={() => router.replace("/devices/shared")} />
      </Screen>
    );
  }

  return (
    <Screen title={t("access.accept.title")} back="back">
      <Label muted>{t("access.accept.intro")}</Label>
      {error !== null && (
        <ErrorCard>{error === "invalid" ? t("access.accept.invalid") : t(`access.error.${error}`)}</ErrorCard>
      )}
      <Card>
        <Field
          label={t("access.accept.code")}
          placeholder="inv_…"
          value={text}
          onChangeText={setText}
          autoCapitalize="none"
          multiline
          maxLength={500}
          editable={!busy}
        />
      </Card>
      <Button
        icon="checkmark"
        title={t("access.accept.submit")}
        loading={busy}
        disabled={busy || text.trim().length === 0}
        onPress={() => void submit()}
      />
    </Screen>
  );
}
