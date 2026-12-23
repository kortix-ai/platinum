import { plugin } from 'bun';
import { setDefaultTimeout } from 'bun:test';

/** 30 s for every test that names no limit of its own: many start the CLI again and again, and need close to bun's 5 s on a busy
 *  machine. bun forgets the default after each test file, so it is set as each one is about to load, not once here. */
plugin({
  name: 'default-timeout',
  setup(build) {
    build.onResolve({ filter: /\.test\.ts$/ }, () => {
      setDefaultTimeout(30_000);
      return undefined; // the file is found as usual
    });
  },
});
