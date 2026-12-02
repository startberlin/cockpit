import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { render } from "react-email";
import type { Block } from "@/internal-apps/newsletter/lib/blocks";

// `src/env.ts` validates on import, and the template pulls in COCKPIT_URL, so
// the environment has to be stubbed before the dynamic import below.
process.env.DATABASE_URL ??= "postgres://user:password@localhost:5432/test";
process.env.BETTER_AUTH_SECRET ??= "test-secret";
process.env.AWS_REGION ??= "eu-central-1";
process.env.AWS_ACCESS_KEY_ID ??= "test";
process.env.AWS_SECRET_ACCESS_KEY ??= "test";
process.env.AWS_SES_SNS_TOPIC_ARN ??=
  "arn:aws:sns:eu-central-1:123456789012:test-topic";
process.env.NEXT_PUBLIC_COCKPIT_URL ??= "https://cockpit.example.com";
process.env.ENABLE_DEV_LOGIN ??= "true";
process.env.DISABLE_GOOGLE_WORKSPACE ??= "true";

const ASSET_BASE = "https://cockpit.example.com";

async function renderSampleIssue() {
  const { NewsletterIssueEmail } = await import("./newsletter-issue");
  const { sampleBlocks, SAMPLE_SUBJECT, SAMPLE_PREVIEW_TEXT } = await import(
    "@/internal-apps/newsletter/lib/sample-issue"
  );

  return render(
    NewsletterIssueEmail({
      issueId: "issue-01",
      subject: SAMPLE_SUBJECT,
      previewText: SAMPLE_PREVIEW_TEXT,
      eyebrow: "Issue 01",
      blocks: sampleBlocks(ASSET_BASE),
    }),
  );
}

