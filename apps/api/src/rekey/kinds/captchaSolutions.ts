// The answer to a CAPTCHA, kept for the browser that asked. It is dropped within minutes, but only where a solver is
// configured (browsers/captcha.ts startCaptchaLoops), and one that is still there is opened however old it is.
import { solutionAad } from '../../browsers/captcha';
import { browserCaptchaSolves as t } from '../../browsers/schema';
import type { EncryptedSecretV2 } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ org: string; id: string; solution?: EncryptedSecretV2 }>({
  name: 'captcha-solutions', places: ['browser_captcha_solves.solution_enc'], scope: 'regional', table: t, id: t.id,
  columns: { org: t.orgId, id: t.id, solution: t.solutionEnc }, sealed: ['solution'],
  again: (r, again) => ({ solution: again(r.solution, solutionAad(r.org, r.id)) }),
});
