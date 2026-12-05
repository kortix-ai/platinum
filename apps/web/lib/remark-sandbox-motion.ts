import type { Code, Root } from 'mdast'
import type { MdxJsxFlowElement } from 'mdast-util-mdx-jsx'
import { visit } from 'unist-util-visit'
import { SCENES } from '../components/sandbox-motion/scene-names'

/**
 * remark-sandbox-motion
 *
 * Turns a fenced block in a docs page
 *
 *   ```sandbox-motion
 *   stop
 *   A stop saves memory and processes beside the disk.
 *   ```
 *
 * into `<SandboxMotion scene="stop" caption="…" />` (components/sandbox-motion): the first line names the scene,
 * the rest is the caption. An unknown scene name is left as a code block, so a typo shows on the page instead of
 * vanishing. Runs before remark-code-tabs, so a scene between code fences never joins a tab group.
 */
export default function remarkSandboxMotion() {
  return (tree: Root): void => {
    visit(tree, 'code', (node: Code, index, parent) => {
      if (node.lang !== 'sandbox-motion' || !parent || index == null) return
      const [first = '', ...rest] = node.value.split('\n')
      const scene = first.trim()
      if (!(SCENES as readonly string[]).includes(scene)) return
      const caption = rest.join(' ').trim()
      const el: MdxJsxFlowElement = {
        type: 'mdxJsxFlowElement',
        name: 'SandboxMotion',
        attributes: [
          { type: 'mdxJsxAttribute', name: 'scene', value: scene },
          ...(caption ? [{ type: 'mdxJsxAttribute' as const, name: 'caption', value: caption }] : []),
        ],
        children: [],
      }
      ;(parent.children as unknown[])[index] = el
    })
  }
}
