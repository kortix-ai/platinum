// Where a browser without a fingerprint appears to be, for an exit in a country that geo.ts's own
// table does not list but the fingerprint's does (the rest of launchGeo: proxy.test.ts).

import { expect, test } from 'bun:test';
import { KNOWN_COUNTRIES, launchGeo } from './geo';
import { SUPPORTED_COUNTRIES } from './fingerprint';

test('an exit outside geo.ts\'s table takes the fingerprint table\'s place, and keeps the lookup\'s zone', () => {
  // Kazakhstan is only in the fingerprint's table. Before, it kept the image's UTC and en-US.
  expect(launchGeo(null, { country: 'KZ', timezone: 'Asia/Aqtobe' }))
    .toEqual({ country: 'KZ', timezone: 'Asia/Aqtobe', locale: 'ru-KZ', languages: ['ru-KZ', 'ru', 'en-US', 'en'] });
  expect(launchGeo('kz')).toEqual({ country: 'KZ', timezone: 'Asia/Almaty', locale: 'ru-KZ', languages: ['ru-KZ', 'ru', 'en-US', 'en'] });
  // A lookup zone outside the country is still not used.
  expect(launchGeo('KZ', { country: 'RU', timezone: 'Europe/Moscow' }).timezone).toBe('Asia/Almaty');
  // geo.ts's own row wins where both tables have one (the fingerprint's Belgium is fr-BE).
  expect(launchGeo('BE').locale).toBe('nl-BE');
  expect(launchGeo('XX')).toEqual({ country: 'XX', timezone: null, locale: 'en-US', languages: ['en-US', 'en'] });
  expect(SUPPORTED_COUNTRIES.filter((c) => !KNOWN_COUNTRIES.includes(c))).toEqual([]);
});
