/**
 * The options the renderer loads `@xterm/addon-image` with. The pty-host's
 * mirror reads them too, so the graphics limits it reports on the renderer's
 * behalf (#18364) are the ones the renderer would report.
 */
export const TERMINAL_IMAGE_ADDON_OPTIONS = { pixelLimit: 2_000_000, storageLimit: 8 } as const;
