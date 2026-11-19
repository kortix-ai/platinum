import type { Image, Paragraph, Root } from 'mdast'
import type { MdxJsxFlowElement } from 'mdast-util-mdx-jsx'
import type { VFile } from 'vfile'
import { SKIP, visit } from 'unist-util-visit'

/**
 * remark-blog: the blog's own Markdown rules (source.config.ts, the `blog` collection only).
 *
 * - An image alone in its paragraph becomes a figure: `![Alt text](/blog/<slug>/chart.png "Caption")` renders
 *   <figure><img alt="Alt text"><figcaption>Caption</figcaption></figure>. The title is the visible caption; the
 *   alt text is what a screen reader says. Without a title there is no caption.
 * - Every image needs alt text, and a post body has no `#` heading (the page's one h1 is the front matter
 *   title). Either mistake fails the build with the file named, so no post ships with them.
 *
 * Runs after fumadocs' remarkImage, which has already written the image's width and height (read from
 * apps/web/public) onto the node, so a figure keeps its size and the page does not shift as it loads.
 */
export default function remarkBlog() {
  return (tree: Root, file: VFile) => {
    const where = file.path ? file.path.replace(/^.*?\/(blog|fixtures\/blog)\//, '$1/') : 'a blog post'
    visit(tree, 'heading', (node) => {
      if (node.depth === 1) file.fail(`${where}: start sections at "##": the post title comes from the front matter title`, node)
    })
    visit(tree, 'image', (node) => {
      if (!node.alt?.trim()) file.fail(`${where}: image ${node.url} needs alt text: ![What the image shows](${node.url})`, node)
    })
    visit(tree, 'paragraph', (node: Paragraph, index, parent) => {
      if (index === undefined || !parent) return
      const kids = node.children.filter((c) => !(c.type === 'text' && !c.value.trim()))
      if (kids.length !== 1 || kids[0].type !== 'image') return
      const image = kids[0] as Image
      const children: unknown[] = [image]
      if (image.title?.trim()) {
        const caption: MdxJsxFlowElement = {
          type: 'mdxJsxFlowElement', name: 'figcaption', attributes: [],
          children: [{ type: 'text', value: image.title.trim() } as never],
        }
        children.push(caption)
        image.title = null
      }
      const figure: MdxJsxFlowElement = { type: 'mdxJsxFlowElement', name: 'figure', attributes: [], children: children as never }
      parent.children[index] = figure as never
      return SKIP
    })
  }
}
