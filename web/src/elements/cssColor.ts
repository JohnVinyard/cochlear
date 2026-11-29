/**
 * Resolves a CSS custom property to a colour a canvas can use.
 *
 * Reading a custom property with getPropertyValue gives back its raw text, which
 * for our tokens is `light-dark(#fff, #000)` (styles/tokens.css): canvas can't
 * parse that.  Setting it as a probe's `color` lets the browser resolve it for
 * the element's colour scheme, and gives back plain rgb().
 */
export const cssColor = (host: HTMLElement, property: string, fallback: string): string => {
    if (!host.isConnected) return fallback;
    const probe = document.createElement('span');
    probe.style.display = 'none';
    probe.style.color = `var(${property}, ${fallback})`;
    (host.shadowRoot ?? host).appendChild(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour || fallback;
};

/** Canvas-drawing elements redraw on this (fired on window by src/theme.ts) */
export const THEME_CHANGE = 'themechange';
