#!/usr/bin/env node
import { main } from './main.ts';

main().then((code) => process.exit(code), (e) => {
  console.error(e);
  process.exit(1);
});
