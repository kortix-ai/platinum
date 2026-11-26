'use client';

// Where floating layers (menus, popovers, dialogs, tooltips, selects) mount. A portal escapes its theme
// wrapper, so a light `.pt-light` subtree would paint its menus dark at <body>. Wrap a themed subtree in
// <UiPortalProvider container={el}> and every layer inside it mounts into `el` and keeps its tokens.
// Without a provider layers mount at <body>, which follows `html.pt-boot-light` (the dashboard keeps it in step).

import { createContext, useContext, type ReactNode } from 'react';

const PortalContext = createContext<HTMLElement | null>(null);

export function UiPortalProvider({ container, children }: { container: HTMLElement | null; children: ReactNode }) {
  return <PortalContext.Provider value={container}>{children}</PortalContext.Provider>;
}

/** The element layers mount into, or undefined for <body>. */
export const usePortalContainer = () => useContext(PortalContext) ?? undefined;
