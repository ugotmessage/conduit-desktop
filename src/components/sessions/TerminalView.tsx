import { useEffect, useRef, useState, useCallback } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { TERMINAL_RENDERER_EVENT, getTerminalRendererMode, clearTerminalRendererMode, type TerminalRendererMode } from "../../lib/terminalRenderer";
import { invoke, listen, type UnlistenFn } from "../../lib/electron";
import { getTerminalTheme } from "../../lib/terminalTheme";
import { AGENT_NEWLINE_SEQUENCE, isAgentNewlineKey, type AgentZoom } from "../../lib/agentTerminalKeys";
import { isTerminalCopyShortcut, isTerminalPasteShortcut, resolveCtrlCCopiesSelection } from "../../lib/terminalClipboardKeys";
import {
  captureTerminalViewport,
  fitPreservingViewport,
  fitTerminalIfUsable,
  isTerminalHostUsable,
  releaseTerminalViewport,
  replaceTerminalViewport,
  restoreTerminalViewport,
  type TerminalViewportSnapshot,
} from "../../lib/terminalViewport";
import { AGENT_TERMINAL_ATTR, AGENT_ZOOM_EVENT } from "../../lib/zoomKeys";
import { useSettingsStore } from "../../stores/settingsStore";
import { buildTerminalFontStack } from "../../lib/terminalFont";
import { useTerminalFontFamily } from "../../hooks/useTerminalFontFamily";
import "@xterm/xterm/css/xterm.css";

const IS_MAC = navigator.platform.toUpperCase().includes("MAC");

// Global registry to preserve Terminal instances across component unmount/remount.
// When a Pane is restructured (split/collapse), React unmounts and remounts the
// TerminalView. Without this registry, the xterm.js Terminal and its buffer are lost.
interface TerminalEntry {
  terminal: Terminal;
  fitAddon: FitAddon;
  element: HTMLDivElement;  // the div that xterm.js rendered into
  webgl: WebglAddon | null;
  webglFailed: boolean;
  started: boolean;         // whether terminal_start was already called
  /** Last known viewport while the host was usable (survives hide / remount). */
  viewportSnapshot: TerminalViewportSnapshot | null;
}
const terminalRegistry = new Map<string, TerminalEntry>();

function stashViewport(entry: TerminalEntry): void {
  entry.viewportSnapshot = replaceTerminalViewport(
    entry.viewportSnapshot,
    captureTerminalViewport(entry.terminal),
  );
}

function restoreStashedViewport(entry: TerminalEntry): void {
  restoreTerminalViewport(entry.terminal, entry.viewportSnapshot);
}

/** Clean up a terminal from the registry (call when session is actually closed) */
export function disposeTerminalEntry(sessionId: string): void {
  const entry = terminalRegistry.get(sessionId);
  if (entry) {
    releaseTerminalViewport(entry.viewportSnapshot);
    entry.viewportSnapshot = null;
    entry.webgl?.dispose();
    entry.terminal.dispose();
    clearTerminalRendererMode(sessionId);
    terminalRegistry.delete(sessionId);
  }
}

/** The xterm instance that currently owns keyboard focus, if any. */
export function getFocusedTerminal(): Terminal | null {
  const active = document.activeElement;
  if (!(active instanceof Node)) return null;
  for (const entry of terminalRegistry.values()) {
    if (entry.element.contains(active) || entry.terminal.textarea === active) {
      return entry.terminal;
    }
  }
  return null;
}

/**
 * Terminal to use for Edit → Copy / Cmd+C. Prefers the focused xterm; if the
 * menu bar stole focus, falls back to a terminal that still has a selection
 * (unless a normal text field owns focus).
 */
export function getTerminalForEditCopy(): Terminal | null {
  const focused = getFocusedTerminal();
  if (focused) return focused;
  const active = document.activeElement;
  const inEditable =
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.isContentEditable);
  if (inEditable) return null;
  for (const entry of terminalRegistry.values()) {
    if (entry.terminal.hasSelection()) return entry.terminal;
  }
  return null;
}

