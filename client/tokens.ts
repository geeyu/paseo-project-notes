import { Platform, StyleSheet } from "react-native";

/**
 * Pure static design tokens extracted from `client/kit.tsx` with zero dependency on
 * `@getpaseo/plugin/client/ui` or heavy kit components.
 */
export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const fontSize = { meta: 12, small: 13, body: 14, content: 15, title: 16, heading: 18 } as const;
export const iconSize = { sm: 12, md: 14, lg: 16 } as const;
export const radius = { sm: 6, md: 8, lg: 12, full: 999 } as const;
export const control = { sm: 28, md: 32, lg: 38, compactSm: 32, compactMd: 36, compactLg: 42 } as const;
export const hairline = Platform?.OS === "web" ? 1 : (StyleSheet?.hairlineWidth ?? 1);
