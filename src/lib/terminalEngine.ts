export type TerminalEngine = "xterm" | "ghostty";
const KEY = "conduit:ssh-terminal-engine";
const sessions = new Map<string, TerminalEngine>();
export function getDefaultTerminalEngine(): TerminalEngine {
  try { return localStorage.getItem(KEY) === "ghostty" ? "ghostty" : "xterm"; }
  catch { return "xterm"; }
}
export function setDefaultTerminalEngine(engine: TerminalEngine): void {
  localStorage.setItem(KEY, engine);
}
export function getSessionTerminalEngine(id: string): TerminalEngine {
  const existing = sessions.get(id);
  if (existing) return existing;
  const engine = getDefaultTerminalEngine();
  sessions.set(id, engine);
  return engine;
}
export function clearSessionTerminalEngine(id: string): void { sessions.delete(id); }
