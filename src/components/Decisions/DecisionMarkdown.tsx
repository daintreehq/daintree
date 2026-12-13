import type { ReactNode } from "react";
import ReactMarkdown, {
  type Components,
  type UrlTransform,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import {
  MarkdownBlockquote,
  rehypeMarkdownAlerts,
} from "@/components/Markdown/markdownAlerts";
import "@/components/Markdown/MarkdownDocument.css";

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [rehypeMarkdownAlerts];

/**
 * A web link's destination as the browser would read it, so a look-alike host
 * shows as punycode. Userinfo is left out: `https://github.com@evil.example`
 * reads as the wrong host.
 */
function webAddress(url: string): string {
  // Markdown percent-encodes the brackets of an IPv6 host, which no URL parser takes.
  const written = url.replace(
    /^(https?:\/\/[^/?#]*?)%5B([^/?#]*?)%5D/i,
    "$1[$2]",
  );
  if (!URL.canParse(written)) return "";
  const parsed = new URL(written);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  parsed.username = "";
  parsed.password = "";
  return parsed.href;
}

// Only a link's `href` is read, to be written out; nothing else keeps a URL.
const TEXT_URLS_ONLY: UrlTransform = (url, key, node) =>
  key === "href" && node.tagName === "a" ? webAddress(url) : "";

/** Whether a link's words already are its address, as with a bare URL or `www.` one. */
function isAddress(words: ReactNode, address: string): boolean {
  if (typeof words !== "string") return false;
  const written = words.startsWith("www.") ? `http://${words}` : words;
  // Only a bare origin may gain the slash: anywhere else it is a different address.
  return (
    written === address ||
    (`${written}/` === address && `${new URL(address).origin}/` === address)
  );
}

/**
 * Links show their words, then a web address as plain text, and images their alt
 * text: a question is an agent's words, read on the machine that owns the pane,
 * so nothing in it may reach out or act when clicked.
 */
const COMPONENTS: Components = {
  a: ({ children, href }) => {
    const bare = !!href && isAddress(children, href);
    return (
      <>
        {/* `dir` isolates: a bidi override around or inside the words can't
            reorder an address into reading as another one. */}
        <span
          dir={bare ? "ltr" : "auto"}
          className="underline decoration-dotted"
        >
          {children}
        </span>
        {href && !bare && (
          <>
            {" ("}
            <span dir="ltr" className="[overflow-wrap:anywhere]">
              {href}
            </span>
            {")"}
          </>
        )}
      </>
    );
  },
  img: ({ alt }) =>
    alt ? <span className="text-text-secondary">[{alt}]</span> : null,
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
        className,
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