describe("newsletter issue email", () => {
  it("keeps Resend merge tags intact", async () => {
    const html = await renderSampleIssue();

    // React escapes `<`, `>` and `&` but not braces, so the tags survive as
    // written. If that ever changed, Resend would stop personalising and the
    // unsubscribe link would break — which is a legal problem, not a cosmetic
    // one, so it is asserted rather than assumed.
    assert.match(html, /\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}/);
    assert.match(html, /\{\{\{contact\.first_name\|there\}\}\}/);
    assert.doesNotMatch(html, /&#x7b;|&lbrace;|&amp;#123;/);
  });

  it("puts the unsubscribe tag in an href, not just in the text", async () => {
    // `lib/render.ts` is `server-only`, which the plain test runner refuses to
    // load, so the invariant is asserted against the markup directly. The send
    // path guards on the same string via `hasUnsubscribeLink`.
    const html = await renderSampleIssue();
    assert.match(html, /href="\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}"/);
  });

  it("uses the issue campaign on every editorial and social web link", async () => {
    const { NewsletterIssueEmail } = await import("./newsletter-issue");
    const { sampleBlocks } = await import(
      "@/internal-apps/newsletter/lib/sample-issue"
    );
    const authorLink =
      "https://example.com/news?term=early%20stage&UTM_Source=partner#story";
    const signedLink = "https://example.com/document?X-Amz-Signature=abc";
    const alreadyTagged =
      "https://example.com/custom?utm_source=partner&utm_medium=email&utm_campaign=custom&utm_content=hero";
    const mailLink = "mailto:hello@example.com";
    const phoneLink = "tel:+4930123456";
    const blocks: Block[] = [
      ...sampleBlocks(ASSET_BASE),
      {
        id: "image-block",
        kind: "image",
        caption: "",
        href: "https://example.com/gallery",
        image: { url: "https://example.com/photo.png", alt: "Gallery" },
      },
      {
        id: "nested-links",
        kind: "text",
        body: {
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                ...[
                  authorLink,
                  signedLink,
                  alreadyTagged,
                  mailLink,
                  phoneLink,
                ].map((href) => ({
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "Details",
                      marks: [{ type: "link", attrs: { href } }],
                    },
                  ],
                })),
                {
                  type: "image",
                  attrs: {
                    src: "https://example.com/inline.png",
                    href: "https://example.com/inline",
                  },
                },
              ],
            },
          ],
        },
      },
    ];
    const savedBlocks = structuredClone(blocks);
    const html = await render(
      NewsletterIssueEmail({
        issueId: "issue-42",
        subject: "Revised subject",
        blocks,
      }),
    );
    const hrefs = Array.from(
      html.matchAll(/<a\b[^>]*\shref="([^"]+)"/g),
      ([, href]) => href.replaceAll("&amp;", "&"),
    );

    const preservedLinks = [
      signedLink,
      alreadyTagged,
      mailLink,
      phoneLink,
      "{{{RESEND_UNSUBSCRIBE_URL}}}",
    ];
    for (const href of preservedLinks) assert.ok(hrefs.includes(href));
    assert.ok(
      hrefs.includes(
        "https://example.com/news?term=early%20stage&UTM_Source=partner&utm_medium=email&utm_campaign=newsletter-issue-42&utm_content=text#story",
      ),
    );

    const placements = new Set(
      hrefs
        .filter((href) => !preservedLinks.includes(href))
        .map((href) => {
          const { searchParams } = new URL(href);
          assert.equal(searchParams.get("utm_campaign"), "newsletter-issue-42");
          assert.equal(searchParams.get("utm_medium"), "email");
          assert.equal(
            searchParams.get("utm_source") ?? searchParams.get("UTM_Source"),
            href.startsWith("https://example.com/news?")
              ? "partner"
              : "start_berlin",
          );
          return searchParams.get("utm_content");
        }),
    );
    assert.deepEqual(
      placements,
      new Set([
        "link_list",
        "startup_spotlight",
        "event_recap",
        "interview",
        "alumni_story",
        "job_highlight",
        "button",
        "image",
        "text",
        "footer_instagram",
        "footer_linkedin",
        "footer_tiktok",
      ]),
    );
    assert.match(html, /href="https:\/\/example\.com\/inline\?utm_source=/);
    for (const image of html.matchAll(/<img\b[^>]*>/g)) {
      assert.doesNotMatch(image[0], /utm_/);
    }
    assert.deepEqual(blocks, savedBlocks);
  });

  it("renders every block type in the sample issue", async () => {
    const html = await renderSampleIssue();

    for (const marker of [
      "founders, in your inbox once a month", // hero
      "Berlin startup news", // linkList
      "Three startups we like", // startupSpotlight
      "What we learned at Founders Night #12", // eventRecap
      "Marlene Ruck", // interview
      "Tobias Lenz", // alumniStory
      "Hiring in the network", // jobHighlight
      "Come to the next Founders Night", // button
    ]) {
      assert.ok(
        html.includes(marker),
        `expected the rendered issue to contain "${marker}"`,
      );
    }
  });

  it("carries the START Berlin brand colours rather than Cockpit's", async () => {
    const html = await renderSampleIssue();
    assert.match(html, /#00002C/i); // masthead navy
    assert.match(html, /#05C3DE/i); // accent cyan
  });

  it("gives every image explicit dimensions", async () => {
    // Mail clients have no aspect-ratio support, so an image without width and
    // height reflows the layout while it loads. Asserted across every image
    // rather than one known size, so a new block cannot quietly skip it.
    const html = await renderSampleIssue();
    const images = html.match(/<img\b[^>]*>/g) ?? [];

    assert.ok(images.length >= 5, "sample issue should contain images");
    for (const tag of images) {
      assert.match(tag, /\swidth="\d+"/, `image without width: ${tag}`);
      assert.match(tag, /\sheight="\d+"/, `image without height: ${tag}`);
    }
  });

  it("scales the hero to the content width, not the container width", async () => {
    // 600px container minus the 40px gutters on each side.
    const html = await renderSampleIssue();
    assert.match(html, /<img[^>]+src="[^"]*og-image\.png"[^>]*>/);
    assert.match(html, /width="520"/);
  });

  it("includes the association's legal footer", async () => {
    const html = await renderSampleIssue();
    assert.match(html, /START Berlin e\.V\./);
    assert.match(html, /VR 32262 B/);
  });

  it("produces a plain text alternative", async () => {
    const { NewsletterIssueEmail } = await import("./newsletter-issue");
    const { sampleBlocks } = await import(
      "@/internal-apps/newsletter/lib/sample-issue"
    );

    const text = await render(
      NewsletterIssueEmail({
        issueId: "plain-text",
        subject: "s",
        blocks: sampleBlocks(ASSET_BASE),
      }),
      { plainText: true },
    );

    assert.ok(text.length > 500, "plain text alternative should not be empty");
    assert.ok(!text.includes("<table"), "plain text should carry no markup");
  });

  it("renders an empty issue without throwing", async () => {
    // A newly created issue has no blocks and no subject; the composer renders
    // a preview immediately, so this is the very first thing it does.
    const { NewsletterIssueEmail } = await import("./newsletter-issue");
    const html = await render(
      NewsletterIssueEmail({ issueId: "new-issue", subject: "", blocks: [] }),
    );
    assert.ok(html.includes("START Berlin e.V."));
  });
});
