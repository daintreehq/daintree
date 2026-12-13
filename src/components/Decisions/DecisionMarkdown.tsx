import type { ReactNode } from "react";
import type { Root, RootContent } from "hast";
import ReactMarkdown, { type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { MarkdownBlockquote, rehypeMarkdownAlerts } from "@/components/Markdown/markdownAlerts";
import "@/components/Markdown/MarkdownDocument.css";

const REMARK_PLUGINS = [remarkGfm];

// Markdown percent-encodes the brackets of an IPv6 host, which no URL parser takes. Anchored,
// with no overlapping repeats, so a hostile destination still costs one pass.
const ENCODED_IPV6 = /^(https?:\/\/(?:[^/?#@]*@)*)%5B([^/?#@%]*)%5D/i;

// A reference link takes a few characters to write and repeats its whole address, so past this
// many characters of addresses, one already shown isn't written again.
const REPEAT_CHARS = 8_000;

/**
 * A web link's destination as the browser would read it, so a look-alike host
 * shows as punycode. Userinfo is left out: `https://github.com@evil.example`
 * reads as the wrong host.
 */
function webAddress(url: string): string {
  const written = url.replace(ENCODED_IPV6, "$1[$2]");
  if (!URL.canParse(written)) return "";
  const parsed = new URL(written);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

/** Reads each distinct destination once, and bounds what repeating one can add. */
function rehypeLinkAddresses() {
  return (tree: Root) => {
    const addresses = new Map<string, string>();
    let written = 0;
    // A stack rather than recursion: a few thousand nested quotes would overflow it.
    const pending: (Root | RootContent)[] = [tree];
    for (let node = pending.pop(); node; node = pending.pop()) {
      if (node.type !== "root" && node.type !== "element") continue;
      if (node.type === "element" && node.tagName === "a") {
        const url = String(node.properties.href ?? "");
        const seen = addresses.get(url);
        const address = seen ?? webAddress(url);
        addresses.set(url, address);
        const omit = seen !== undefined && written + address.length > REPEAT_CHARS;
        node.properties.href = omit ? "" : address;
        if (!omit) written += address.length;
      }
      // Backwards, so links are met in reading order.
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
    }
  };
}

const REHYPE_PLUGINS = [rehypeMarkdownAlerts, rehypeLinkAddresses];

// Only a link's `href` is read, to be written out; nothing else keeps a URL.
const TEXT_URLS_ONLY: UrlTransform = (url, key, node) =>
  key === "href" && node.tagName === "a" ? webAddress(url) : "";

/** Whether a link's words already are its address, as with a bare URL or `www.` one. */
function isAddress(words: ReactNode, address: string): boolean {
  if (typeof words !== "string") return false;
  const written = words.startsWith("www.") ? `http://${words}` : words;
  // Only a bare origin may gain the slash: anywhere else it is a different address.
  return (
    written === address || (`${written}/` === address && `${new URL(address).origin}/` === address)
  );
}

/**
 * Links show their words, then a web address as plain text, and images their alt
 * text: a question is an agent's words, read on the machine that owns the pane,
 * so nothing in it may reach out or act when clicked.
 */
const COMPONENTS: Components = {
  // `dir` isolates each link whole: a bidi override around several can reorder
  // them, but can't move an address away from its words or rewrite it.
  a: ({ children, href }) => (
    <span dir="ltr">
      <span dir="auto" className="underline decoration-dotted">
        {children}
      </span>
      {href && !isAddress(children, href) && (
        <>
          {" ("}
          <span dir="ltr" className="[overflow-wrap:anywhere]">
            {href}
          </span>
          {")"}
        </>
      )}
    </span>
  ),
  img: ({ alt }) => (alt ? <span className="text-text-secondary">[{alt}]</span> : null),
  blockquote: MarkdownBlockquote,
};

// The document's size is a variable it reads in MarkdownDocument.css, set
// unlayered there, so a `text-*` utility on it never wins; the variable does.
const SIZE = {
  xs: "[--markdown-font-size:var(--text-xs)]",
  sm: "[--markdown-font-size:var(--text-sm)]",
  base: "[--markdown-font-size:var(--text-base)]",
  lg: "[--markdown-font-size:var(--text-lg)]",
} as const;

/**
 * A Decisions question's own words (#17098), as markdown formatting at most.
 * `skipHtml` with no `rehype-raw` drops any markup the agent wrote before it
 * reaches the DOM; fences stay plain text, with no highlighter or diagrams.
 */
export function DecisionMarkdown({
  text,
  size = "sm",
  tone = "primary",
  className,
}: {
  text: string;
  size?: keyof typeof SIZE;
  /** Read by an unlayered rule in MarkdownDocument.css, which a utility can't outrank. */
  tone?: "primary" | "secondary";
  className?: string;
}) {
  return (
    <div
      className={cn(
        "decision-markdown markdown-document markdown-message prose min-w-0",
        SIZE[size],
        className
      )}
      data-tone={tone === "secondary" ? "secondary" : undefined}
      data-testid="decision-markdown"
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={TEXT_URLS_ONLY}
        components={COMPONENTS}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
