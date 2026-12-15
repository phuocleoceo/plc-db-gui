import { getCurrentWebview } from "@tauri-apps/api/webview";

export const MIN_UI_ZOOM = 0.7;
export const MAX_UI_ZOOM = 2.0;
export const UI_ZOOM_STEP = 0.1;
export const DEFAULT_UI_ZOOM = 1.0;

export function clampUiZoom(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UI_ZOOM;
  const clamped = Math.min(MAX_UI_ZOOM, Math.max(MIN_UI_ZOOM, value));
  return Math.round(clamped * 100) / 100;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function applyCssZoomFallback(zoom: number): void {
  if (typeof document === "undefined") return;
  if (Math.abs(zoom - 1) < 0.001) {
    document.documentElement.style.removeProperty("zoom");
  } else {
    document.documentElement.style.setProperty("zoom", String(zoom));
  }
}

export async function applyWebviewZoom(zoom: number): Promise<void> {
  const clamped = clampUiZoom(zoom);
  if (isTauriRuntime()) {
    try {
      await getCurrentWebview().setZoom(clamped);
      // Clear any leftover CSS zoom fallback when native WebView zoom succeeds
      if (typeof document !== "undefined") {
        document.documentElement.style.removeProperty("zoom");
      }
      return;
    } catch {
      // Fallback to CSS zoom if platform WebView zoom is unavailable or denied
    }
  }
  applyCssZoomFallback(clamped);
}
