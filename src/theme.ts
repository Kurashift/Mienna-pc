import { useCallback, useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

export type ThemeMode = "system" | "light" | "dark";

export type AppThemeId =
  | "default"
  | "vienna"
  | "catppuccin"
  | "green_apple"
  | "lavender"
  | "midnight_dusk"
  | "nord"
  | "strawberry_daiquiri"
  | "tako"
  | "teal_turquoise"
  | "tidal_wave"
  | "yinyang"
  | "yotsuba"
  | "tokyo_night"
  | "monochrome";

export interface ThemeColorTokens {
  background: string;
  surface: string;
  surfaceContainerLowest: string;
  surfaceContainerLow: string;
  surfaceContainer: string;
  surfaceContainerHigh: string;
  surfaceContainerHighest: string;
  onSurface: string;
  onSurfaceVariant: string;
  primary: string;
  onPrimary: string;
  primaryContainer: string;
  onPrimaryContainer: string;
  secondary: string;
  onSecondary: string;
  secondaryContainer: string;
  onSecondaryContainer: string;
  tertiary: string;
  onTertiary: string;
  error: string;
  errorContainer: string;
  onErrorContainer: string;
  outline: string;
  outlineVariant: string;
}

export interface AppThemeDefinition {
  id: AppThemeId;
  label: string;
  dark: ThemeColorTokens;
  light: ThemeColorTokens;
}

export interface AppearanceSettings {
  mode: ThemeMode;
  appTheme: AppThemeId;
  amoled: boolean;
}

const STORAGE_KEY = "mienna.appearance.v1";
const APPEARANCE_EVENT = "mienna:appearance-changed";

export const APP_THEMES: readonly AppThemeDefinition[] = [
  {
    "id": "vienna",
    "label": "维也纳",
    "dark": {
      "background": "#161a17",
      "surface": "#161a17",
      "surfaceContainerLowest": "#111512",
      "surfaceContainerLow": "#1b201c",
      "surfaceContainer": "#202621",
      "surfaceContainerHigh": "#29312a",
      "surfaceContainerHighest": "#333d35",
      "onSurface": "#e7decb",
      "onSurfaceVariant": "#b9c0b5",
      "primary": "#9db79a",
      "onPrimary": "#16261a",
      "primaryContainer": "#354b3c",
      "onPrimaryContainer": "#e7decb",
      "secondary": "#d7c6a5",
      "onSecondary": "#261f16",
      "secondaryContainer": "#405546",
      "onSecondaryContainer": "#e7decb",
      "tertiary": "#8ea58b",
      "onTertiary": "#172519",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#818c7f",
      "outlineVariant": "#3d473f"
    },
    "light": {
      "background": "#f6f1e6",
      "surface": "#f6f1e6",
      "surfaceContainerLowest": "#fcf9f2",
      "surfaceContainerLow": "#f1eadc",
      "surfaceContainer": "#ebe3d2",
      "surfaceContainerHigh": "#e4dac7",
      "surfaceContainerHighest": "#ddd2bc",
      "onSurface": "#211b17",
      "onSurfaceVariant": "#534d44",
      "primary": "#405546",
      "onPrimary": "#f6f1e6",
      "primaryContainer": "#d4e2d2",
      "onPrimaryContainer": "#18291d",
      "secondary": "#5e735c",
      "onSecondary": "#fcf9f2",
      "secondaryContainer": "#d9e4d7",
      "onSecondaryContainer": "#213325",
      "tertiary": "#7c6344",
      "onTertiary": "#fcf9f2",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#79766d",
      "outlineVariant": "#cbc3b3"
    }
  },
  {
    "id": "default",
    "label": "经典蓝",
    "dark": {
      "background": "#1b1b1f",
      "surface": "#1b1b1f",
      "surfaceContainerLowest": "#1a181d",
      "surfaceContainerLow": "#1e1c22",
      "surfaceContainer": "#211f26",
      "surfaceContainerHigh": "#292730",
      "surfaceContainerHighest": "#302e38",
      "onSurface": "#e3e2e6",
      "onSurfaceVariant": "#c5c6d0",
      "primary": "#b0c6ff",
      "onPrimary": "#002d6e",
      "primaryContainer": "#00429b",
      "onPrimaryContainer": "#d9e2ff",
      "secondary": "#b0c6ff",
      "onSecondary": "#002d6e",
      "secondaryContainer": "#00429b",
      "onSecondaryContainer": "#d9e2ff",
      "tertiary": "#7adc77",
      "onTertiary": "#003909",
      "error": "#ffb4ab",
      "errorContainer": "#93000a",
      "onErrorContainer": "#ffdad6",
      "outline": "#8f9099",
      "outlineVariant": "#44464f"
    },
    "light": {
      "background": "#fefbff",
      "surface": "#fefbff",
      "surfaceContainerLowest": "#f5f1f8",
      "surfaceContainerLow": "#f7f2fa",
      "surfaceContainer": "#f3edf7",
      "surfaceContainerHigh": "#fcf7ff",
      "surfaceContainerHighest": "#fcf7ff",
      "onSurface": "#1b1b1f",
      "onSurfaceVariant": "#44464f",
      "primary": "#0058ca",
      "onPrimary": "#ffffff",
      "primaryContainer": "#d9e2ff",
      "onPrimaryContainer": "#001945",
      "secondary": "#0058ca",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#d9e2ff",
      "onSecondaryContainer": "#001945",
      "tertiary": "#006e1b",
      "onTertiary": "#ffffff",
      "error": "#ba1a1a",
      "errorContainer": "#ffdad6",
      "onErrorContainer": "#410002",
      "outline": "#757780",
      "outlineVariant": "#c5c6d0"
    }
  },
  {
    "id": "catppuccin",
    "label": "Catppuccin",
    "dark": {
      "background": "#181825",
      "surface": "#181825",
      "surfaceContainerLowest": "#181825",
      "surfaceContainerLow": "#1e1e2e",
      "surfaceContainer": "#1e1e2e",
      "surfaceContainerHigh": "#1e1e2e",
      "surfaceContainerHighest": "#313244",
      "onSurface": "#cdd6f4",
      "onSurfaceVariant": "#cdd6f4",
      "primary": "#cba6f7",
      "onPrimary": "#11111b",
      "primaryContainer": "#cba6f7",
      "onPrimaryContainer": "#11111b",
      "secondary": "#b4befe",
      "onSecondary": "#11111b",
      "secondaryContainer": "#313244",
      "onSecondaryContainer": "#cba6f7",
      "tertiary": "#a6e3a1",
      "onTertiary": "#11111b",
      "error": "#f38ba8",
      "errorContainer": "#ff0558",
      "onErrorContainer": "#ef9fb4",
      "outline": "#cba6f7",
      "outlineVariant": "#585b70"
    },
    "light": {
      "background": "#e6e9ef",
      "surface": "#e6e9ef",
      "surfaceContainerLowest": "#e6e9ef",
      "surfaceContainerLow": "#eff1f5",
      "surfaceContainer": "#eff1f5",
      "surfaceContainerHigh": "#eff1f5",
      "surfaceContainerHighest": "#cdd0da",
      "onSurface": "#4c4f69",
      "onSurfaceVariant": "#4c4f69",
      "primary": "#8839ef",
      "onPrimary": "#dce0e8",
      "primaryContainer": "#8839ef",
      "onPrimaryContainer": "#dce0e8",
      "secondary": "#7287fd",
      "onSecondary": "#dce0e8",
      "secondaryContainer": "#cdd0da",
      "onSecondaryContainer": "#8839ef",
      "tertiary": "#40a02b",
      "onTertiary": "#dce0e8",
      "error": "#d20f39",
      "errorContainer": "#68001c",
      "onErrorContainer": "#d61c41",
      "outline": "#8839ef",
      "outlineVariant": "#acb0be"
    }
  },
  {
    "id": "green_apple",
    "label": "青苹果",
    "dark": {
      "background": "#0f1510",
      "surface": "#0f1510",
      "surfaceContainerLowest": "#0a0f0b",
      "surfaceContainerLow": "#181d18",
      "surfaceContainer": "#1c211c",
      "surfaceContainerHigh": "#262b26",
      "surfaceContainerHighest": "#313630",
      "onSurface": "#dfe4db",
      "onSurfaceVariant": "#becabc",
      "primary": "#7adb8f",
      "onPrimary": "#003917",
      "primaryContainer": "#017737",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#7adb8f",
      "onSecondary": "#003917",
      "secondaryContainer": "#017737",
      "onSecondaryContainer": "#ffffff",
      "tertiary": "#ffb3ac",
      "onTertiary": "#680008",
      "error": "#ffb4ab",
      "errorContainer": "#93000a",
      "onErrorContainer": "#ffdad6",
      "outline": "#889487",
      "outlineVariant": "#3f493f"
    },
    "light": {
      "background": "#f6fbf2",
      "surface": "#f6fbf2",
      "surfaceContainerLowest": "#ffffff",
      "surfaceContainerLow": "#f0f5ec",
      "surfaceContainer": "#eaefe6",
      "surfaceContainerHigh": "#e4eae1",
      "surfaceContainerHighest": "#dfe4db",
      "onSurface": "#181d18",
      "onSurfaceVariant": "#3f493f",
      "primary": "#005927",
      "onPrimary": "#ffffff",
      "primaryContainer": "#188140",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#005927",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#97f7a9",
      "onSecondaryContainer": "#000000",
      "tertiary": "#9d0012",
      "onTertiary": "#ffffff",
      "error": "#ba1a1a",
      "errorContainer": "#ffdad6",
      "onErrorContainer": "#410002",
      "outline": "#6f7a6e",
      "outlineVariant": "#becabc"
    }
  },
  {
    "id": "lavender",
    "label": "薰衣草",
    "dark": {
      "background": "#111129",
      "surface": "#111129",
      "surfaceContainerLowest": "#15132d",
      "surfaceContainerLow": "#171531",
      "surfaceContainer": "#1d193b",
      "surfaceContainerHigh": "#241f41",
      "surfaceContainerHighest": "#282446",
      "onSurface": "#e7e0ec",
      "onSurfaceVariant": "#cbc3d6",
      "primary": "#a177ff",
      "onPrimary": "#3d0090",
      "primaryContainer": "#a177ff",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#a177ff",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#423271",
      "onSecondaryContainer": "#a177ff",
      "tertiary": "#cdbdff",
      "onTertiary": "#360096",
      "error": "#ffb4ab",
      "errorContainer": "#93000a",
      "onErrorContainer": "#ffdad6",
      "outline": "#958e9f",
      "outlineVariant": "#4a4453"
    },
    "light": {
      "background": "#ede2ff",
      "surface": "#ede2ff",
      "surfaceContainerLowest": "#daccec",
      "surfaceContainerLow": "#ded0f1",
      "surfaceContainer": "#e4d5f8",
      "surfaceContainerHigh": "#eadcfd",
      "surfaceContainerHighest": "#eee2ff",
      "onSurface": "#1d1a22",
      "onSurfaceVariant": "#4a4453",
      "primary": "#6d41c8",
      "onPrimary": "#ffffff",
      "primaryContainer": "#7b46af",
      "onPrimaryContainer": "#130038",
      "secondary": "#7b46af",
      "onSecondary": "#ede2ff",
      "secondaryContainer": "#c9b0e6",
      "onSecondaryContainer": "#7b46af",
      "tertiary": "#ede2ff",
      "onTertiary": "#7b46af",
      "error": "#ba1a1a",
      "errorContainer": "#ffdad6",
      "onErrorContainer": "#410002",
      "outline": "#7b7485",
      "outlineVariant": "#cbc3d6"
    }
  },
  {
    "id": "midnight_dusk",
    "label": "午夜幽暗",
    "dark": {
      "background": "#16151d",
      "surface": "#16151d",
      "surfaceContainerLowest": "#221320",
      "surfaceContainerLow": "#251522",
      "surfaceContainer": "#281624",
      "surfaceContainerHigh": "#2d1c2a",
      "surfaceContainerHighest": "#2f1f2c",
      "onSurface": "#e5e1e5",
      "onSurfaceVariant": "#d6c1c4",
      "primary": "#f02475",
      "onPrimary": "#ffffff",
      "primaryContainer": "#bd1c5c",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#f02475",
      "onSecondary": "#16151d",
      "secondaryContainer": "#66183c",
      "onSecondaryContainer": "#f02475",
      "tertiary": "#55971c",
      "onTertiary": "#16151d",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#9f8c8f",
      "outlineVariant": "#49454f"
    },
    "light": {
      "background": "#fffbff",
      "surface": "#fffbff",
      "surfaceContainerLowest": "#dac0cd",
      "surfaceContainerLow": "#e8d1dd",
      "surfaceContainer": "#f9e6f1",
      "surfaceContainerHigh": "#fcf3f8",
      "surfaceContainerHighest": "#fef9fc",
      "onSurface": "#1c1b1f",
      "onSurfaceVariant": "#524346",
      "primary": "#bb0054",
      "onPrimary": "#ffffff",
      "primaryContainer": "#ffd9e1",
      "onPrimaryContainer": "#3f0017",
      "secondary": "#bb0054",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#efbad4",
      "onSecondaryContainer": "#d1377c",
      "tertiary": "#006638",
      "onTertiary": "#ffffff",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#847376",
      "outlineVariant": "#cac4d0"
    }
  },
  {
    "id": "nord",
    "label": "Nord",
    "dark": {
      "background": "#2e3440",
      "surface": "#2e3440",
      "surfaceContainerLowest": "#373f4d",
      "surfaceContainerLow": "#3e4756",
      "surfaceContainer": "#414c5c",
      "surfaceContainerHigh": "#4e5766",
      "surfaceContainerHighest": "#505968",
      "onSurface": "#eceff4",
      "onSurfaceVariant": "#eceff4",
      "primary": "#88c0d0",
      "onPrimary": "#2e3440",
      "primaryContainer": "#88c0d0",
      "onPrimaryContainer": "#2e3440",
      "secondary": "#81a1c1",
      "onSecondary": "#2e3440",
      "secondaryContainer": "#506275",
      "onSecondaryContainer": "#88c0d0",
      "tertiary": "#5e81ac",
      "onTertiary": "#000000",
      "error": "#f2b8b5",
      "errorContainer": "#bf616a",
      "onErrorContainer": "#000000",
      "outline": "#6d717b",
      "outlineVariant": "#90939a"
    },
    "light": {
      "background": "#eceff4",
      "surface": "#e5e9f0",
      "surfaceContainerLowest": "#d1d7e0",
      "surfaceContainerLow": "#d6dce6",
      "surfaceContainer": "#dae0ea",
      "surfaceContainerHigh": "#e9edf3",
      "surfaceContainerHighest": "#f2f4f8",
      "onSurface": "#2e3440",
      "onSurfaceVariant": "#2e3440",
      "primary": "#5e81ac",
      "onPrimary": "#000000",
      "primaryContainer": "#5e81ac",
      "onPrimaryContainer": "#000000",
      "secondary": "#81a1c1",
      "onSecondary": "#2e3440",
      "secondaryContainer": "#91b4d7",
      "onSecondaryContainer": "#2e3440",
      "tertiary": "#88c0d0",
      "onTertiary": "#2e3440",
      "error": "#b3261e",
      "errorContainer": "#bf616a",
      "onErrorContainer": "#000000",
      "outline": "#2e3440",
      "outlineVariant": "#d8dee9"
    }
  },
  {
    "id": "strawberry_daiquiri",
    "label": "草莓黛绮莉",
    "dark": {
      "background": "#201a1a",
      "surface": "#201a1a",
      "surfaceContainerLowest": "#2c2222",
      "surfaceContainerLow": "#302525",
      "surfaceContainer": "#322727",
      "surfaceContainerHigh": "#3c2f2f",
      "surfaceContainerHighest": "#463737",
      "onSurface": "#f7dcdd",
      "onSurfaceVariant": "#e1bec0",
      "primary": "#ffb2b8",
      "onPrimary": "#67001d",
      "primaryContainer": "#d53855",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#ed4a65",
      "onSecondary": "#201a1a",
      "secondaryContainer": "#91002a",
      "onSecondaryContainer": "#ffffff",
      "tertiary": "#e8c08e",
      "onTertiary": "#201a1a",
      "error": "#ffb4ab",
      "errorContainer": "#93000a",
      "onErrorContainer": "#ffdad6",
      "outline": "#a9898b",
      "outlineVariant": "#594042"
    },
    "light": {
      "background": "#fafafa",
      "surface": "#fafafa",
      "surfaceContainerLowest": "#f7dcdd",
      "surfaceContainerLow": "#fde2e3",
      "surfaceContainer": "#f6eaed",
      "surfaceContainerHigh": "#fff0f0",
      "surfaceContainerHighest": "#ffffff",
      "onSurface": "#261819",
      "onSurfaceVariant": "#594042",
      "primary": "#a10833",
      "onPrimary": "#ffffff",
      "primaryContainer": "#d53855",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#a10833",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#d53855",
      "onSecondaryContainer": "#f6eaed",
      "tertiary": "#5f441d",
      "onTertiary": "#ffffff",
      "error": "#ba1a1a",
      "errorContainer": "#ffdad6",
      "onErrorContainer": "#410002",
      "outline": "#8d7071",
      "outlineVariant": "#e1bec0"
    }
  },
  {
    "id": "tako",
    "label": "Tako",
    "dark": {
      "background": "#21212e",
      "surface": "#21212e",
      "surfaceContainerLowest": "#20202e",
      "surfaceContainerLow": "#262636",
      "surfaceContainer": "#2a2a3c",
      "surfaceContainerHigh": "#303044",
      "surfaceContainerHighest": "#36364d",
      "onSurface": "#e3e0f2",
      "onSurfaceVariant": "#cbc4ce",
      "primary": "#f3b375",
      "onPrimary": "#38294e",
      "primaryContainer": "#f3b375",
      "onPrimaryContainer": "#38294e",
      "secondary": "#f3b375",
      "onSecondary": "#38294e",
      "secondaryContainer": "#5c4d4b",
      "onSecondaryContainer": "#f3b375",
      "tertiary": "#66577e",
      "onTertiary": "#f3b375",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#958f99",
      "outlineVariant": "#49454f"
    },
    "light": {
      "background": "#f7f5ff",
      "surface": "#f7f5ff",
      "surfaceContainerLowest": "#d7d0da",
      "surfaceContainerLow": "#dfd8e2",
      "surfaceContainer": "#e8e0eb",
      "surfaceContainerHigh": "#eee6f1",
      "surfaceContainerHighest": "#f7eefa",
      "onSurface": "#1b1b22",
      "onSurfaceVariant": "#49454e",
      "primary": "#66577e",
      "onPrimary": "#f3b375",
      "primaryContainer": "#66577e",
      "onPrimaryContainer": "#f3b375",
      "secondary": "#66577e",
      "onSecondary": "#f3b375",
      "secondaryContainer": "#c8bed0",
      "onSecondaryContainer": "#66577e",
      "tertiary": "#f3b375",
      "onTertiary": "#574360",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#7a757e",
      "outlineVariant": "#cac4d0"
    }
  },
  {
    "id": "teal_turquoise",
    "label": "青绿与碧蓝",
    "dark": {
      "background": "#202125",
      "surface": "#202125",
      "surfaceContainerLowest": "#202c2e",
      "surfaceContainerLow": "#222f31",
      "surfaceContainer": "#233133",
      "surfaceContainerHigh": "#28383a",
      "surfaceContainerHighest": "#2f4244",
      "onSurface": "#dfdeda",
      "onSurfaceVariant": "#dfdeda",
      "primary": "#40e0d0",
      "onPrimary": "#000000",
      "primaryContainer": "#40e0d0",
      "onPrimaryContainer": "#000000",
      "secondary": "#40e0d0",
      "onSecondary": "#000000",
      "secondaryContainer": "#18544e",
      "onSecondaryContainer": "#40e0d0",
      "tertiary": "#bf1f2f",
      "onTertiary": "#ffffff",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#899391",
      "outlineVariant": "#49454f"
    },
    "light": {
      "background": "#fafafa",
      "surface": "#fafafa",
      "surfaceContainerLowest": "#e1e9e7",
      "surfaceContainerLow": "#e6eeec",
      "surfaceContainer": "#ebf3f1",
      "surfaceContainerHigh": "#f0f8f6",
      "surfaceContainerHighest": "#f7fffd",
      "onSurface": "#050505",
      "onSurfaceVariant": "#050505",
      "primary": "#008080",
      "onPrimary": "#ffffff",
      "primaryContainer": "#008080",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#008080",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#cfe5e4",
      "onSecondaryContainer": "#008080",
      "tertiary": "#ff7f7f",
      "onTertiary": "#000000",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#6f7977",
      "outlineVariant": "#cac4d0"
    }
  },
  {
    "id": "tidal_wave",
    "label": "浪潮",
    "dark": {
      "background": "#001c3b",
      "surface": "#001c3b",
      "surfaceContainerLowest": "#072642",
      "surfaceContainerLow": "#072947",
      "surfaceContainer": "#082b4b",
      "surfaceContainerHigh": "#093257",
      "surfaceContainerHighest": "#0a3861",
      "onSurface": "#d5e3ff",
      "onSurfaceVariant": "#bfc8cc",
      "primary": "#5ed4fc",
      "onPrimary": "#003544",
      "primaryContainer": "#004d61",
      "onPrimaryContainer": "#b8eaff",
      "secondary": "#5ed4fc",
      "onSecondary": "#003544",
      "secondaryContainer": "#004d61",
      "onSecondaryContainer": "#b8eaff",
      "tertiary": "#92f7bc",
      "onTertiary": "#001c3b",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#8a9296",
      "outlineVariant": "#49454f"
    },
    "light": {
      "background": "#fdfbff",
      "surface": "#fdfbff",
      "surfaceContainerLowest": "#e2e8ec",
      "surfaceContainerLow": "#e5ecf1",
      "surfaceContainer": "#e8eff5",
      "surfaceContainerHigh": "#edf4fa",
      "surfaceContainerHighest": "#f5faff",
      "onSurface": "#001c3b",
      "onSurfaceVariant": "#40484c",
      "primary": "#006780",
      "onPrimary": "#ffffff",
      "primaryContainer": "#b4d4df",
      "onPrimaryContainer": "#001f28",
      "secondary": "#006780",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#9ae1ff",
      "onSecondaryContainer": "#001f28",
      "tertiary": "#92f7bc",
      "onTertiary": "#001c3b",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#70787c",
      "outlineVariant": "#cac4d0"
    }
  },
  {
    "id": "yinyang",
    "label": "阴阳",
    "dark": {
      "background": "#1e1e1e",
      "surface": "#1e1e1e",
      "surfaceContainerLowest": "#2a2a2a",
      "surfaceContainerLow": "#2d2d2d",
      "surfaceContainer": "#313131",
      "surfaceContainerHigh": "#383838",
      "surfaceContainerHighest": "#3f3f3f",
      "onSurface": "#e6e6e6",
      "onSurfaceVariant": "#d1d1d1",
      "primary": "#ffffff",
      "onPrimary": "#5a5a5a",
      "primaryContainer": "#ffffff",
      "onPrimaryContainer": "#000000",
      "secondary": "#ffffff",
      "onSecondary": "#5a5a5a",
      "secondaryContainer": "#717171",
      "onSecondaryContainer": "#e4e4e4",
      "tertiary": "#000000",
      "onTertiary": "#ffffff",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#999999",
      "outlineVariant": "#49454f"
    },
    "light": {
      "background": "#fdfdfd",
      "surface": "#fdfdfd",
      "surfaceContainerLowest": "#cfcfcf",
      "surfaceContainerLow": "#dadada",
      "surfaceContainer": "#e8e8e8",
      "surfaceContainerHigh": "#ececec",
      "surfaceContainerHighest": "#efefef",
      "onSurface": "#222222",
      "onSurfaceVariant": "#515151",
      "primary": "#000000",
      "onPrimary": "#ffffff",
      "primaryContainer": "#000000",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#000000",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#dddddd",
      "onSecondaryContainer": "#0c0c0c",
      "tertiary": "#ffffff",
      "onTertiary": "#000000",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#838383",
      "outlineVariant": "#cac4d0"
    }
  },
  {
    "id": "yotsuba",
    "label": "四叶",
    "dark": {
      "background": "#211a18",
      "surface": "#211a18",
      "surfaceContainerLowest": "#2e221f",
      "surfaceContainerLow": "#312521",
      "surfaceContainer": "#332723",
      "surfaceContainerHigh": "#413531",
      "surfaceContainerHighest": "#4c403d",
      "onSurface": "#ede0dd",
      "onSurfaceVariant": "#d8c2bc",
      "primary": "#ffb59d",
      "onPrimary": "#5f1600",
      "primaryContainer": "#862200",
      "onPrimaryContainer": "#ffdbcf",
      "secondary": "#ffb59d",
      "onSecondary": "#5f1600",
      "secondaryContainer": "#862200",
      "onSecondaryContainer": "#ffdbcf",
      "tertiary": "#d7c68d",
      "onTertiary": "#3a2f05",
      "error": "#f2b8b5",
      "errorContainer": "#8c1d18",
      "onErrorContainer": "#f9dedc",
      "outline": "#a08c87",
      "outlineVariant": "#49454f"
    },
    "light": {
      "background": "#fcfcfc",
      "surface": "#fcfcfc",
      "surfaceContainerLowest": "#ece3e0",
      "surfaceContainerLow": "#f1e7e4",
      "surfaceContainer": "#f6ebe7",
      "surfaceContainerHigh": "#faf4f2",
      "surfaceContainerHighest": "#fbf6f4",
      "onSurface": "#211a18",
      "onSurfaceVariant": "#53433f",
      "primary": "#ae3200",
      "onPrimary": "#ffffff",
      "primaryContainer": "#ffdbcf",
      "onPrimaryContainer": "#3b0a00",
      "secondary": "#ae3200",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#ebcdc2",
      "onSecondaryContainer": "#3b0a00",
      "tertiary": "#6b5e2f",
      "onTertiary": "#ffffff",
      "error": "#b3261e",
      "errorContainer": "#f9dedc",
      "onErrorContainer": "#410e0b",
      "outline": "#85736e",
      "outlineVariant": "#cac4d0"
    }
  },
  {
    "id": "tokyo_night",
    "label": "东京夜色",
    "dark": {
      "background": "#222436",
      "surface": "#222436",
      "surfaceContainerLowest": "#1e202f",
      "surfaceContainerLow": "#292c44",
      "surfaceContainer": "#2d304b",
      "surfaceContainerHigh": "#363b5d",
      "surfaceContainerHighest": "#3f466f",
      "onSurface": "#c8d3f5",
      "onSurfaceVariant": "#828bb8",
      "primary": "#82aaff",
      "onPrimary": "#1b1d2b",
      "primaryContainer": "#444a73",
      "onPrimaryContainer": "#9ab8ff",
      "secondary": "#86e1fc",
      "onSecondary": "#1b1d2b",
      "secondaryContainer": "#444a73",
      "onSecondaryContainer": "#b2ebff",
      "tertiary": "#c099ff",
      "onTertiary": "#1b1d2b",
      "error": "#ff757f",
      "errorContainer": "#c53b53",
      "onErrorContainer": "#ff8d94",
      "outline": "#828bb8",
      "outlineVariant": "#444a73"
    },
    "light": {
      "background": "#e1e2e7",
      "surface": "#e1e2e7",
      "surfaceContainerLowest": "#e4e5e9",
      "surfaceContainerLow": "#d0d5e3",
      "surfaceContainer": "#c1c9df",
      "surfaceContainerHigh": "#c4c8da",
      "surfaceContainerHighest": "#a1a6c5",
      "onSurface": "#3760bf",
      "onSurfaceVariant": "#6172b0",
      "primary": "#2e7de9",
      "onPrimary": "#ffffff",
      "primaryContainer": "#92a6d5",
      "onPrimaryContainer": "#15386a",
      "secondary": "#007197",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#a9c6d3",
      "onSecondaryContainer": "#006a83",
      "tertiary": "#9854f1",
      "onTertiary": "#ffffff",
      "error": "#f52a65",
      "errorContainer": "#e6b4c7",
      "onErrorContainer": "#6e132d",
      "outline": "#68709a",
      "outlineVariant": "#a8aecb"
    }
  },
  {
    "id": "monochrome",
    "label": "单色",
    "dark": {
      "background": "#000000",
      "surface": "#000000",
      "surfaceContainerLowest": "#000000",
      "surfaceContainerLow": "#000000",
      "surfaceContainer": "#000000",
      "surfaceContainerHigh": "#000000",
      "surfaceContainerHighest": "#000000",
      "onSurface": "#ffffff",
      "onSurfaceVariant": "#ffffff",
      "primary": "#ffffff",
      "onPrimary": "#000000",
      "primaryContainer": "#ffffff",
      "onPrimaryContainer": "#000000",
      "secondary": "#ffffff",
      "onSecondary": "#000000",
      "secondaryContainer": "#777777",
      "onSecondaryContainer": "#000000",
      "tertiary": "#777777",
      "onTertiary": "#ffffff",
      "error": "#ffffff",
      "errorContainer": "#ffffff",
      "onErrorContainer": "#000000",
      "outline": "#ffffff",
      "outlineVariant": "#ffffff"
    },
    "light": {
      "background": "#ffffff",
      "surface": "#ffffff",
      "surfaceContainerLowest": "#ffffff",
      "surfaceContainerLow": "#ffffff",
      "surfaceContainer": "#ffffff",
      "surfaceContainerHigh": "#ffffff",
      "surfaceContainerHighest": "#ffffff",
      "onSurface": "#000000",
      "onSurfaceVariant": "#000000",
      "primary": "#000000",
      "onPrimary": "#ffffff",
      "primaryContainer": "#000000",
      "onPrimaryContainer": "#ffffff",
      "secondary": "#000000",
      "onSecondary": "#ffffff",
      "secondaryContainer": "#888888",
      "onSecondaryContainer": "#ffffff",
      "tertiary": "#888888",
      "onTertiary": "#ffffff",
      "error": "#000000",
      "errorContainer": "#000000",
      "onErrorContainer": "#ffffff",
      "outline": "#000000",
      "outlineVariant": "#000000"
    }
  }
];

const THEME_MAP = new Map<AppThemeId, AppThemeDefinition>(
  APP_THEMES.map((t) => [t.id, t]),
);

const DEFAULT_SETTINGS: AppearanceSettings = {
  mode: "dark",
  appTheme: "vienna",
  amoled: false,
};

export function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function loadAppearanceSettings(): AppearanceSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppearanceSettings>;
    const mode: ThemeMode =
      parsed.mode === "system" || parsed.mode === "light" || parsed.mode === "dark"
        ? parsed.mode
        : DEFAULT_SETTINGS.mode;
    const appTheme: AppThemeId =
      typeof parsed.appTheme === "string" &&
      THEME_MAP.has(parsed.appTheme as AppThemeId)
        ? (parsed.appTheme as AppThemeId)
        : DEFAULT_SETTINGS.appTheme;
    const amoled = Boolean(parsed.amoled);
    return { mode, appTheme, amoled };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveAppearanceSettings(next: AppearanceSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略存储异常
  }
  window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: next }));
}

