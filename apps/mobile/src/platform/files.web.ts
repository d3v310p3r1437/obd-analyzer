// Web build of ./files.ts. PDF: the report HTML is printed from a hidden frame, so the browser's print
// dialog offers "Save as PDF" (and real printers). CSV: downloaded as a file.

/** Opens the browser's print dialog for the report; returns a placeholder URI (nothing is stored). */
export async function htmlToPdf(html: string): Promise<string> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
  // The report HTML escapes all of its text (report/render-html.ts); the frame runs no scripts.
  frame.setAttribute("sandbox", "allow-modals allow-same-origin");
  frame.srcdoc = html;
  document.body.appendChild(frame);
  await new Promise<void>((resolve) => {
    frame.onload = () => resolve();
  });
  frame.contentWindow?.focus();
  frame.contentWindow?.print();
  setTimeout(() => frame.remove(), 60_000);
  return "web-print:";
}

/** The print dialog already let the user save or print the PDF. */
export async function sharePdf(_uri: string, _title: string): Promise<void> {}

export async function shareCsv(fileName: string, csv: string, _title: string): Promise<void> {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
