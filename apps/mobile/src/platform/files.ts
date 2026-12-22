// Saving and sharing generated files (PDF reports, CSV exports). Native: expo-print / expo-file-system
// and the system share sheet. The web build is ./files.web.ts.
import { File, Paths } from "expo-file-system";
import { printToFileAsync } from "expo-print";
import { isAvailableAsync, shareAsync } from "expo-sharing";

/** Renders report HTML to a PDF file and returns its URI. */
export async function htmlToPdf(html: string): Promise<string> {
  const { uri } = await printToFileAsync({ html });
  return uri;
}

/** Opens the share sheet for a PDF made by htmlToPdf (does nothing where sharing is unavailable). */
export async function sharePdf(uri: string, title: string): Promise<void> {
  if (await isAvailableAsync()) {
    await shareAsync(uri, { mimeType: "application/pdf", UTI: "com.adobe.pdf", dialogTitle: title });
  }
}

/** Writes a CSV file to the cache and opens the share sheet. */
export async function shareCsv(fileName: string, csv: string, title: string): Promise<void> {
  if (!(await isAvailableAsync())) throw new Error("sharing is not available");
  const file = new File(Paths.cache, fileName);
  file.create({ overwrite: true });
  await file.write(csv);
  await shareAsync(file.uri, {
    mimeType: "text/csv",
    UTI: "public.comma-separated-values-text",
    dialogTitle: title,
  });
}
