export type SiteStatus =
  | 'no_access'
  | 'cooldown'
  | 'daily_limit'
  | 'visit_limit'
  | 'blocked'
  | 'exempt'
  | 'unselected_tab'
  | 'counting'
  | 'waiting_interaction'
  | 'waiting_media'
  | 'other_tab'
  | 'locked';

export type BadgeAppearance = {
  text: string;
  color: string;
};

const COLORS = {
  counting: '#15803d',
  warning: '#b45309',
  blocked: '#dc2626',
  paused: '#52525b',
};

export function formatBadge(ms: number): string {
  if (ms <= 0) return '0:00';
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 600) {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }
  if (seconds <= 3600) {
    return `${Math.ceil(seconds / 60)}m`;
  }
  return `${Math.floor(seconds / 3600)}h`;
}

export function badgeFor(
  status: SiteStatus,
  remainingMs: number,
  blockLeftMs: number,
  warningMs: number,
): BadgeAppearance {
  if (status === 'no_access') return { text: 'OFF', color: COLORS.warning };
  if (status === 'exempt') return { text: 'MSG', color: COLORS.paused };
  if (status === 'cooldown' || status === 'daily_limit' || status === 'visit_limit' || status === 'blocked') {
    return { text: formatBadge(blockLeftMs), color: COLORS.blocked };
  }
  if (status === 'counting') {
    return {
      text: formatBadge(remainingMs),
      color: remainingMs <= warningMs ? COLORS.warning : COLORS.counting,
    };
  }
  if (remainingMs <= warningMs && status !== 'unselected_tab') {
    return { text: formatBadge(remainingMs), color: COLORS.warning };
  }
  return { text: formatBadge(remainingMs), color: COLORS.paused };
}
