This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

Typography uses two families, Inter and Obel Mono, through `next/font/local`. Inter is bundled
locally: Next 16.2.6's generated Google Inter loader failed in Vercel with
`next/font/google queries have exactly one entry`. The local variable font keeps
the existing `--font-inter`, normal style, 400–600 weights and `swap` behavior.
Non-Latin coverage is kept without making every page pay for it:
`scripts/build-inter-subsets.py` splits the complete font into one file per
script (Latin 117 KB, preloaded; Latin-Ext, Cyrillic, Greek and the rest on
demand through each face's `unicode-range`) and writes `app/fonts/inter.ts`,
which `app/layout.tsx` stacks into `--font-inter`. The files cover exactly the
complete font's codepoints, glyph outlines untouched; `test/inter-fonts.test.ts`
checks both. Until 2026-11-16 every page preloaded the complete 342 KB file.

Obel Mono (typographic.systems/obel-mono, SIL OFL 1.1) is the monospace face. It
replaced JetBrains Mono, and Inter replaced the docs' IBM Plex Sans, on 2026-11-24.
`scripts/build-obel-subsets.py` cuts the release's variable font to weights
300–600 and splits it by script with the same `unicode-range` scheme (Latin 26 KB,
preloaded); `app/fonts/obel-mono.ts` pins each file's sha256. No font is fetched
from Google at build time; `test/self-hosted-fonts.test.ts` keeps it that way.

Source: [Google Fonts Inter](https://github.com/google/fonts/tree/main/ofl/inter),
`Inter[opsz,wght].ttf` Git blob `047c92f6e2212473dc436020afed689527076d44`.
Its redistribution license is retained in `app/fonts/inter/OFL.txt`.
Convert without subsetting using FontTools 4.61.1:

```bash
uvx --from 'fonttools[woff]==4.61.1' fonttools ttLib.woff2 compress Inter.ttf -o app/fonts/inter/Inter.woff2
```

The bundled WOFF2 SHA-256 is
`13b4cddc57045d40b411008e61588c8f81aa0bd72fe884624831a0ff9c4d159a`. It is the
source of the per-script files and is not served itself; after replacing it, run
`uv run --with 'fonttools[woff]==4.68.0' python scripts/build-inter-subsets.py`.
This removes Inter's build-time Google fetch/resolution; it is not a claim that
the web page became faster.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
