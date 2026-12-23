
export interface PortalTheme {
  id: string;
  name: string;
  dark: boolean;
  frame: string; panel: string; surface: string; hover: string; selected: string; border: string;
  accent: string; ring: string; text: string; text2: string; text3: string;
  fg: string; bg: string; cursor: string;
  /** 16 ANSI colours, normal then bright, separated by spaces. */
  ansi: string;
}

export const THEMES: readonly PortalTheme[] = [
  {
    id: "portal-default",
    name: "Portal Default",
    dark: true,
    frame: "#141729", panel: "#1d2033", surface: "#282b3d", hover: "#303548", selected: "#29364f", border: "#3a4055",
    accent: "#589cff", ring: "#589cff", text: "#e8e8e8", text2: "#9aa0b0", text3: "#9aa0b0",
    fg: "#e6e6e6", bg: "#1e1e2e", cursor: "#e6e6e6",
    ansi: "#000000 #cc0000 #00cc00 #cccc00 #5c8aff #cc00cc #00cccc #c0c0c0 #808080 #ff0000 #00ff00 #ffff00 #7aa2ff #ff00ff #00ffff #ffffff",
  },
  {
    id: "catppuccin-latte",
    name: "Catppuccin Latte",
    dark: false,
    frame: "#dce0e8", panel: "#eff1f5", surface: "#e6e9ef", hover: "#dce0e8", selected: "#d1ddf5", border: "#ccd0da",
    accent: "#185bdc", ring: "#1e66f5", text: "#4c4f69", text2: "#5c5f77", text3: "#5c5f77",
    fg: "#4c4f69", bg: "#eff1f5", cursor: "#dc8a78",
    ansi: "#5c5f77 #d20f39 #40a02b #df8e1d #1e66f5 #8839ef #179299 #bcc0cc #6c6f85 #d20f39 #40a02b #df8e1d #1e66f5 #8839ef #179299 #4c4f69",
  },
  {
    id: "catppuccin-frappe",
    name: "Catppuccin Frappé",
    dark: true,
    frame: "#232634", panel: "#303446", surface: "#292c3c", hover: "#3a3f52", selected: "#3a4056", border: "#414559",
    accent: "#babbf1", ring: "#babbf1", text: "#c6d0f5", text2: "#b5bfe2", text3: "#a5adce",
    fg: "#c6d0f5", bg: "#303446", cursor: "#f2d5cf",
    ansi: "#51576d #e78284 #a6d189 #e5c890 #8caaee #ca9ee6 #81c8be #b5bfe2 #626880 #e78284 #a6d189 #e5c890 #8caaee #ca9ee6 #81c8be #c6d0f5",
  },
  {
    id: "catppuccin-macchiato",
    name: "Catppuccin Macchiato",
    dark: true,
    frame: "#181926", panel: "#24273a", surface: "#1e2030", hover: "#363a4f", selected: "#3c4159", border: "#363a4f",
    accent: "#c6a0f6", ring: "#c6a0f6", text: "#cad3f5", text2: "#b8c0e0", text3: "#a5adcb",
    fg: "#cad3f5", bg: "#24273a", cursor: "#f4dbd6",
    ansi: "#494d64 #ed8796 #a6da95 #eed49f #8aadf4 #c6a0f6 #8bd5ca #b8c0e0 #5b6078 #ed8796 #a6da95 #eed49f #8aadf4 #c6a0f6 #8bd5ca #cad3f5",
  },
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    dark: true,
    frame: "#11111b", panel: "#1e1e2e", surface: "#181825", hover: "#313244", selected: "#3c3e54", border: "#313244",
    accent: "#fab387", ring: "#fab387", text: "#cdd6f4", text2: "#bac2de", text3: "#a6adc8",
    fg: "#cdd6f4", bg: "#1e1e2e", cursor: "#f5e0dc",
    ansi: "#45475a #f38ba8 #a6e3a1 #f9e2af #89b4fa #cba6f7 #94e2d5 #bac2de #585b70 #f38ba8 #a6e3a1 #f9e2af #89b4fa #cba6f7 #94e2d5 #cdd6f4",
  },
  {
    id: "noctalia",
    name: "Noctalia",
    dark: true,
    frame: "#11111b", panel: "#1e1e2e", surface: "#181825", hover: "#313244", selected: "#3c3e54", border: "#313244",
    accent: "#f5c2e7", ring: "#89b4fa", text: "#cdd6f4", text2: "#bac2de", text3: "#a6adc8",
    fg: "#cdd6f4", bg: "#1e1e2e", cursor: "#f5e0dc",
    ansi: "#45475a #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #a6adc8 #585b70 #f37799 #89d88b #ebd391 #74a8fc #f2aede #6bd7ca #bac2de",
  },
];

export const themeById = (id: string | undefined): PortalTheme =>
  THEMES.find((theme) => theme.id === id) ?? THEMES[0]!;

/** The theme for a device that is dark or light now: the chosen one when it fits, else the first that does. */
export const themeFor = (id: string | undefined, dark: boolean): PortalTheme =>
  [themeById(id), ...THEMES].find((theme) => theme.dark === dark)!;

/** Black or white, whichever reads better on `background`. */
export function textOn(background: string): string {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = parseInt(background.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const dark = 0.0148; // #1e2030
  return (luminance + 0.05) / (dark + 0.05) >= 1.05 / (luminance + 0.05) ? "#1e2030" : "#ffffff";
}
