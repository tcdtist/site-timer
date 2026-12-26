export type Activity = {
  active: boolean; focused: boolean; visible: boolean; locked: boolean;
} & ({ mode: 'media'; playing: boolean; buffering: boolean } |
  { mode: 'interaction'; idleMs: number; timeoutMs: number });

export function shouldCount(a: Activity): boolean {
  if (!a.active || !a.focused || !a.visible || a.locked) return false;
  return a.mode === 'media' ? a.playing && !a.buffering
    : a.idleMs >= 0 && a.idleMs < a.timeoutMs;
}
