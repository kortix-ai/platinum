// The fonts a Windows fingerprint shows. The guest is Linux and has Linux's fonts (image.ts
// DESKTOP_FONT_PACKAGES): a page that measures font names (a span in 'Segoe UI', serif against one
// in serif alone) found Ubuntu, DejaVu, Liberation and Noto under a Windows user agent, and 5 of
// the 55 families pixelscan expects of Windows (Arial, Calibri, Cambria, Cambria Math and Courier
// New, which Chromium matches to their metric-compatible Liberation, Carlito and Caladea faces). So
// pixelscan read the fingerprint as masked (its fonts check never passed, 2026-12-04).
//
// For a Windows fingerprint Chromium starts with a fontconfig file of its own (FONTCONFIG_FILE,
// image.ts supervisor) that includes the system's and adds three rules for a family a page asks
// for by name:
//   1. A Windows family keeps its name: no rule touches it.
//   2. Any other name (Ubuntu, DejaVu Sans, Liberation Sans, ...) is replaced by a name no face has,
//      then HIDDEN. Chromium takes a face only when it is the family asked for, the family after the
//      rules, or a metric-compatible one; HIDDEN is none of those, so the page's next family is used,
//      as on Windows.
//   3. A Windows family that Chromium has no metric-compatible face for is asked for as the face
//      that stands in for it (Segoe UI as Noto Sans, ...). Chromium takes the face when the family
//      after the rules is the family matched (Skia's SkFontConfigInterfaceDirect), as it does for
//      a user's own alias.
// Chromium's UI font, what CSS system-ui renders with, is named by a switch (SYSTEM_FONT, image.ts
// supervisor): Segoe UI, as on Windows, so it is found by name like any other family, through the
// rules above. Without it, system-ui measured as DejaVu Sans (761 px where 'Segoe UI' measured 729;
// guest, 2026-12-04), a difference FingerprintJS's fontPreferences reads.
// The rules run before the system's, in that order, and test the first family only (the name the
// page asked for). Generic families (sans-serif, monospace, ...) are kept: Chromium resolves them
// through its settings to Arial, Times New Roman, Monospace, Comic Sans MS and Impact.
// Faces Chromium picks for a character it has no glyph for are found by coverage, not by name, so
// every script still renders. Not covered:
//   - CSS local(): Chromium's unique-name lookup reads the files' own full and PostScript names, not
//     fontconfig's rules, so local("Ubuntu") or local("DejaVu Sans") still loads and no Windows name
//     does (guest, 2026-12-04). Chromium 155 has no switch for it: the Blink feature that once
//     chose that lookup (FontSrcLocalMatching) is not in its binary.
//   - HIDDEN's own face: asked for by its own name it is found (D050000L, a URW dingbats face).
//   - The glyphs themselves: a stand-in is not the Windows face, so text measures differently.

/** [the Windows family, the face here that stands in for it]; null: Chromium already matches it
 *  (metric-compatible: Liberation Sans/Serif/Mono, Carlito, Caladea). The 55 of pixelscan's
 *  Windows list (its /s/api/gf, 2026-12-04), FingerprintJS's Windows hits and creepjs's version
 *  markers, each on a Windows 10 or 11 desktop as installed. A stand-in has Latin glyphs where it
 *  can, so the family measures as present; two families share one only where nothing else fits. */
export const WINDOWS_FONTS: readonly (readonly [string, string | null])[] = [
  ['Arial', null], ['Times New Roman', null], ['Courier New', null], ['Calibri', null], ['Cambria', null], ['Cambria Math', null],
  ['Segoe UI', 'Noto Sans'], ['Segoe UI Light', 'Lato Light'], ['Segoe UI Semilight', 'Noto Sans Display'],
  ['Segoe UI Semibold', 'Lato Semibold'], ['Segoe UI Black', 'Lato Black'], ['Segoe UI Emoji', 'Noto Color Emoji'],
  ['Segoe UI Symbol', 'Noto Sans Symbols2'], ['Segoe UI Historic', 'Khmer OS System'], ['Segoe MDL2 Assets', 'FontAwesome'],
  ['HoloLens MDL2 Assets', 'OpenSymbol'], ['Segoe Print', 'Purisa'], ['Segoe Script', 'Z003'], ['Ink Free', 'Chilanka'],
  ['Comic Sans MS', 'Karumbi'], ['Verdana', 'DejaVu Sans'], ['Tahoma', 'DejaVu Sans Condensed'], ['Trebuchet MS', 'Ubuntu'],
  ['Microsoft Sans Serif', 'FreeSans'], ['Lucida Sans Unicode', 'Roboto'], ['Franklin Gothic', 'Liberation Sans Narrow'],
  ['Franklin Gothic Medium', 'Nimbus Sans Narrow'], ['Arial Black', 'Lato Heavy'], ['Impact', 'Roboto Condensed'],
  ['Bahnschrift', 'Ubuntu Condensed'], ['Candara', 'Lato'], ['Corbel', 'Lato Medium'], ['Georgia', 'DejaVu Serif'],
  ['Palatino Linotype', 'P052'], ['Constantia', 'C059'], ['Sitka Small', 'Noto Serif'], ['Sitka Text', 'Noto Serif Display'],
  ['Gabriola', 'URW Bookman'], ['Sylfaen', 'Yrsa'], ['Consolas', 'DejaVu Sans Mono'], ['Lucida Console', 'Noto Mono'],
  ['Marlett', 'D050000L'], ['Webdings', 'Noto Sans Math'], ['Wingdings', 'Noto Music'], ['Symbol', 'Standard Symbols PS'],
  ['Ebrima', 'Abyssinica SIL'], ['Gadugi', 'Noto Sans Cherokee'], ['Javanese Text', 'Gayathri'], ['Leelawadee UI', 'Waree'],
  ['Myanmar Text', 'Padauk'], ['Nirmala UI', 'Lohit Devanagari'], ['Mongolian Baiti', 'Noto Sans Mongolian'],
  ['MV Boli', 'Noto Sans Thaana'], ['Microsoft Himalaya', 'Tibetan Machine Uni'], ['Microsoft New Tai Lue', 'Garuda'],
  ['Microsoft PhagsPa', 'Kinnari'], ['Microsoft Tai Le', 'Laksaman'], ['Microsoft Yi Baiti', 'Noto Sans Yi'],
  // The CJK faces here (Noto CJK) share their Latin glyphs, and a page that draws each family on a
  // canvas keeps only the distinct drawings (pixelscan): one each, then faces with Latin of their own.
  ['MS Gothic', 'Noto Sans Mono CJK JP'], ['MS PGothic', 'Noto Sans CJK JP'], ['SimSun', 'Noto Serif CJK SC'],
  ['Microsoft YaHei', 'Loma'], ['MS UI Gothic', 'Tlwg Typo'], ['Yu Gothic', 'Meera'], ['Yu Gothic UI', 'Sawasdee'],
  ['Malgun Gothic', 'Umpush'], ['Microsoft YaHei UI', 'Norasi'], ['SimSun-ExtB', 'Tlwg Typewriter'], ['NSimSun', 'Tlwg Mono'],
  ['Microsoft JhengHei', 'Phetsarath OT'], ['Microsoft JhengHei UI', 'Manjari'], ['MingLiU-ExtB', 'Rachana'],
  ['PMingLiU-ExtB', 'Nakula'], ['MingLiU_HKSCS-ExtB', 'Sahadeva'],
];
/** Windows 11's own (creepjs reads Segoe Fluent Icons as Windows 11: under a Windows 10
 *  platformVersion it would be a lie, so a Windows 10 fingerprint has none of these). */
