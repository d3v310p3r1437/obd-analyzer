// A confirmation dialog with Cancel and one action. Native: the system alert. The web build
// (./confirm.web.ts) uses the browser's confirm dialog, because react-native-web's Alert does nothing.
import { Alert } from "react-native";

export interface ConfirmOptions {
  title: string;
  message: string;
  cancelLabel: string;
  confirmLabel: string;
  /** Shown in red on iOS: deleting, unbinding, signing out, high-risk commands. */
  destructive?: boolean;
  onConfirm(): void;
}

export function confirmAction(o: ConfirmOptions): void {
  Alert.alert(o.title, o.message, [
    { text: o.cancelLabel, style: "cancel" },
    { text: o.confirmLabel, style: o.destructive ? "destructive" : "default", onPress: o.onConfirm },
  ]);
}