/**
 * 解析最终生效的 Material 3 色板，纯黑 AMOLED 覆盖规则严格对齐 Mihon BaseColorScheme。
 */
export function resolveThemeTokens(
  appTheme: AppThemeId,
  isDark: boolean,
  amoled: boolean,
): ThemeColorTokens {
  const def = THEME_MAP.get(appTheme) ?? APP_THEMES[0];
  const base = isDark ? def.dark : def.light;
  if (!isDark || !amoled) return base;

  return {
    ...base,
    background: "#000000",
    surface: "#000000",
    onSurface: "#ffffff",
    surfaceContainerLowest: "#0c0c0c",
    surfaceContainerLow: "#0c0c0c",
    surfaceContainer: "#0c0c0c",
    surfaceContainerHigh: "#131313",
    surfaceContainerHighest: "#1b1b1b",
  };
}

export function resolveIsDark(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): boolean {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return systemPrefersDark;
}

const CSS_VAR_MAP: Array<[keyof ThemeColorTokens, string]> = [
  ["background", "--md-background"],
  ["surface", "--md-surface"],
  ["surfaceContainerLowest", "--md-surface-container-lowest"],
  ["surfaceContainerLow", "--md-surface-container-low"],
  ["surfaceContainer", "--md-surface-container"],
  ["surfaceContainerHigh", "--md-surface-container-high"],
  ["surfaceContainerHighest", "--md-surface-container-highest"],
  ["onSurface", "--md-on-surface"],
  ["onSurfaceVariant", "--md-on-surface-variant"],
  ["primary", "--md-primary"],
  ["onPrimary", "--md-on-primary"],
  ["primaryContainer", "--md-primary-container"],
  ["onPrimaryContainer", "--md-on-primary-container"],
  ["secondary", "--md-secondary"],
  ["onSecondary", "--md-on-secondary"],
  ["secondaryContainer", "--md-secondary-container"],
  ["onSecondaryContainer", "--md-on-secondary-container"],
  ["tertiary", "--md-tertiary"],
  ["onTertiary", "--md-on-tertiary"],
  ["error", "--md-error"],
  ["errorContainer", "--md-error-container"],
  ["onErrorContainer", "--md-on-error-container"],
  ["outline", "--md-outline"],
  ["outlineVariant", "--md-outline-variant"],
];

