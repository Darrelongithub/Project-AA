/**
 * Project ARS identity assets: an accent rounded square carrying a chevron
 * "A" with an arrowhead — the supplied brand mark. Colors are fixed for
 * standalone assets (favicon, email); in-app inline renders use the theme's
 * --logo-acc / --logo-on variables (see crest() in views.ts).
 * Organization-owned marks remain supported separately.
 */
const ARS_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="13.2" fill="#5b4bff"/><path d="M13.2 36 24 12l10.8 24" fill="none" stroke="#ffffff" stroke-width="4.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M18.6 29.4h12m-3.8-3.8 3.8 3.8-3.8 3.8" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ARS_BANNER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="116" viewBox="0 0 720 116"><rect width="720" height="116" rx="16" fill="#0f0f17"/><rect x="26" y="22" width="72" height="72" rx="19.8" fill="#8b8dff"/><path d="M39.8 74 60 38.5l20.2 35.5" fill="none" stroke="#0a0b1c" stroke-width="6.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M47.9 62.1h24.2m-7.7-7.7 7.7 7.7-7.7 7.7" fill="none" stroke="#0a0b1c" stroke-width="5.4" stroke-linecap="round" stroke-linejoin="round"/><text x="122" y="55" fill="#f0f0f6" font-family="Manrope,Arial,sans-serif" font-size="25" font-weight="700" letter-spacing="-.4">Project ARS</text><text x="124" y="79" fill="#9292a6" font-family="Manrope,Arial,sans-serif" font-size="11" font-weight="600" letter-spacing="2.2">AUTOMATED REPLY SYSTEM</text><path d="M635 58h52" stroke="#8b8dff" stroke-width="1" opacity=".7"/><circle cx="692" cy="58" r="3" fill="#8b8dff"/></svg>`;
const b64 = (value: string): string => Buffer.from(value).toString("base64");
export const LOGO_BASE64 = b64(ARS_MARK_SVG);
export const LOGO_WHITE_BASE64 = b64(ARS_MARK_SVG);
export const FAVICON_BASE64 = b64(ARS_MARK_SVG);
export const EMAIL_BANNER_BASE64 = b64(ARS_BANNER_SVG);
