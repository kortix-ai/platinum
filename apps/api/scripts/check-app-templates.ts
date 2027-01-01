#!/usr/bin/env bun
// Every app template (apps/api/templates) can be read, and its image can be pulled by anybody and runs on our hosts.
// The first is also a unit test (src/apps/templates.test.ts); this one asks the registries.
// Run: bun apps/api/scripts/check-app-templates.ts
import { appTemplates } from '../src/apps/templates';
import { PROBE_DEADLINE_MS, anonymousPull } from '../src/registryProbe';

/** Every host is x86-64. */
const ARCH = 'amd64';
const said = await Promise.all(appTemplates().map(async (t) => {
  let answer = await anonymousPull(t.image, undefined, PROBE_DEADLINE_MS, ARCH);
  // No answer is not a no.
  for (let again = 0; answer.public === null && again < 2; again++) {
    await Bun.sleep(5_000);
    answer = await anonymousPull(t.image, undefined, PROBE_DEADLINE_MS, ARCH);
  }
  console.log(answer.public ? `ok    ${t.id}  ${t.image}` : `FAIL  ${t.id}  ${answer.reason}`);
  return answer.public === true;
}));
if (!said.length) console.log('FAIL  no templates');
process.exit(said.length && said.every(Boolean) ? 0 : 1);
