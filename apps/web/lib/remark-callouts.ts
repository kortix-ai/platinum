import type { Root, Blockquote, Paragraph, PhrasingContent } from 'mdast'
import type { MdxJsxFlowElement, MdxJsxAttribute } from 'mdast-util-mdx-jsx'
import { visit } from 'unist-util-visit'

/**
 * remark-callouts
 *
 * Turns a blockquote that opens with a bold lead-in — e.g.
 *   > **Status: not implemented.** ...
 *   > **What's in the guest?** ...
 *   > **Warning:** ...
 *   > **Check out [X](…)**, …   (one line, accent color, no title)
 * into a Fumadocs `<Callout type='...' title='...'>`. The bold lead-in is
 * lifted into the `title` prop; the remaining blockquote content becomes the
 * callout children. Blockquotes with no bold lead-in are left untouched.
 *
 * Emits a real mdast MDX-JSX node (`mdxJsxFlowElement`) — only string
 * attributes, so no estree is required.
 */

type CalloutType = 'info' | 'warn' | 'error' | 'idea'

function calloutType(title: string): CalloutType {
  const t = title.toLowerCase()
  if (t.startsWith('check out')) return 'idea'
  if (/\b(danger|broken)\b/.test(t)) return 'error'
  if (/(not implemented|warning|caution|deprecated|error)/.test(t)) return 'warn'
  return 'info'
}

/** Flatten a phrasing subtree to plain text. */
function toText(nodes: PhrasingContent[]): string {
  let s = ''
  for (const n of nodes) {
    if (!n) continue
    if (n.type === 'text' || n.type === 'inlineCode') {
      s += n.value
    } else if ('children' in n && Array.isArray(n.children)) {
      s += toText(n.children as PhrasingContent[])
    }
  }
  return s
}

function attr(name: string, value: string): MdxJsxAttribute {
  return { type: 'mdxJsxAttribute', name, value }
}

/** Convert a blockquote to a Callout, or return null to leave it as-is. */
function convert(node: Blockquote): MdxJsxFlowElement | null {
  const first = node.children[0]
  if (!first || first.type !== 'paragraph') return null

  const para = first as Paragraph
  const lead = para.children[0]
  if (!lead || lead.type !== 'strong') return null

  let title = toText(lead.children).trim()
  if (!title) return null
  title = title.replace(/[:：]\s*$/, '').trim()

  const type = calloutType(title)

  // A pointer ("**Check out [X](…)**, …") stays one inline line: no title.
  if (type === 'idea') {
    return {
      type: 'mdxJsxFlowElement',
      name: 'Callout',
      attributes: [attr('type', type)],
      children: node.children as MdxJsxFlowElement['children'],
    }
  }

  // Strip the bold lead-in from the first paragraph.
  para.children.shift()
  const nextInline = para.children[0]
  if (nextInline && nextInline.type === 'text') {
    nextInline.value = nextInline.value.replace(/^[\s:：]+/, '')
    if (nextInline.value === '') para.children.shift()
  }
  // Drop the paragraph entirely if it is now empty.
  if (para.children.length === 0) node.children.shift()

  const attributes: MdxJsxAttribute[] = [attr('type', type)]
  if (title) attributes.push(attr('title', title))

  return {
    type: 'mdxJsxFlowElement',
    name: 'Callout',
    attributes,
    children: node.children as MdxJsxFlowElement['children'],
  }
}

export default function remarkCallouts() {
  return (tree: Root): void => {
    visit(tree, 'blockquote', (node, index, parent) => {
      if (!parent || index === null || index === undefined) return
      try {
        const callout = convert(node as Blockquote)
        if (callout) {
          ;(parent.children as unknown[])[index] = callout
        }
      } catch {
        // Skip anything unexpected rather than throwing.
      }
    })
  }
}
