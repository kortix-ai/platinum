import type { Root, Link } from 'mdast'
import { visit } from 'unist-util-visit'
import path from 'node:path'

/**
 * remark-md-links
 *
 * The repo docs cross-link each other with relative Markdown paths —
 * `[templates](templates.md)`, `[snapshots](../snapshots.md)`,
 * `[archive](sandboxes.md#archive)`. Left alone, the browser resolves those
 * against the current page URL (`/docs/quickstart/templates.md`) and 404s /
 * serves raw markdown. This rewrites every relative `*.md` link to its rendered
 * docs URL (`/docs/templates`, `/docs/snapshots`, `/docs/sandboxes#archive`),
 * resolved from the current file's directory under content/docs so bare sibling
 * links in `sdk/` (`python.md`) and `../` links up to root both land right.
 *
 * A link to a folder's `index.md` lands on the folder's page: Fumadocs serves
 * `self-hosting/architecture/index.md` at `/docs/self-hosting/architecture`, and
 * `/docs/self-hosting/architecture/index` is a 404 (three "Architecture overview"
 * links were, until 2026-11-14).
 *
 * External URLs, site-absolute links (`/docs/api`), and pure anchors are left
 * untouched. Keeps the source markdown portable — it still renders as plain .md.
 */
export default function remarkMdLinks() {
  return (tree: Root, file: { path?: string; history?: string[] }): void => {
    const abs = (file?.path || file?.history?.[file.history.length - 1] || '').replace(/\\/g, '/')
    const marker = '/content/docs/'
    const i = abs.indexOf(marker)
    // Directory of the current page relative to the docs root: '.' for a
    // top-level page, 'sdk' for docs/sdk/*. Falls back to '.' if the path is
    // unavailable (top-level pages still resolve correctly).
    const relFromRoot = i >= 0 ? abs.slice(i + marker.length) : (abs.split('/').pop() ?? '')
    const dir = path.posix.dirname(relFromRoot)

    visit(tree, 'link', (node: Link) => {
      const url = node.url || ''
      if (!url || /^[a-z]+:/i.test(url) || url.startsWith('/') || url.startsWith('#')) return
      const m = url.match(/^([^#?]*?)\.md(#.*)?$/)
      if (!m) return
      const resolved = path.posix.normalize(path.posix.join(dir, m[1]))
      const page = resolved.replace(/^\.?\//, '').replace(/(^|\/)index$/, '')
      node.url = '/docs' + (page ? '/' + page : '') + (m[2] ?? '')
    })
  }
}
