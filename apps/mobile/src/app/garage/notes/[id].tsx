import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { BACKEND_CONFIGURED } from "../../../auth";
import { Field } from "../../../components/telematics-ui";
import { Button, Card, Label, Notice, Screen } from "../../../components/ui";
import { confirmAction } from "../../../platform/confirm";
import {
  MAX_NOTES,
  MAX_TITLE,
  type ServiceNote,
  type ServiceNoteFieldError,
  serviceNotes,
  useServiceNotes,
} from "../../../service-notes";
import { useGarage } from "../../../store/garage";
import { useTheme } from "../../../theme/useTheme";

/** Today on the phone's own calendar, YYYY-MM-DD. */
function today(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** "" -> null, digits (spaces and commas allowed) -> number, anything else -> NaN (shown as invalid). */
function parseWhole(text: string): number | null {
  const s = text.replace(/[\s,]/g, "");
  if (s === "") return null;
  return /^\d{1,13}$/.test(s) ? Number(s) : Number.NaN;
}

interface Draft {
  date: string;
  km: string;
  title: string;
  cost: string;
  notes: string;
}

const emptyDraft = (): Draft => ({ date: today(), km: "", title: "", cost: "", notes: "" });
const draftOf = (n: ServiceNote): Draft => ({
  date: n.date,
  km: n.odometerKm === null ? "" : String(n.odometerKm),
  title: n.title,
  cost: n.costMnt === null ? "" : String(n.costMnt),
  notes: n.notes ?? "",
});

/**
 * Service history of one garage vehicle (service-notes/): what was done, when, at what odometer and cost.
 * Kept on the phone and, when signed in, in the account.
 */
export default function ServiceNotesScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const vehicle = useGarage((s) => s.vehicles.find((v) => v.id === id) ?? null);
  const all = useServiceNotes((s) => s.notes);
  const pendingIds = useServiceNotes((s) => s.pendingIds);
  const notices = useServiceNotes((s) => s.notices);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editing, setEditing] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<ServiceNoteFieldError | null>(null);
  const [busy, setBusy] = useState(false);

  if (!id || vehicle === null) {
    return (
      <Screen title={t("serviceNotes.title")} back="back">
        <Label muted>{t("garage.vehicle.missing")}</Label>
      </Screen>
    );
  }
  const notes = all.filter((n) => n.vehicleId === id);
  const number = (n: number) => n.toLocaleString(i18n.language);

  const save = async () => {
    const odometerKm = parseWhole(draft.km);
    const costMnt = parseWhole(draft.cost);
    const input = { date: draft.date.trim(), odometerKm, title: draft.title, notes: draft.notes, costMnt };
    setBusy(true);
    try {
      const result = editing
        ? await serviceNotes.getState().update(editing, input)
        : await serviceNotes.getState().add(id, input);
      if (!result.ok) return setInvalid(result.field);
      setInvalid(null);
      setEditing(null);
      setDraft(emptyDraft());
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = (note: ServiceNote) =>
    confirmAction({
      title: t("serviceNotes.deleteTitle"),
      message: t("serviceNotes.deleteBody", { title: note.title }),
      cancelLabel: t("serviceNotes.cancel"),
      confirmLabel: t("serviceNotes.delete"),
      destructive: true,
      onConfirm: () => {
        if (editing === note.id) {
          setEditing(null);
          setDraft(emptyDraft());
        }
        void serviceNotes.getState().remove(note.id);
      },
    });

  const field = (key: keyof Draft) => (text: string) => setDraft((d) => ({ ...d, [key]: text }));

  return (
    <Screen title={t("serviceNotes.title")} subtitle={vehicle.name ?? t("garage.unnamed")} back="back">
      {notices.map((n) => (
        <Notice key={n} tone="warning">
          {t(`serviceNotes.notices.${n}`)}
        </Notice>
      ))}
      {notices.length > 0 && (
        <Button
          variant="outline"
          title={t("serviceNotes.dismiss")}
          onPress={() => serviceNotes.getState().dismissNotices()}
        />
      )}

      <Card>
        <Label variant="heading">{editing ? t("serviceNotes.editTitle") : t("serviceNotes.addTitle")}</Label>
        <Field
          label={t("serviceNotes.what")}
          placeholder={t("serviceNotes.whatPlaceholder")}
          value={draft.title}
          onChangeText={field("title")}
          maxLength={MAX_TITLE}
        />
        <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
          <View style={{ flex: 1 }}>
            <Field
              label={t("serviceNotes.date")}
              value={draft.date}
              onChangeText={field("date")}
              maxLength={10}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Field
              label={t("serviceNotes.odometer")}
              value={draft.km}
              onChangeText={field("km")}
              keyboardType="number-pad"
              maxLength={9}
            />
          </View>
        </View>
        <Field
          label={t("serviceNotes.cost")}
          value={draft.cost}
          onChangeText={field("cost")}
          keyboardType="number-pad"
          maxLength={16}
        />
        <Field
          label={t("serviceNotes.notes")}
          value={draft.notes}
          onChangeText={field("notes")}
          multiline
          maxLength={MAX_NOTES}
        />
        {invalid && <Notice tone="danger">{t(`serviceNotes.invalid.${invalid}`)}</Notice>}
        <Button icon="checkmark" title={t("serviceNotes.save")} loading={busy} onPress={() => void save()} />
        {editing && (
          <Button
            variant="outline"
            title={t("serviceNotes.cancel")}
            onPress={() => {
              setEditing(null);
              setInvalid(null);
              setDraft(emptyDraft());
            }}
          />
        )}
      </Card>

      {notes.length === 0 && (
        <Card>
          <Label muted>{t("serviceNotes.empty")}</Label>
        </Card>
      )}
      {notes.map((n) => (
        <Card key={n.id}>
          <Label variant="heading">{n.title}</Label>
          <Label variant="caption" muted>
            {[
              n.date,
              n.odometerKm === null ? null : t("serviceNotes.km", { km: number(n.odometerKm) }),
              n.costMnt === null ? null : t("serviceNotes.mnt", { amount: number(n.costMnt) }),
              BACKEND_CONFIGURED && pendingIds.includes(n.id) ? t("serviceNotes.notSynced") : null,
            ]
              .filter((x): x is string => x !== null)
              .join(" · ")}
          </Label>
          {n.notes && <Label>{n.notes}</Label>}
          <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
            <View style={{ flex: 1 }}>
              <Button
                variant="secondary"
                icon="create-outline"
                title={t("serviceNotes.edit")}
                onPress={() => {
                  setEditing(n.id);
                  setInvalid(null);
                  setDraft(draftOf(n));
                }}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Button
                variant="outline"
                icon="trash-outline"
                title={t("serviceNotes.delete")}
                onPress={() => confirmDelete(n)}
              />
            </View>
          </View>
        </Card>
      ))}
    </Screen>
  );
}