let lastNativeAppearanceKey = "";

function syncNativeWindowAppearance(
  isDark: boolean,
  tokens: ThemeColorTokens,
): void {
  if (!isTauri()) return;
  const key = `${isDark ? "d" : "l"}|${tokens.surfaceContainer}|${tokens.onSurface}|${tokens.background}|${tokens.outlineVariant}`;
  if (key === lastNativeAppearanceKey) return;
  lastNativeAppearanceKey = key;
  void invoke("set_window_appearance", {
    isDark,
    captionColor: tokens.surfaceContainer,
    textColor: tokens.onSurface,
    backgroundColor: tokens.background,
    borderColor: tokens.outlineVariant,
  }).catch(() => {
    lastNativeAppearanceKey = "";
  });
}

export function applyAppearanceToDocument(
  settings: AppearanceSettings,
  systemPrefersDark = getSystemPrefersDark(),
): boolean {
  const isDark = resolveIsDark(settings.mode, systemPrefersDark);
  const tokens = resolveThemeTokens(settings.appTheme, isDark, settings.amoled);
  const root = document.documentElement;
  root.setAttribute("data-theme", isDark ? "mihon-dark" : "mihon-light");
  root.style.colorScheme = isDark ? "dark" : "light";
  for (const [tokenKey, cssVar] of CSS_VAR_MAP) {
    root.style.setProperty(cssVar, tokens[tokenKey]);
  }
  root.style.setProperty("--reader-bg-gray", tokens.background);
  syncNativeWindowAppearance(isDark, tokens);
  return isDark;
}

