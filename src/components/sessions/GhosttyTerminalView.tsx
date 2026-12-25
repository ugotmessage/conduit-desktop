import { useEffect, useRef, useState } from "react";
import { Ghostty, Terminal, FitAddon } from "ghostty-web";
import wasmUrl from "ghostty-web/ghostty-vt.wasm?url";
import { invoke, listenSync } from "../../lib/electron";
import { getTerminalTheme } from "../../lib/terminalTheme";
import { buildTerminalFontStack } from "../../lib/terminalFont";
import { useSettingsStore } from "../../stores/settingsStore";
import { isTerminalCopyShortcut, isTerminalPasteShortcut, resolveCtrlCCopiesSelection } from "../../lib/terminalClipboardKeys";

type Entry = { term: Terminal; fit: FitAddon; element: HTMLDivElement; stop: () => void; started: boolean; selection: string };
const entries = new Map<string, Entry>();
let initialization: Promise<Ghostty> | undefined;
export function disposeGhosttyEntry(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  entry.stop();
  entry.term.dispose();
  entry.element.remove();
}
export function getFocusedGhostty(): Terminal | null {
  const active = document.activeElement;
  for (const entry of entries.values()) {
    if (active && entry.element.contains(active)) return entry.term;
  }
  return null;
}

type Props = { sessionId: string; isActive: boolean; isVisible: boolean; onTitleChange: (title: string) => void };
export default function GhosttyTerminalView({ sessionId, isActive, isVisible, onTitleChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef(onTitleChange);
  titleRef.current = onTitleChange;
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const visibleRef = useRef(isVisible);
  visibleRef.current = isVisible;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    let entry: Entry | undefined;
    const fit = () => {
      if (!entry || !visibleRef.current || host.clientWidth <= 0 || host.clientHeight <= 0) return;
      entry.fit.fit();
    };
    async function mount() {
      try {
        initialization ??= Ghostty.load(wasmUrl).catch((err) => { initialization = undefined; throw err; });
        const ghostty = await initialization;
        if (cancelled || !host) return;
        entry = entries.get(sessionId);
        if (!entry) {
          const defaults = useSettingsStore.getState().sessionDefaultsTerminal;
          const element = document.createElement("div");
          Object.assign(element.style, { width: "100%", height: "100%", position: "relative", overflow: "hidden" });
          host.appendChild(element);
          const term = new Terminal({
            fontSize: defaults.fontSize, fontFamily: buildTerminalFontStack(defaults.fontFamily),
            cursorBlink: defaults.cursorBlink, scrollback: defaults.scrollback, theme: getTerminalTheme(), convertEol: false, ghostty,
          });
          const addon = new FitAddon();
          try { term.loadAddon(addon); term.open(element); }
          catch (err) { term.dispose(); element.remove(); throw err; }
          const send = (data: string) => void invoke("terminal_write", {
            sessionId, data: Array.from(new TextEncoder().encode(data)),
          }).catch(console.error);
          const data = term.onData(send);
          const resize = term.onResize(({ cols, rows }) => {
            if (cols > 0 && rows > 0) void invoke("terminal_resize", { sessionId, cols, rows }).catch(console.error);
          });
          const title = term.onTitleChange((value) => titleRef.current(value));
          const stopOutput = listenSync<{ sessionId: string; data: number[] }>("terminal:data", ({ payload }) => {
            if (payload.sessionId === sessionId) term.write(new Uint8Array(payload.data));
          });
          const mac = /mac/i.test(navigator.platform);
          term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
            // Ghostty Web consumes the event when the handler returns true.
            if (ev.type !== "keydown") return false;
            if (isTerminalCopyShortcut(ev, {
              isMac: mac, hasSelection: term.hasSelection(),
              ctrlCCopiesSelection: resolveCtrlCCopiesSelection(useSettingsStore.getState().sessionDefaultsTerminal, mac),
            })) {
              const text = term.getSelection();
              if (text) { ev.preventDefault(); void navigator.clipboard.writeText(text).catch(console.error); return true; }
            }
            if (isTerminalPasteShortcut(ev)) {
              ev.preventDefault();
              void navigator.clipboard.readText().then((text) => term.paste(text)).catch(console.error);
              return true;
            }
            return false;
          });
          const theme = () => { term.options.theme = getTerminalTheme(); };
          document.addEventListener("conduit:resolved-theme-change", theme);
          const newEntry: Entry = { term, fit: addon, element, started: false, selection: "", stop: () => {
            data.dispose(); resize.dispose(); title.dispose(); stopOutput(); stopMenu();
            document.removeEventListener("conduit:resolved-theme-change", theme);
          }};
          const stopMenu = listenSync<{ sessionId: string; action: string }>("terminal:native-menu-action", ({ payload }) => {
            if (payload.sessionId !== sessionId) return;
            if (payload.action === "copy" && newEntry.selection) void navigator.clipboard.writeText(newEntry.selection).catch(console.error);
            if (payload.action === "paste") void navigator.clipboard.readText().then((text) => term.paste(text)).catch(console.error);
            if (payload.action === "select_all") term.selectAll();
          });
          entry = newEntry;
          entries.set(sessionId, newEntry);
        } else host.appendChild(entry.element);
        fit();
        observer = new ResizeObserver(fit);
        observer.observe(host);
        if (!entry.started) {
          await invoke("terminal_resize", { sessionId, cols: entry.term.cols, rows: entry.term.rows });
          if (cancelled) return;
          await invoke("terminal_start", { sessionId });
          entry.started = true;
        }
        if (!cancelled) {
          setReady(true);
          if (activeRef.current) entry.term.focus();
        }
      } catch (err) { if (!cancelled) setError(String(err)); }
    }
    void mount();
    return () => { cancelled = true; observer?.disconnect(); if (entry?.element.parentNode === host) entry.element.remove(); };
  }, [sessionId]);

  useEffect(() => {
    const entry = entries.get(sessionId);
    const host = hostRef.current;
    if (!entry || !host || !isVisible || host.clientWidth <= 0 || host.clientHeight <= 0) return;
    const frame = requestAnimationFrame(() => { entry.fit.fit(); if (isActive) entry.term.focus(); });
    return () => cancelAnimationFrame(frame);
  }, [sessionId, isVisible, isActive, ready]);

  return (
    <div className="h-full w-full bg-editor relative overflow-hidden" data-session-keyboard onContextMenu={(ev) => {
      const entry = entries.get(sessionId);
      if (!entry) return;
      ev.preventDefault(); ev.stopPropagation();
      entry.selection = entry.term.getSelection();
      void invoke("show_terminal_native_menu", { sessionId, hasSelection: !!entry.selection }).catch(console.error);
    }}>
      <div ref={hostRef} className="h-full w-full" style={{ padding: "4px" }} />
      {!ready && <div className="absolute inset-0 flex items-center justify-center bg-editor text-ink-muted p-4">
        {error ? "Ghostty initialization failed: " + error + ". Close this tab and select xterm.js in Terminal Settings." : "Loading Ghostty terminal…"}
      </div>}
    </div>
  );
}
