// The managed US exits an exit race prefers where the zone preference is on (browsers.exit_zone_preference, per org
// browserExitZones; config.ts exitPreferredZones, exitRace.ts startExitRace): the United States' Eastern and Central zones,
// where the managed pool is deep enough that a first-page block's switch, which keeps the page's UTC offset
// (blockRecovery.ts), finds another exit. No imports: config.ts reads it for its default.

export const US_PREFERRED_EXIT_ZONES: readonly string[] = [
  // Eastern
  'America/New_York', 'America/Detroit', 'America/Kentucky/Louisville', 'America/Kentucky/Monticello',
  'America/Indiana/Indianapolis', 'America/Indiana/Vincennes', 'America/Indiana/Winamac', 'America/Indiana/Marengo',
  'America/Indiana/Petersburg', 'America/Indiana/Vevay',
  // Central
  'America/Chicago', 'America/Indiana/Tell_City', 'America/Indiana/Knox', 'America/Menominee',
  'America/North_Dakota/Center', 'America/North_Dakota/New_Salem', 'America/North_Dakota/Beulah',
];
