// Real per-tenant white-label theming: derives the CSS custom properties the
// shell overrides (see the :root defaults in index.css / styles.css) from a
// tenant's validated primary_color hex (packages/db/migrations/
// 210_add_branding_to_tenants.sql; apps/api/src/routes/tenants.ts validates
// it's a real 6-digit hex before it's ever stored). Never guesses a color —
// returns null when no valid primary_color is set, so the default theme
// stays untouched.
//
// Besides the four legacy variables, it also emits the design-system tokens
// that must stay readable whatever brand color a workspace picks:
//  --primary-foreground: text drawn ON the brand color (white or near-black,
//                        whichever passes WCAG AA 4.5:1)
//  --primary-text:       the brand color darkened until it passes 4.5:1 as
//                        text/links on a white surface

type Rgb = { r: number; g: number; b: number };

export function hexToRgb(hex: string): Rgb | null {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const int = parseInt(match[1], 16);
  return { r: (int >> 16) & 255, g: (int >> 8) & 255, b: int & 255 };
}

function clamp(n: number): number {
  return Math.max(0, Math.min(255, n));
}

function shade(rgb: Rgb, amount: number): Rgb {
  return {
    r: clamp(Math.round(rgb.r * (1 - amount))),
    g: clamp(Math.round(rgb.g * (1 - amount))),
    b: clamp(Math.round(rgb.b * (1 - amount))),
  };
}

function rgbString({ r, g, b }: Rgb): string {
  return `rgb(${r}, ${g}, ${b})`;
}

/** WCAG 2.x relative luminance. */
export function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 2.x contrast ratio between two colors (1..21). */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE: Rgb = { r: 255, g: 255, b: 255 };
export const INK: Rgb = { r: 11, g: 18, b: 32 }; // #0b1220
const AA = 4.5;

/** Text color to draw on top of the brand color: white when it passes AA, otherwise near-black ink. */
export function readableForeground(bg: Rgb): Rgb {
  return contrastRatio(bg, WHITE) >= AA ? WHITE : INK;
}

/** The brand color darkened in small steps until it reads at AA as text on white. */
export function accessibleTextOnWhite(rgb: Rgb): Rgb {
  let current = rgb;
  for (let i = 0; i < 40 && contrastRatio(current, WHITE) < AA; i++) {
    current = shade(current, 0.06);
  }
  return current;
}

export interface BrandCssVars {
  "--primary": string;
  "--primary-hover": string;
  "--primary-soft": string;
  "--sidebar-active-bg": string;
  "--primary-foreground": string;
  "--primary-text": string;
}

/** Returns inline-style CSS custom properties for a tenant's brand color, or null if unset/invalid. */
export function brandCssVars(primaryColor: string | null | undefined): BrandCssVars | null {
  if (!primaryColor) return null;
  const rgb = hexToRgb(primaryColor);
  if (!rgb) return null;
  const { r, g, b } = rgb;
  return {
    "--primary": primaryColor,
    "--primary-hover": rgbString(shade(rgb, 0.12)),
    "--primary-soft": `rgba(${r}, ${g}, ${b}, 0.12)`,
    "--sidebar-active-bg": `rgba(${r}, ${g}, ${b}, 0.28)`,
    "--primary-foreground": rgbString(readableForeground(rgb)),
    "--primary-text": rgbString(accessibleTextOnWhite(rgb)),
  };
}

/**
 * Applies (or clears) the brand variables on <html> so content rendered in
 * portals (dialogs, drawers, toasts, tooltips) — which live outside the
 * shell element — also picks up the workspace's brand color.
 */
export function applyBrandToDocument(vars: BrandCssVars | null): void {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  const keys: (keyof BrandCssVars)[] = [
    "--primary",
    "--primary-hover",
    "--primary-soft",
    "--sidebar-active-bg",
    "--primary-foreground",
    "--primary-text",
  ];
  for (const key of keys) {
    if (vars) style.setProperty(key, vars[key]);
    else style.removeProperty(key);
  }
}
