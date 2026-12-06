// Classifies native browser runtime / helper failures into actionable setup
// guidance for the Browser panel. Ordinary page/network errors return null.

import { cleanText } from "./state.js";

const WEBVIEW2_URL = "https://developer.microsoft.com/en-us/microsoft-edge/webview2/";
const LINUX_APT_CMD =
  "sudo apt-get update && sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2";
const LINUX_DNF_HINT =
  "Fedora / RHEL: sudo dnf install nss nspr atk at-spi2-atk cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes libXrandr mesa-libgbm alsa-lib";

export function describeRuntimeError(rawError, platform = "windows") {
  const detail = cleanText(rawError, 500);
  if (!detail) return null;

  if (/KAVEX_BROWSER_BACKEND\s*=\s*helper/i.test(detail)) {
    return {
      kind: "helper-forced",
      badge: "BACKEND OVERRIDE",
      title: "Legacy browser helper isn't installed",
      summary: "KAVEX_BROWSER_BACKEND is forcing the Playwright fallback, which release builds no longer bundle.",
      missing: "browser-helper (optional fallback)",
      steps: [
        "Unset KAVEX_BROWSER_BACKEND and restart Kavex to use the fast native GPU browser.",
        "Or, in a source checkout, run the command below to stage the Playwright helper.",
      ],
      command: "just browser-helper",
      commandLabel: "Stage fallback helper (source checkout)",
      altNote: null,
      downloadUrl: null,
      downloadLabel: null,
      needsRestart: true,
      detail,
    };
  }

  if (/Edge WebView2 Runtime (?:is )?not installed|LoadLibraryW failed.*msedgewebview2|CreateWebViewEnvironmentWithOptionsInternal/i.test(detail)) {
    return {
      kind: "windows-webview2",
      badge: "MISSING RUNTIME",
      title: "Edge WebView2 Runtime is missing",
      summary: "Kavex's embedded Browser uses Windows WebView2 for native GPU rendering without shipping a second Chromium.",
      missing: "Microsoft Edge WebView2 Runtime",
      steps: [
        "Install the Microsoft Edge WebView2 Runtime using winget below or Microsoft's installer.",
        "Restart Kavex once installation finishes.",
      ],
      command: "winget install Microsoft.EdgeWebView2Runtime",
      commandLabel: "Install with winget",
      altNote: "You can also download the Evergreen Standalone Installer directly from Microsoft.",
      downloadUrl: WEBVIEW2_URL,
      downloadLabel: "Download WebView2",
      needsRestart: true,
      detail,
    };
  }

  if (/DirectComposition (?:is )?(?:disabled|unavailable)/i.test(detail)) {
    const envDisabled = /GPUI_DISABLE_DIRECT_COMPOSITION/i.test(detail);
    return {
      kind: "windows-dcomp",
      badge: "GRAPHICS SURFACE",
      title: "Windows DirectComposition is unavailable",
      summary: "Kavex's native WebView2 browser needs Windows DirectComposition to composite directly into the window.",
      missing: envDisabled ? "GPUI_DISABLE_DIRECT_COMPOSITION is set" : "Windows DirectComposition",
      steps: envDisabled
        ? [
            "Remove GPUI_DISABLE_DIRECT_COMPOSITION from your environment variables.",
            "Restart Kavex so the native WebView2 surface can attach.",
          ]
        : [
            "Update your graphics driver or enable hardware composition for this display.",
            "Restart Kavex once DirectComposition is available.",
          ],
      command: null,
      commandLabel: null,
      altNote: "In a source checkout you can also stage the software fallback with just browser-helper and set KAVEX_BROWSER_BACKEND=helper.",
      downloadUrl: null,
      downloadLabel: null,
      needsRestart: true,
      detail,
    };
  }

  if (/dlopen\(.*libcef\.so\).*failed|cannot open shared object file/i.test(detail)) {
    const missingLib = detail.match(/([A-Za-z0-9_.+-]+\.so(?:\.[0-9]+)*):\s*cannot open shared object/i)?.[1] ?? null;
    return {
      kind: "linux-cef-libs",
      badge: "MISSING LIBRARIES",
      title: "Linux browser system libraries are missing",
      summary: "Kavex's native Linux Browser (CEF) couldn't load because required system shared libraries aren't installed.",
      missing: missingLib ?? "Chromium / CEF system libraries",
      steps: [
        "Install the required system libraries for your Linux distribution.",
        "Click Try again — no Kavex restart is needed.",
      ],
      command: LINUX_APT_CMD,
      commandLabel: "Debian / Ubuntu",
      altNote: LINUX_DNF_HINT,
      downloadUrl: null,
      downloadLabel: null,
      needsRestart: false,
      detail,
    };
  }

  if (/CEF runtime \(libcef\.so\) is not installed|CEF runtime directory not found/i.test(detail)) {
    return {
      kind: "linux-cef-missing",
      badge: "MISSING RUNTIME",
      title: "Linux CEF browser runtime is missing",
      summary: "Kavex's native Linux Browser needs the CEF 156 runtime beside the binary (included in official releases).",
      missing: "cef/libcef.so",
      steps: [
        "From a source checkout, stage CEF with the command below (or set KAVEX_CEF_DIR).",
        "Restart Kavex once the runtime is in place.",
      ],
      command: "bash scripts/provision-browser --cef-only target/release/cef",
      commandLabel: "Stage CEF runtime",
      altNote: "On an installed release, re-run the Kavex Linux installer to restore the bundled cef/ directory.",
      downloadUrl: null,
      downloadLabel: null,
      needsRestart: true,
      detail,
    };
  }

  if (/CEF failed to initialize|spawn --cef-helper failed|CEF browser helper disconnected/i.test(detail)) {
    return {
      kind: "linux-cef-init",
      badge: "BROWSER RUNTIME",
      title: "Linux CEF browser couldn't start",
      summary: "The native CEF browser process stopped before it could render a page.",
      missing: "CEF browser host",
      steps: [
        "Verify your display session is active and system libraries (NSS, GBM, ALSA, XKB) are installed.",
        "Click Try again to launch a fresh browser process.",
      ],
      command: LINUX_APT_CMD,
      commandLabel: "Install common Linux dependencies (Debian / Ubuntu)",
      altNote: LINUX_DNF_HINT,
      downloadUrl: null,
      downloadLabel: null,
      needsRestart: false,
      detail,
    };
  }

  if (/macOS WebKit view could not attach|WKWebView/i.test(detail)) {
    return {
      kind: "macos-webkit",
      badge: "NATIVE BROWSER",
      title: "macOS WebKit browser couldn't attach",
      summary: "Kavex's embedded Browser uses macOS's built-in WKWebView directly inside the window.",
      missing: "macOS WKWebView host",
      steps: [
        "Restart Kavex so the window can attach a fresh WebKit view.",
        "If KAVEX_BROWSER_BACKEND is set in your shell, unset it to use native WKWebView.",
      ],
      command: null,
      commandLabel: null,
      altNote: null,
      downloadUrl: null,
      downloadLabel: null,
      needsRestart: true,
      detail,
    };
  }

  if (/^Native browser unavailable:/i.test(detail) || /^(?:cannot start )?browser (?:helper|needs|dependencies)/i.test(detail) || /chromium not installed/i.test(detail)) {
    const isLinux = platform === "linux";
    return {
      kind: "helper-missing",
      badge: "BROWSER SETUP",
      title: "Browser runtime isn't available",
      summary: "Kavex couldn't start its embedded browser backend with the current environment.",
      missing: isLinux ? "CEF runtime (cef/libcef.so)" : platform === "windows" ? "Microsoft Edge WebView2 Runtime" : "Browser runtime",
      steps: isLinux
        ? [
            "Stage the native Linux CEF runtime (or reinstall from a Kavex release).",
            "Restart Kavex and try again.",
          ]
        : platform === "windows"
          ? [
              "Ensure Microsoft Edge WebView2 Runtime is installed and KAVEX_BROWSER_BACKEND is unset.",
              "Restart Kavex and try again.",
            ]
          : [
              "Ensure KAVEX_BROWSER_BACKEND is unset so Kavex uses the native OS browser.",
              "If you are running from source with the helper backend, run just browser-helper.",
            ],
      command: isLinux
        ? "bash scripts/provision-browser --cef-only target/release/cef"
        : platform === "windows"
          ? "winget install Microsoft.EdgeWebView2Runtime"
          : "just browser-helper",
      commandLabel: isLinux ? "Stage CEF runtime" : platform === "windows" ? "Install WebView2 with winget" : "Stage dev browser helper",
      altNote: null,
      downloadUrl: platform === "windows" ? WEBVIEW2_URL : null,
      downloadLabel: platform === "windows" ? "Download WebView2" : null,
      needsRestart: true,
      detail,
    };
  }

  return null;
}
