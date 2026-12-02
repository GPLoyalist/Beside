// Reasoning ("thinking") levels, shared by the panel and the service. The
// names are pi's; which ones a model accepts comes from its capability (pi's
// model data, or the ChatGPT account catalog), never from its name. The rules
// below follow Aside's model settings.
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const LEVEL_LABELS = { off: '끄기', minimal: '최소', low: '낮음', medium: '중간', high: '높음', xhigh: '매우 높음', max: '최대' };
// A new conversation starts at medium (Aside's initial default), as far as the model allows.
export const DEFAULT_LEVEL = 'medium';

export const isLevel = value => THINKING_LEVELS.includes(value);

// The level a selection keeps on a model: the same one if the model accepts it,
// otherwise the nearest accepted level below it, otherwise the lowest accepted.
export function normalizeLevel(level, available) {
  const levels = Array.isArray(available) ? available.filter(isLevel) : [];
  if (isLevel(level) && levels.includes(level)) return level;
  for (let index = isLevel(level) ? THINKING_LEVELS.indexOf(level) : -1; index >= 0; index--) {
    if (levels.includes(THINKING_LEVELS[index])) return THINKING_LEVELS[index];
  }
  return levels[0] ?? 'off';
}

// The level a freshly picked model starts at: high, or the highest it accepts.
export function defaultLevel(available) {
  const levels = Array.isArray(available) ? available.filter(isLevel) : [];
  return levels.includes('high') ? 'high' : THINKING_LEVELS.findLast(level => levels.includes(level)) ?? 'off';
}

// The levels the menu offers: off and minimal are not offered.
export const menuLevels = available => (Array.isArray(available) ? available : []).filter(level => isLevel(level) && level !== 'off' && level !== 'minimal');
