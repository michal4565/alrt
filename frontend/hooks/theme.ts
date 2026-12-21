import { useEffect, useState } from 'react';

export type ThemePref = 'light' | 'dark' | 'system';
const KEY = 'orion-pulse.theme';
const media = () => window.matchMedia('(prefers-color-scheme: dark)');

function stored(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'dark';
  } catch {
    return 'dark';
  }
}

/** Applies the theme to <html> (data-theme), resolving "system" from the OS setting. */
export function applyTheme(pref: ThemePref = stored()): 'light' | 'dark' {
  const resolved = pref === 'system' ? (media().matches ? 'dark' : 'light') : pref;
  document.documentElement.dataset.theme = resolved;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', resolved);
  return resolved;
}

export function useTheme() {
  const [pref, setPref] = useState<ThemePref>(stored);
  const [resolved, setResolved] = useState<'light' | 'dark'>(() => applyTheme(stored()));
  useEffect(() => {
    setResolved(applyTheme(pref));
    try {
      localStorage.setItem(KEY, pref);
    } catch {
      /* storage disabled: the choice lasts for this page only */
    }
    if (pref !== 'system') return;
    const m = media();
    const on = () => setResolved(applyTheme('system'));
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [pref]);
  return { pref, setPref, resolved };
}
