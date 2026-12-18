/**
 * Preload for the shell's LOCAL pages only (backend-unreachable, bad-config,
 * Google-handoff). It exposes small navigation actions over IPC; main.ts only
 * honours them when the sender is one of those file:// pages.
 *
 * The hosted web app itself gets no preload API at all: it runs exactly as
 * it does in a browser, with context isolation on and Node integration off.
 * No credentials ever pass through this bridge — sign-in stays entirely
 * inside the web app's own session (see docs/windows-desktop.md).
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("arsDesktop", {
  retry: (): Promise<void> => ipcRenderer.invoke("ars:retry"),
  backToSignIn: (): Promise<void> => ipcRenderer.invoke("ars:back-to-signin"),
  openInBrowser: (): Promise<void> => ipcRenderer.invoke("ars:open-in-browser"),
  openGoogleFlow: (flow: "signin" | "mailbox"): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke("ars:open-google-flow", flow),
  saveBackend: (url: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke("ars:save-backend", url),
});
