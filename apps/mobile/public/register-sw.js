// Registers the service worker (offline start, installable PWA). Kept out of index.html so the
// Content-Security-Policy can forbid inline scripts.
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  window.addEventListener("load", function () {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(function () {});
  });
}