interface TerminalViewProps {
  sessionId: string;
  /**
   * Keyboard-focus intent for this terminal (pane focused + tab selected).
   * Defaults to true for callers that only mount one terminal.
   */
  isActive?: boolean;
  /**
   * Whether the terminal host is on-screen (tab selected). Optional and
   * backwards-compatible: when omitted, geometry is gated by host size alone
   * so display:none tabs still skip zero-sized fits without PaneContent changes.
   */
  isVisible?: boolean;
  isAgentTerminal?: boolean;
  /** Agent terminals: this pane's own font size, overriding the AI terminal font setting. */
  fontSize?: number;
  /** Agent terminals: Cmd/Ctrl +, - or 0 while this terminal has focus. */
  onFontZoom?: (zoom: AgentZoom, currentSize: number) => void;
  onClose?: () => void;
  onTitleChange?: (title: string) => void;
}

export default function TerminalView({
  sessionId,
  isActive = true,
  isVisible,
  isAgentTerminal = false,
  fontSize,
  onFontZoom,
  onClose: _onClose,
  onTitleChange,
}: TerminalViewProps) {
  const terminalRef = useRef<HTMLDivElement>(null);
  const [terminal, setTerminal] = useState<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeTimeoutRef = useRef<number | null>(null);
  const fitGenerationRef = useRef(0);
  const hostWasUsableRef = useRef(false);
  const contextMenuSelectionRef = useRef("");
  const onTitleChangeRef = useRef(onTitleChange);
  const startedRef = useRef(false);
  useEffect(() => { onTitleChangeRef.current = onTitleChange; }, [onTitleChange]);
  const onFontZoomRef = useRef(onFontZoom);
  useEffect(() => { onFontZoomRef.current = onFontZoom; }, [onFontZoom]);
  const [settingFontSize, setSettingFontSize] = useState<number | null>(null);
  // Explicit visibility from the parent when provided; otherwise size checks decide.
  const visibilityAllowed = isVisible ?? true;
  const visibilityAllowedRef = useRef(visibilityAllowed);
  useEffect(() => { visibilityAllowedRef.current = visibilityAllowed; }, [visibilityAllowed]);

  // Create or reuse terminal instance
  useEffect(() => {
    if (!terminalRef.current) return;
    const host = terminalRef.current;
    const generation = ++fitGenerationRef.current;

    // Check if a preserved terminal exists from a previous mount
    const existing = terminalRegistry.get(sessionId);
    if (existing) {
      // Reattach the preserved xterm DOM element into the new container
      host.appendChild(existing.element);
      fitAddonRef.current = existing.fitAddon;
      startedRef.current = existing.started;
      setTerminal(existing.terminal);
      // Re-fit only when the new host has real dimensions; restore stashed viewport.
      const raf = requestAnimationFrame(() => {
        if (generation !== fitGenerationRef.current) return;
        if (!visibilityAllowedRef.current || !fitTerminalIfUsable(existing.fitAddon, host)) return;
        restoreStashedViewport(existing);
        hostWasUsableRef.current = true;
        stashViewport(existing);
      });
      return () => {
        cancelAnimationFrame(raf);
        fitGenerationRef.current++;
        if (isTerminalHostUsable(host)) stashViewport(existing);
        // On unmount: detach (don't dispose) — preserve in registry
        if (existing.element.parentNode) {
          existing.element.parentNode.removeChild(existing.element);
        }
      };
    }

    // First mount: create a new terminal
    const termElement = document.createElement("div");
    termElement.style.width = "100%";
    termElement.style.height = "100%";
    host.appendChild(termElement);

    const termDefaults = useSettingsStore.getState().sessionDefaultsTerminal;
    const term = new Terminal({
      cursorBlink: termDefaults.cursorBlink,
      fontSize: termDefaults.fontSize,
      fontFamily: buildTerminalFontStack(termDefaults.fontFamily),
      rescaleOverlappingGlyphs: true,
      theme: getTerminalTheme(),
      scrollback: termDefaults.scrollback,
      convertEol: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    fitAddonRef.current = fitAddon;

    term.open(termElement);

    // Default DOM is stable. A per-session choice can enable WebGL live.

    // Store in registry for preservation
    const entry: TerminalEntry = {
      terminal: term,
      fitAddon,
      element: termElement,
      webgl: null,
      webglFailed: false,
      started: false,
      viewportSnapshot: null,
    };
    terminalRegistry.set(sessionId, entry);
    startedRef.current = false;

    if (visibilityAllowedRef.current && fitTerminalIfUsable(fitAddon, host)) {
      hostWasUsableRef.current = true;
      stashViewport(entry);
    }

    setTerminal(term);

    return () => {
      fitGenerationRef.current++;
      if (isTerminalHostUsable(host)) stashViewport(entry);
      // On unmount: detach (don't dispose) — preserve in registry
      if (termElement.parentNode) {
        termElement.parentNode.removeChild(termElement);
      }
    };
  }, [sessionId]);

  // Switch the renderer addon only; SSH connection and xterm buffer stay intact.
  useEffect(() => {
    if (!terminal) return;
    const applyRenderer = (mode: TerminalRendererMode, explicit: boolean) => {
      const entry = terminalRegistry.get(sessionId);
      if (!entry || entry.terminal !== terminal) return;
      if (explicit) entry.webglFailed = false;
      if (mode === "dom" || (mode === "auto" && entry.webglFailed)) {
        if (entry.webgl) {
          const previous = entry.webgl;
          entry.webgl = null;
          previous.dispose();
        }
        terminal.refresh(0, terminal.rows - 1);
        return;
      }
      if (entry.webgl) return;
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          const current = terminalRegistry.get(sessionId);
          if (!current || current.terminal !== terminal || current.webgl !== addon) return;
          current.webgl = null;
          current.webglFailed = true;
          addon.dispose();
          terminal.refresh(0, terminal.rows - 1);
        });
        terminal.loadAddon(addon);
        entry.webgl = addon;
        terminal.refresh(0, terminal.rows - 1);
      } catch (error) {
        entry.webglFailed = true;
        entry.webgl?.dispose();
        entry.webgl = null;
        console.warn("[terminal] WebGL unavailable; staying on DOM", error);
        terminal.refresh(0, terminal.rows - 1);
      }
    };
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; mode: TerminalRendererMode }>).detail;
      if (detail?.sessionId === sessionId) applyRenderer(detail.mode, true);
    };
    document.addEventListener(TERMINAL_RENDERER_EVENT, onChange);
    applyRenderer(getTerminalRendererMode(sessionId), false);
    return () => document.removeEventListener(TERMINAL_RENDERER_EVENT, onChange);
  }, [sessionId, terminal]);

  const refit = useCallback(() => {
    const entry = terminalRegistry.get(sessionId);
    const host = terminalRef.current;
    if (!entry || !visibilityAllowed) return;
    if (fitPreservingViewport(entry.terminal, entry.fitAddon, host)) {
      hostWasUsableRef.current = true;
      stashViewport(entry);
    }
  }, [sessionId, visibilityAllowed]);
  useTerminalFontFamily(terminal, refit);

  // Live-update terminal theme when app theme changes
  useEffect(() => {
    if (!terminal) return;
    const handler = () => {
      terminal.options.theme = getTerminalTheme();
    };
    document.addEventListener("conduit:resolved-theme-change", handler);
    return () => document.removeEventListener("conduit:resolved-theme-change", handler);
  }, [terminal]);

  // For agent terminals: the persisted font size from settings, then live updates from the slider
  useEffect(() => {
    if (!isAgentTerminal) return;
    invoke<{ cli_font_size?: number }>('settings_get').then((s) => {
      if (s.cli_font_size) setSettingFontSize(s.cli_font_size);
    }).catch((err) => console.error("Failed to read the agent terminal font size:", err));
    const handler = (e: Event) => setSettingFontSize((e as CustomEvent).detail.fontSize);
    document.addEventListener("conduit:terminal-font-size-change", handler);
    return () => document.removeEventListener("conduit:terminal-font-size-change", handler);
  }, [isAgentTerminal]);

  // Cmd/Ctrl +, - and 0 arrive from the main process while this agent terminal has focus (see App.tsx)
  useEffect(() => {
    const host = terminalRef.current;
    if (!terminal || !isAgentTerminal || !host) return;
    const handler = (e: Event) => {
      const zoom = (e as CustomEvent<AgentZoom>).detail;
      onFontZoomRef.current?.(zoom, terminal.options.fontSize ?? useSettingsStore.getState().sessionDefaultsTerminal.fontSize);
    };
    host.addEventListener(AGENT_ZOOM_EVENT, handler);
    return () => host.removeEventListener(AGENT_ZOOM_EVENT, handler);
  }, [terminal, isAgentTerminal]);

  // A pane's own size wins over the setting
  useEffect(() => {
    if (!terminal || !isAgentTerminal) return;
    const size = fontSize ?? settingFontSize;
    if (!size || terminal.options.fontSize === size) return;
    terminal.options.fontSize = size;
    refit();
  }, [terminal, isAgentTerminal, fontSize, settingFontSize, refit]);

  // Keep a live viewport snapshot while the host is usable so hide/remount
  // can restore history vs follow-bottom without racing display:none.
  useEffect(() => {
    if (!terminal) return;
    const onScroll = terminal.onScroll(() => {
      const entry = terminalRegistry.get(sessionId);
      if (!entry || entry.terminal !== terminal) return;
      if (!visibilityAllowed || !isTerminalHostUsable(terminalRef.current)) return;
      stashViewport(entry);
    });
    return () => onScroll.dispose();
  }, [terminal, sessionId, visibilityAllowed]);

  // Agent terminals: Shift+Enter inserts a new line instead of submitting.
  // Clipboard: Cmd+C (macOS, via edit-copy-key + fallback here), Ctrl+Shift+C/V.
  // Ctrl+C interrupts by default on macOS; optional setting copies when selected.
  // Plain Ctrl+V belongs to terminal applications, including nano Page Down.
  useEffect(() => {
    if (!terminal) return;

    terminal.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (isAgentTerminal && isAgentNewlineKey(ev)) {
        // Swallow keypress too, or xterm sends its own CR for the same key.
        if (ev.type === "keydown") {
          ev.preventDefault();
          terminal.input(AGENT_NEWLINE_SEQUENCE);
        }
        return false;
      }

      if (ev.type !== "keydown") return true;

      const ctrlCCopiesSelection = resolveCtrlCCopiesSelection(
        useSettingsStore.getState().sessionDefaultsTerminal,
        IS_MAC,
      );
      if (isTerminalCopyShortcut(ev, {
        isMac: IS_MAC,
        hasSelection: terminal.hasSelection(),
        ctrlCCopiesSelection,
      })) {
        const selection = terminal.getSelection();
        if (selection) {
          ev.preventDefault();
          navigator.clipboard.writeText(selection).catch((err) => {
            console.error("Failed to copy terminal selection:", err);
          });
        }
        return selection ? false : true;
      }

      // Ctrl+Shift+V → Paste. Match uppercase V too, as browsers report Shift.
      if (isTerminalPasteShortcut(ev)) {
        ev.preventDefault(); // prevent browser native paste (would double-paste)
        navigator.clipboard.readText().then((text) => {
          if (text) {
            terminal.paste(text);
          }
        }).catch((err) => {
          console.error("Failed to paste into terminal:", err);
        });
        return false;
      }

      return true;
    });
  }, [terminal, isAgentTerminal]);

  // Native menu item clicks arrive as IPC events, not Menu.popup dismiss results.
  useEffect(() => {
    if (!terminal) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<{ sessionId: string; action: string }>("terminal:native-menu-action", async (event) => {
      if (disposed || event.payload.sessionId !== sessionId) return;
      try {
        if (event.payload.action === "copy") {
          const value = contextMenuSelectionRef.current || terminal.getSelection();
          if (value) await navigator.clipboard.writeText(value);
        } else if (event.payload.action === "paste") {
          const value = await navigator.clipboard.readText();
          if (value) terminal.paste(value);
        } else if (event.payload.action === "select_all") {
          terminal.selectAll();
        } else if (event.payload.action === "look_up" && IS_MAC) {
          const value = contextMenuSelectionRef.current.trim();
          const textarea = terminal.textarea;
          if (!value || !textarea?.isConnected) return;
          // The xterm selection is drawn separately from the browser selection.
          // Restore its right-click textarea selection in case the menu took focus.
          terminal.focus();
          textarea.value = value;
          textarea.select();
          await invoke("show_terminal_definition");
        }
      } catch (error) {
        console.error("[terminal] Native menu action failed:", error);
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => { disposed = true; unlisten?.(); };
  }, [terminal, sessionId]);

  const handleTerminalContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!terminal) return;
    event.preventDefault();
    event.stopPropagation();
    contextMenuSelectionRef.current = terminal.getSelection();
    void invoke("show_terminal_native_menu", {
      sessionId,
      hasSelection: !!contextMenuSelectionRef.current,
    }).catch((error) => console.error("[terminal] Failed to open native context menu:", error));
  }, [terminal, sessionId]);

  // Re-fit and focus when tab becomes keyboard-active; never fit while hidden.
  useEffect(() => {
    if (!visibilityAllowed || !terminal) return;
    const entry = terminalRegistry.get(sessionId);
    if (!entry) return;
    const generation = ++fitGenerationRef.current;
    const host = terminalRef.current;
    const raf = requestAnimationFrame(() => {
      if (generation !== fitGenerationRef.current) return;
      if (!visibilityAllowed) return;
      if (!fitTerminalIfUsable(entry.fitAddon, host)) return;
      restoreStashedViewport(entry);
      hostWasUsableRef.current = true;
      stashViewport(entry);
      // Only focus terminal if no input/textarea currently has focus (prevents stealing from AI panel)
      const active = document.activeElement;
      const isInputFocused = active?.tagName === "INPUT" || active?.tagName === "TEXTAREA" || (active as HTMLElement)?.isContentEditable;
      if (isActive && !isInputFocused) {
        terminal.focus();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      fitGenerationRef.current++;
    };
  }, [isActive, terminal, sessionId, visibilityAllowed]);

  // Freeze viewport when the host collapses (display:none); restore after it returns.
  useEffect(() => {
    if (!visibilityAllowed) {
      const entry = terminalRegistry.get(sessionId);
      if (entry && hostWasUsableRef.current) {
        // Parent flipped isVisible off before layout may collapse; keep last live stash.
        hostWasUsableRef.current = false;
        fitGenerationRef.current++;
      }
    }
  }, [visibilityAllowed, sessionId]);

  // Handle window / host resize with debouncing. Skip zero-sized fits.
  const handleResize = useCallback(() => {
    if (resizeTimeoutRef.current) {
      clearTimeout(resizeTimeoutRef.current);
    }

    resizeTimeoutRef.current = window.setTimeout(() => {
      resizeTimeoutRef.current = null;
      const entry = terminalRegistry.get(sessionId);
      const host = terminalRef.current;
      if (!entry || !terminal) return;

      const usable = visibilityAllowed && isTerminalHostUsable(host);
      if (!usable) {
        // Freeze the last live snapshot. Do not re-capture after collapse:
        // a zero-sized host / viewport sync can already have yanked ydisp to 0.
        if (hostWasUsableRef.current) {
          hostWasUsableRef.current = false;
          fitGenerationRef.current++;
        }
        return;
      }

      const generation = ++fitGenerationRef.current;
      const wasCollapsed = !hostWasUsableRef.current;
      if (wasCollapsed) {
        if (!fitTerminalIfUsable(entry.fitAddon, host)) return;
        if (generation !== fitGenerationRef.current) return;
        restoreStashedViewport(entry);
      } else if (!fitPreservingViewport(terminal, entry.fitAddon, host)) {
        return;
      }
      if (generation !== fitGenerationRef.current) return;
      hostWasUsableRef.current = true;
      stashViewport(entry);
    }, 100);
  }, [terminal, sessionId, visibilityAllowed]);

  useEffect(() => {
    window.addEventListener("resize", handleResize);

    const host = terminalRef.current;
    if (host) {
      const resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(host);

      return () => {
        window.removeEventListener("resize", handleResize);
        resizeObserver.disconnect();
        if (resizeTimeoutRef.current) {
          clearTimeout(resizeTimeoutRef.current);
          resizeTimeoutRef.current = null;
        }
      };
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      if (resizeTimeoutRef.current) {
        clearTimeout(resizeTimeoutRef.current);
        resizeTimeoutRef.current = null;
      }
    };
  }, [handleResize]);

  // Set up data listeners and input handling
  useEffect(() => {
    if (!terminal) return;

    let unlisten: UnlistenFn | undefined;

    const setupListener = async () => {
      unlisten = await listen<{ sessionId: string; data: number[] }>(
        "terminal:data",
        (event) => {
          if (event.payload.sessionId === sessionId) {
            const data = new Uint8Array(event.payload.data);
            terminal.write(data);
          }
        }
      );

      // Only call terminal_start once per session (backend is idempotent but
      // we track it to avoid unnecessary IPC calls on remount)
      if (!startedRef.current) {
        startedRef.current = true;
        const entry = terminalRegistry.get(sessionId);
        if (entry) entry.started = true;
        try {
          await invoke("terminal_start", { sessionId });
        } catch (err) {
          console.error("Failed to start terminal reading:", err);
        }
      }
    };
    setupListener();

    const onData = terminal.onData(async (data) => {
      try {
        await invoke("terminal_write", {
          sessionId,
          data: Array.from(new TextEncoder().encode(data)),
        });
      } catch (err) {
        console.error("Failed to send terminal data:", err);
      }
    });

    const onResize = terminal.onResize(async ({ cols, rows }) => {
      try {
        await invoke("terminal_resize", { sessionId, cols, rows });
      } catch (err) {
        console.error("Failed to resize terminal:", err);
      }
    });

    const onTitleChangeHandler = terminal.onTitleChange((title) => {
      onTitleChangeRef.current?.(title);
    });

    const reportSize = async () => {
      const entry = terminalRegistry.get(sessionId);
      const host = terminalRef.current;
      if (!entry) return;
      if (!visibilityAllowedRef.current || !fitPreservingViewport(terminal, entry.fitAddon, host)) return;
      hostWasUsableRef.current = true;
      stashViewport(entry);
      const { cols, rows } = terminal;
      try {
        await invoke("terminal_resize", { sessionId, cols, rows });
      } catch (err) {
        console.error("Failed to report initial size:", err);
      }
    };
    void reportSize();

    return () => {
      if (unlisten) unlisten();
      onData.dispose();
      onResize.dispose();
      onTitleChangeHandler.dispose();
    };
  }, [terminal, sessionId]);

  return (
    <div data-session-keyboard className="h-full w-full bg-editor overflow-hidden" onContextMenu={handleTerminalContextMenu}>
      <div
        ref={terminalRef}
        {...(isAgentTerminal && onFontZoom ? { [AGENT_TERMINAL_ATTR]: "" } : {})}
        className="h-full w-full"
        style={{ padding: "4px" }}
      />
    </div>
  );
}
