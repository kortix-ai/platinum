# Blog posts

Every file `apps/web/blog/<slug>.md` is one post at `https://www.platinum.dev/blog/<slug>`.
This README is the only file here that is not a post.

## Add a post

1. Pick the slug: lowercase words joined by single hyphens (`fork-a-sandbox-per-eval`).
2. Create `apps/web/blog/<slug>.md`, front matter first:

   ```yaml
   ---
   title: Fork a sandbox for every eval run          # required, at most 120 characters
   description: One or two sentences for the index, search results and link previews.   # required, at most 300
   date: 2026-11-18                                  # required, the publish day, YYYY-MM-DD
   updated: 2026-12-02                               # optional, the day a refresh last changed it (on/after date)
   author: Jane Doe                                  # required, the byline
   tags: [snapshots, evals]                          # required, a list (may be empty: [])
   image: /blog/fork-a-sandbox-per-eval/cover.png    # optional, a file under apps/web/public
   imageAlt: What the cover image shows             # required when image is set
   cover: fork                                       # optional, the voxel piece on the generated cover (see below)
   draft: true                                       # optional, default false
   listed: true                                      # optional, default false: show it to people on /blog
   ---
   ```

3. Write the body in plain Markdown (GitHub-flavoured: tables, task lists, fenced code).
   - Start sections at `##`. The page's one `#` heading is the front matter title; a `#` in the body fails the build.
   - Put images in `apps/web/public/blog/<slug>/` and link them by site path.
     A lone image on its own line becomes a figure. The quoted title is its visible caption:
     `![What the image shows](/blog/<slug>/chart.png "The caption under the image.")`.
     Every image needs alt text; one without fails the build, as does a path with no file behind it.
   - Fence code with its language (`ts`, `python`, `bash`, …). It is highlighted like the docs.
   - Link docs pages by site path: `[Snapshots](/docs/snapshots)`.
4. Preview: `cd apps/web && bun run dev`, then open `http://localhost:3000/blog/<slug>`.
   A draft renders nowhere, not even in `next dev`: preview with `draft: false`.
5. Publish by merging the post with `draft: false` (or no `draft` line). A draft is never built into any page,
   feed or file. A published post always has its own page, a sitemap row, an llms.txt line, a feed item and an entry
   in /blog's structured data, but people see it on /blog only with `listed: true`. Only a person sets `listed: true`; an agent writing a post leaves it out.

The front matter is validated at build by `lib/blog-schema.ts`: a missing or unknown field fails the build with the
file and the field named.

## The cover

Without an `image`, a post shows a generated cover: one voxel piece from the brand set and the post's topic, in the
share-card style, dark or light with the site's theme (`/blog-cover/<slug>/<dark|light>`). The piece for each post is
one row in `lib/blog-covers.ts`; add your post there. To pick another piece in the post itself, set `cover:` to one of
`isolate`, `pause`, `fork`, `boot`, `scale`, `hallmark`, `coding-agents`, `code-interpreter`, `evaluations`,
`data-analysis`, `research-agents`, `vibe-coding`. No photos and no other illustration style.

## What publishing a post does

- `/blog` lists it, newest first; `/blog/<slug>` renders it with its own title, description and canonical URL.
- `/blog/<slug>.md` serves it as Markdown, `/blog-og/<slug>` draws its Open Graph card, `/blog/rss.xml` carries it.
- `sitemap.xml`, `llms.txt` and `llms-full.txt` list it, and the site navigation shows a "Blog" link.

While no published post exists, `/blog` is a 404 and none of the above lists anything.
