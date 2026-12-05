// Before each Chromium start of a headful browser (image.ts supervisor), as the browser user: the
// profile's page zoom levels are removed, so a zoom set during a session (a drive link's person can
// still reach the app menu's Zoom) never outlives its Chromium. A page's zoom moves its
// devicePixelRatio, which a fingerprint reads, and Chromium keeps it per site in the profile.
// argv[2]: the profile's Preferences file. A missing or unreadable file is left as it is. The new
// file is written beside it and renamed over it, so a crash halfway never leaves Chromium a
// truncated profile, and a link put where the file is gets replaced, never followed.
'use strict';
const fs = require('fs');
const file = process.argv[2];
let prefs;
try { prefs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { process.exit(0); }
const part = prefs && prefs.partition;
if (!part || typeof part !== 'object') process.exit(0);
let changed = false;
for (const k of ['per_host_zoom_levels', 'default_zoom_level']) if (k in part) { delete part[k]; changed = true; }
if (!changed) process.exit(0);
const tmp = `${file}.pt-unzoom`;
try {
  fs.writeFileSync(tmp, JSON.stringify(prefs), { mode: fs.statSync(file).mode & 0o777, flag: 'w' });
  fs.renameSync(tmp, file);
} catch (e) {
  try { fs.rmSync(tmp, { force: true }); } catch {}
  console.error('[pt-unzoom]', e.message);
}
