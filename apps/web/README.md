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

Typography uses JetBrains Mono and Inter through `next/font`. Inter is bundled
locally: Next 16.2.6's generated Google Inter loader failed in Vercel with
`next/font/google queries have exactly one entry`. The local variable font keeps
the existing `--font-inter`, normal style, 400–600 weights and `swap` behavior.
The complete 350,460-byte font preserves non-Latin coverage rather than silently
replacing it with a Latin-only subset.

JetBrains Mono and the docs' IBM Plex Sans followed on 2026-11-16, after the same
error failed the prod web deploy of 3af3d0691 (and a main deploy on 11-14). Their
files are the ones `next/font/google` served on prod, one per script with the
same `unicode-range`, so nothing renders differently: `app/fonts/jetbrains-mono.ts`
and `app/fonts/ibm-plex-sans.ts` pin each file's sha256. No font is fetched from
Google at build time any more; `test/self-hosted-fonts.test.ts` keeps it that way.

Source: [Google Fonts Inter](https://github.com/google/fonts/tree/main/ofl/inter),
`Inter[opsz,wght].ttf` Git blob `047c92f6e2212473dc436020afed689527076d44`.
Its redistribution license is retained in `app/fonts/inter/OFL.txt`.
Convert without subsetting using FontTools 4.61.1:

```bash
uvx --from 'fonttools[woff]==4.61.1' fonttools ttLib.woff2 compress Inter.ttf -o app/fonts/inter/Inter.woff2
```

The bundled WOFF2 SHA-256 is
`13b4cddc57045d40b411008e61588c8f81aa0bd72fe884624831a0ff9c4d159a`.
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