export function useAppearance() {
  const [settings, setSettings] = useState<AppearanceSettings>(() =>
    loadAppearanceSettings(),
  );
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    getSystemPrefersDark(),
  );

  const isDark = resolveIsDark(settings.mode, systemPrefersDark);

  // 监听系统明暗偏好变化
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // 监听其他组件写入的外观变更（例如侧栏快捷切换 vs 外观设置页）
  useEffect(() => {
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<AppearanceSettings>).detail;
      if (detail) setSettings(detail);
    };
    window.addEventListener(APPEARANCE_EVENT, onCustom);
    return () => window.removeEventListener(APPEARANCE_EVENT, onCustom);
  }, []);

  // 实时写入 CSS 变量
  useEffect(() => {
    applyAppearanceToDocument(settings, systemPrefersDark);
  }, [settings, systemPrefersDark]);

  const update = useCallback((patch: Partial<AppearanceSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveAppearanceSettings(next);
      return next;
    });
  }, []);

  const setMode = useCallback((mode: ThemeMode) => update({ mode }), [update]);
  const setAppTheme = useCallback(
    (appTheme: AppThemeId) => update({ appTheme }),
    [update],
  );
  const setAmoled = useCallback(
    (amoled: boolean) => update({ amoled }),
    [update],
  );

  const toggleQuickDarkLight = useCallback(() => {
    setSettings((prev) => {
      const currentDark = resolveIsDark(prev.mode, getSystemPrefersDark());
      const next: AppearanceSettings = {
        ...prev,
        mode: currentDark ? "light" : "dark",
      };
      saveAppearanceSettings(next);
      return next;
    });
  }, []);

  return {
    settings,
    isDark,
    setMode,
    setAppTheme,
    setAmoled,
    toggleQuickDarkLight,
  };
}