export const WINDOWS_11_FONTS: readonly (readonly [string, string])[] = [
  ['Segoe Fluent Icons', 'Noto Sans Symbols'], ['Segoe UI Variable', 'Rasa'], ['Cascadia Code', 'Noto Sans Mono'], ['Cascadia Mono', 'Ubuntu Mono'],
];
/** CSS's generic families and the names Chromium itself asks fontconfig for. */
const GENERIC = ['sans-serif', 'serif', 'monospace', 'sans', 'mono', 'cursive', 'fantasy', 'system-ui', 'emoji', 'math', 'fangsong'];
/** What a hidden name is asked for as: a family no face has (the family after the rules, which
 *  Chromium compares with the face matched), then a symbol face whose own name is in no Windows or
 *  Linux font list, so the face matched is never the family asked for nor metric-compatible with
 *  it. With the symbol face alone the face matched is the family after the rules, which Chromium
 *  takes (measured: Ubuntu, DejaVu Sans and Lato all read as installed). */
export const HIDDEN = ['pt-no-such-font', 'D050000L'] as const;

/** Chromium's UI font for a Windows font set (--system-font-family, image.ts supervisor): what CSS
 *  system-ui renders with. Measured in the guest's Chromium 155 and in 159: with the switch,
 *  system-ui is the face 'Segoe UI' finds; a fontconfig rule on "sans" (Chromium's default) moved it
 *  in 155 only. */
export const SYSTEM_FONT = 'Segoe UI';

/** The fontconfig file for a Windows fingerprint. */
export function windowsFontConfig(win11: boolean): string {
  const all = [...WINDOWS_FONTS, ...(win11 ? WINDOWS_11_FONTS : [])];
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const first = (name: string, cmp = 'eq') => `<test qual="first" name="family" compare="${cmp}"><string>${esc(name)}</string></test>`;
  const keep = [...GENERIC, ...all.map(([w]) => w)];
  return '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig>'
    + `<match target="pattern">${keep.map((n) => first(n, 'not_eq')).join('')}`
    + `<edit name="family" mode="assign_replace" binding="strong">${HIDDEN.map((h) => `<string>${h}</string>`).join('')}</edit></match>`
    + all.filter(([, s]) => s).map(([w, s]) => `<match target="pattern">${first(w)}<edit name="family" mode="assign" binding="strong"><string>${esc(s!)}</string></edit></match>`).join('')
    + '<include ignore_missing="no">/etc/fonts/fonts.conf</include></fontconfig>\n';
}

/** The create env that names a fingerprint's font set (fingerprint.ts fingerprintEnv), read by the
 *  supervisor at each Chromium start (image.ts). Unset: the guest's own fonts, as for Linux. */
export const FONTS_ENV = 'PT_BROWSER_FONTS';
/** The two font sets, by the value of FONTS_ENV: each is a guest file `fontconfig-<value>.conf`. */
export const FONT_SETS = ['windows', 'windows-11'] as const;

/** The font set for a fingerprint: Windows 11's for a Windows platformVersion of 13 and up (as
 *  Chrome reports Windows 11), Windows 10's below that; none for Linux (its own) or macOS (not
 *  done: the guest has none of its faces either). */
export function fontSetFor(fp: { platform: string; uaMetadata: { platformVersion: string } }): (typeof FONT_SETS)[number] | null {
  if (fp.platform !== 'windows') return null;
  return Number(fp.uaMetadata.platformVersion.split('.')[0]) >= 13 ? 'windows-11' : 'windows';
}
