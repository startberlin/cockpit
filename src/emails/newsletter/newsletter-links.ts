import type {
  Block,
  RichTextDoc,
  RichTextNode,
} from "@/internal-apps/newsletter/lib/blocks";

const SIGNATURE_PARAMS = [
  "signature",
  "sig",
  "x-amz-signature",
  "x-goog-signature",
];

export function withNewsletterUtm(
  href: string,
  campaign: string,
  placement: string,
): string {
  const destination = href.trim();
  const url = URL.parse(destination);
  if (url?.protocol !== "https:" && url?.protocol !== "http:") return href;

  const keys = new Set(
    Array.from(url.searchParams.keys(), (key) => key.toLowerCase()),
  );
  if (SIGNATURE_PARAMS.some((key) => keys.has(key))) return href;

  const utm = new URLSearchParams();
  for (const [key, value] of Object.entries({
    utm_source: "start_berlin",
    utm_medium: "email",
    utm_campaign: campaign,
    utm_content: placement,
  })) {
    if (!keys.has(key)) utm.append(key, value);
  }
  if (!utm.size) return href;

  // Keep the original query bytes and insert the tags before the fragment.
  const hashIndex = destination.indexOf("#");
  const base = hashIndex === -1 ? destination : destination.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : destination.slice(hashIndex);
  const separator = !base.includes("?") ? "?" : /[?&]$/.test(base) ? "" : "&";
  return `${base}${separator}${utm}${fragment}`;
}

function tagRichTextLinks(
  doc: RichTextDoc,
  tag: (href: string) => string,
): RichTextDoc {
  function tagNode(node: RichTextNode): RichTextNode {
    const next = { ...node };
    if (node.content) next.content = node.content.map(tagNode);
    if (node.marks) {
      next.marks = node.marks.map((mark) => {
        const href = mark.attrs?.href;
        return mark.type === "link" && typeof href === "string"
          ? { ...mark, attrs: { ...mark.attrs, href: tag(href) } }
          : mark;
      });
    }
    const href = node.attrs?.href;
    if (node.type === "image" && typeof href === "string") {
      next.attrs = { ...node.attrs, href: tag(href) };
    }
    return next;
  }

  return { ...doc, content: doc.content.map(tagNode) };
}

export function tagNewsletterBlockLinks(block: Block, campaign: string): Block {
  const placement = block.kind.replace(
    /[A-Z]/g,
    (letter) => `_${letter.toLowerCase()}`,
  );
  const tag = (href: string) => withNewsletterUtm(href, campaign, placement);

  switch (block.kind) {
    case "text":
      return { ...block, body: tagRichTextLinks(block.body, tag) };
    case "image":
    case "button":
      return { ...block, href: tag(block.href) };
    case "eventRecap":
      return {
        ...block,
        body: tagRichTextLinks(block.body, tag),
        ctaHref: tag(block.ctaHref),
      };
    case "interview":
    case "alumniStory":
      return {
        ...block,
        body: tagRichTextLinks(block.body, tag),
        href: tag(block.href),
      };
    case "linkList":
      return {
        ...block,
        items: block.items.map((item) => ({ ...item, url: tag(item.url) })),
      };
    case "startupSpotlight":
      return {
        ...block,
        items: block.items.map((item) => ({ ...item, url: tag(item.url) })),
      };
    case "jobHighlight":
      return {
        ...block,
        items: block.items.map((item) => ({ ...item, url: tag(item.url) })),
      };
    case "hero":
    case "heading":
    case "divider":
      return block;
  }
}
