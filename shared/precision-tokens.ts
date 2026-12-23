/**
 * Shared Porcelain Light precision design tokens for standalone and Keyway-embedded
 * Paseo Design Hub surfaces (share directory + design share reader).
 *
 * Single source of truth mirrored 1:1 with Keyway `web/src/styles/tokens.css`.
 * Unified light theme so shell chrome and light engineering artboards never clash.
 * Zero external assets, zero blur orbs, zero gradients.
 */
export const PRECISION_TOKENS_CSS = `
:root {
  color-scheme: light;

  /* Fonts & type scale (floor >= 12px) */
  --t-font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
  --t-font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --t-fs-page: 1.25rem;
  --t-fs-section: 0.9375rem;
  --t-fs-body: 0.875rem;
  --t-fs-meta: 0.8125rem;
  --t-fs-caption: 0.75rem;

  /* Spacing scale */
  --t-sp-1: 4px;
  --t-sp-2: 8px;
  --t-sp-3: 12px;
  --t-sp-4: 16px;
  --t-sp-5: 20px;
  --t-sp-6: 24px;
  --t-sp-8: 32px;

  /* Concentric radii (iOS 26 Liquid Glass generous rounding) */
  --t-r-xs: 6px;
  --t-r-sm: 10px;
  --t-r-md: 12px;
  --t-r-lg: 20px;
  --t-r-xl: 22px;
  --t-r-pill: 9999px;

  /* Motion */
  --t-dur-fast: 120ms;
  --t-dur-base: 180ms;
  --t-ease-out: cubic-bezier(0.2, 0, 0, 1);

  /* Apple iOS 26 Porcelain & Liquid Glass */
  --t-bg-canvas: #f2f2f7;
  --t-bg-surface: #ffffff;
  --t-bg-subtle: rgba(118, 118, 128, 0.10);
  --t-bg-hover: rgba(118, 118, 128, 0.14);
  --t-bg-overlay: rgba(255, 255, 255, 0.92);
  --t-border-subtle: rgba(15, 23, 42, 0.06);
  --t-border-control: rgba(15, 23, 42, 0.12);
  --t-border-strong: rgba(15, 23, 42, 0.22);
  --t-text-primary: #111318;
  --t-text-secondary: #4b5563;
  --t-text-muted: #6e7684;

  /* Ink primary CTA */
  --t-ink-bg: #111318;
  --t-ink-fg: #ffffff;
  --t-ink-hover: #242933;

  /* Single restrained signal accent (focus ring, active cursor, link) */
  --t-accent: #2563eb;
  --t-accent-soft: rgba(37, 99, 235, 0.10);

  /* Semantic statuses (always paired with text/icon) */
  --t-ok: #15803d;
  --t-ok-soft: rgba(21, 128, 61, 0.10);
  --t-warn: #a16207;
  --t-warn-soft: rgba(161, 98, 7, 0.11);
  --t-danger: #dc2626;
  --t-danger-soft: rgba(220, 38, 38, 0.10);

  /* Elevation (iOS 26 ambient diffusion) */
  --t-shadow-sm: 0 2px 8px rgba(15, 23, 42, 0.08), 0 0.5px 1px rgba(15, 23, 42, 0.05);
  --t-shadow-card: 0 1px 2px rgba(15, 23, 42, 0.035), 0 6px 20px -4px rgba(15, 23, 42, 0.055), inset 0 1px 0 rgba(255, 255, 255, 0.95);
  --t-shadow-overlay: 0 16px 40px -10px rgba(15, 23, 42, 0.20), 0 2px 8px rgba(15, 23, 42, 0.06);
}

html {
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  overflow-x: clip;
  background: var(--t-bg-canvas);
}

:focus-visible {
  outline: 2px solid var(--t-accent);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
`;
