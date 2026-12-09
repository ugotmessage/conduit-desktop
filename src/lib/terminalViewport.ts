import type { FitAddon } from "@xterm/addon-fit";
import type { IMarker, Terminal } from "@xterm/xterm";

/** Minimum host box (CSS px) before FitAddon is allowed to resize the pty. */
export const MIN_TERMINAL_HOST_PX = 2;

export type TerminalViewportSnapshot =
  | { mode: "follow-bottom" }
  | { mode: "history"; marker: IMarker }
  | { mode: "alternate" }
  | { mode: "empty" };

type FitAddonLike = Pick<FitAddon, "fit"> & {
  proposeDimensions?: () => { cols: number; rows: number } | undefined;
};

/**
 * True when the host (and ancestors) can yield a real fit geometry.
 *
 * FitAddon.proposeDimensions() reads computed height/width and clamps with
 * Math.max(MINIMUM_ROWS=1, …) / Math.max(MINIMUM_COLS=2, …). A display:none or
 * 0×0 host therefore still proposes 2×1 and terminal.resize() reflows the
 * buffer — the root cause of tab-switch viewport jumps.
 */
export function isTerminalHostUsable(host: HTMLElement | null | undefined): boolean {
  if (!host?.isConnected) return false;

  let el: HTMLElement | null = host;
  while (el) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    el = el.parentElement;
  }

  const rect = host.getBoundingClientRect();
  return rect.width >= MIN_TERMINAL_HOST_PX && rect.height >= MIN_TERMINAL_HOST_PX;
}

export function releaseTerminalViewport(
  snapshot: TerminalViewportSnapshot | null | undefined,
): void {
  if (snapshot?.mode === "history" && !snapshot.marker.isDisposed) {
    snapshot.marker.dispose();
  }
}

/**
 * Snapshot the active buffer's viewport.
 *
 * - follow-bottom: viewportY === baseY → keep sticking to new output
 * - history: xterm marker at viewport top (survives reflow + scrollback trim)
 * - alternate: vim/nano etc. — never restore normal-buffer scroll into alt
 */
export function captureTerminalViewport(terminal: Terminal): TerminalViewportSnapshot {
  const buf = terminal.buffer.active;
  if (buf.type === "alternate") return { mode: "alternate" };
  if (buf.length <= 0) return { mode: "empty" };
  if (buf.viewportY >= buf.baseY) return { mode: "follow-bottom" };

  const cursorAbs = buf.baseY + buf.cursorY;
  const offset = buf.viewportY - cursorAbs;
  try {
    const marker = terminal.registerMarker(offset);
    if (!marker || marker.isDisposed || marker.line < 0) {
      return { mode: "follow-bottom" };
    }
    return { mode: "history", marker };
  } catch {
    // registerMarker verifies integers; fall back rather than throw from UI paths.
    return { mode: "follow-bottom" };
  }
}

export function replaceTerminalViewport(
  previous: TerminalViewportSnapshot | null | undefined,
  next: TerminalViewportSnapshot,
): TerminalViewportSnapshot {
  if (previous && previous !== next) releaseTerminalViewport(previous);
  return next;
}

/**
 * Re-apply a snapshot. No-ops on alternate/empty, and refuses to push a
 * normal-buffer history offset into an active alternate buffer.
 */
export function restoreTerminalViewport(
  terminal: Terminal,
  snapshot: TerminalViewportSnapshot | null | undefined,
): void {
  if (!snapshot || snapshot.mode === "empty") return;
  if (snapshot.mode === "alternate") return;
  if (terminal.buffer.active.type === "alternate") return;

  if (snapshot.mode === "follow-bottom") {
    terminal.scrollToBottom();
    return;
  }

  if (snapshot.marker.isDisposed || snapshot.marker.line < 0) return;
  terminal.scrollToLine(snapshot.marker.line);
}

/**
 * Fit only when the host has real dimensions. Returns whether fit() ran.
 */
export function fitTerminalIfUsable(
  fitAddon: FitAddonLike | null | undefined,
  host: HTMLElement | null | undefined,
): boolean {
  if (!fitAddon || !isTerminalHostUsable(host)) return false;

  const dims = fitAddon.proposeDimensions?.();
  if (dims && (Number.isNaN(dims.cols) || Number.isNaN(dims.rows))) return false;

  fitAddon.fit();
  return true;
}

/**
 * Capture → fit → restore so a geometry change does not yank the viewport
 * to the top (or force every tab to the bottom).
 */
export function fitPreservingViewport(
  terminal: Terminal,
  fitAddon: FitAddonLike | null | undefined,
  host: HTMLElement | null | undefined,
): boolean {
  if (!fitAddon || !isTerminalHostUsable(host)) return false;
  const snapshot = captureTerminalViewport(terminal);
  try {
    fitAddon.fit();
    restoreTerminalViewport(terminal, snapshot);
  } finally {
    releaseTerminalViewport(snapshot);
  }
  return true;
}
