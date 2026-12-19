// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DecisionMarkdown } from "../DecisionMarkdown";

afterEach(cleanup);

function rendered(text: string): HTMLElement {
  render(<DecisionMarkdown text={text} />);
  return screen.getByTestId("decision-markdown");
}

describe("DecisionMarkdown", () => {
  it("keeps markdown formatting", () => {
    const root = rendered("Ship **now** or `later`?\n\n- one\n- two");
    expect(root.querySelector("strong")?.textContent).toBe("now");
    expect(root.querySelector("code")?.textContent).toBe("later");
    expect(root.querySelectorAll("li")).toHaveLength(2);
  });

  it("drops raw HTML before it reaches the DOM", () => {
    const root = rendered(
      'Before <img src="https://example.com/x.png" onerror="alert(1)"> <script>alert(1)</script><iframe src="https://example.com"></iframe> after'
    );
    expect(root.querySelector("img, script, iframe")).toBeNull();
    expect(root.innerHTML).not.toContain("onerror");
  });

  it("never loads an image, local or remote, and shows its alt text instead", () => {
    const root = rendered(
      "![remote](https://example.com/a.png) ![local](file:///etc/passwd) ![data](data:image/png;base64,AAAA)\n\n![ref][r]\n\n[r]: https://example.com/b.png"
    );
    expect(root.querySelector("img, picture, video, audio, source")).toBeNull();
    expect(root.textContent).toContain("[remote]");
    expect(root.textContent).toContain("[ref]");
  });

  it("shows a link's words without anything to follow", () => {
    const root = rendered(
      "[click](https://example.com) [js](javascript:alert(1)) <https://example.com/auto>"
    );
    expect(root.querySelector("a, [href]")).toBeNull();
    expect(root.textContent).toContain("click");
    expect(root.innerHTML).not.toContain("javascript:");
  });

  it("shows a web link's address after its words, with nothing to follow", () => {
    const root = rendered(
      "Review [this run](https://github.com/example/project/actions/runs/123) in the browser"
    );
    expect(root.textContent).toContain(
      "this run (https://github.com/example/project/actions/runs/123) in the browser"
    );
    expect(root.querySelector("a, [href]")).toBeNull();
  });

  it("shows the address of reference and footnote links too", () => {
    const root = rendered(
      "[docs][d] and a claim.[^1]\n\n[d]: http://example.com/docs\n[^1]: See [the note](https://example.com/note)."
    );
    expect(root.textContent).toContain("docs (http://example.com/docs)");
    expect(root.textContent).toContain("the note (https://example.com/note)");
    expect(root.textContent).not.toContain("#user-content");
  });

  it("shows where a link really goes, whatever its words claim", () => {
    const root = rendered(
      "[https://github.com/a](https://evil.example/a) [safe](https://gіthub.com/a)"
    );
    expect(root.textContent).toContain("https://github.com/a (https://evil.example/a)");
    expect(root.textContent).toContain("safe (https://xn--gthub-n2e.com/a)");
  });

  it("doesn't repeat an address that is already the words", () => {
    for (const [text, shown] of [
      ["https://example.com/bare", "https://example.com/bare"],
      ["<https://example.com>", "https://example.com"],
      ["www.example.com", "www.example.com"],
      ["www.example.com/x", "www.example.com/x"],
      ["[https://example.com/a](https://example.com/a)", "https://example.com/a"],
    ] as const) {
      expect(rendered(text).textContent).toBe(shown);
      cleanup();
    }
  });

  it("keeps the address when it differs from the words by a slash past the host", () => {
    const root = rendered("[https://example.com/run?ref=main](https://example.com/run?ref=main/)");
    expect(root.textContent).toBe(
      "https://example.com/run?ref=main (https://example.com/run?ref=main/)"
    );
  });

  it("shows the address after formatted words and a linked image", () => {
    const root = rendered("[**see** ![shot](https://example.com/s.png)](https://example.com/run)");
    expect(root.textContent).toBe("see [shot] (https://example.com/run)");
    expect(root.querySelector("strong")?.textContent).toBe("see");
    expect(root.querySelector("a, img, [href], [src]")).toBeNull();
  });

  it("leaves userinfo out, so the host shown is the one the link reaches", () => {
    const root = rendered(
      "[run](https://github.com:secret@evil.example:8443/a) https://github.com@evil.example/b"
    );
    expect(root.textContent).toBe(
      "run (https://evil.example:8443/a) https://github.com@evil.example/b (https://evil.example/b)"
    );
  });

  it("shows the address of an IPv6 host", () => {
    const root = rendered("[run](https://[2001:db8::1]/run)");
    expect(root.textContent).toBe("run (https://[2001:db8::1]/run)");
  });

  it("keeps each link's words and address together inside a bidi override", () => {
    const root = rendered(
      "&#x202E;[https://example.com/a](https://example.com/a) [b](https://example.com/b)&#x202C;"
    );
    const links = [...root.querySelectorAll('p > [dir="ltr"]')].map((el) => el.textContent);
    expect(links).toEqual(["https://example.com/a", "b (https://example.com/b)"]);
  });

  it("finds an IPv6 host behind userinfo with encoded brackets of its own", () => {
    const root = rendered("[run](https://name%5Btag%5D@[2001:db8::1]:8443/run)");
    expect(root.textContent).toBe("run (https://[2001:db8::1]:8443/run)");
  });

  it("stops rewriting an address a reference link repeats, but still shows a new one", () => {
    const long = `https://example.com/${"a".repeat(3_000)}`;
    const root = rendered(
      `${"[x][d] ".repeat(200)}[last](https://example.com/last)\n\n[d]: ${long}`
    );
    const shown = root.textContent ?? "";
    expect(shown.split(long)).toHaveLength(3);
    expect(shown).toContain("last (https://example.com/last)");
  });

  it("writes a long address whole, once, when it is already the words", () => {
    const long = `https://example.com/${"a".repeat(9_000)}`;
    expect(rendered(long).textContent).toBe(long);
  });

  it("keeps the address when the words differ only in case", () => {
    const root = rendered("[https://example.com/Run](https://example.com/run)");
    expect(root.textContent).toBe("https://example.com/Run (https://example.com/run)");
  });

  it("adds no address for anything but http and https", () => {
    const root = rendered(
      "[js](javascript:alert(1)) [file](file:///etc/passwd) [mail](mailto:a@example.com) [rel](docs/a.md) [proto](//example.com) [hash](#a) [bad](https://) [ftp](ftp://example.com)"
    );
    expect(root.textContent).toBe("js file mail rel proto hash bad ftp");
  });

  it("keeps a mermaid fence as plain text", () => {
    const root = rendered("```mermaid\ngraph TD; A-->B\n```");
    expect(root.querySelector("svg")).toBeNull();
    expect(root.querySelector("pre")?.textContent).toContain("A-->B");
  });

  it("shows a link's label and an image's alt text whatever the URL", () => {
    const root = rendered(
      "[js](javascript:alert(1)) ![local](file:///etc/passwd) ![data](data:image/png;base64,AAAA)"
    );
    expect(root.textContent).toContain("js");
    expect(root.textContent).toContain("[local]");
    expect(root.textContent).toContain("[data]");
  });

  it("keeps reference links, bare URLs, emails and footnotes inert, with their words", () => {
    const root = rendered(
      [
        "See [the docs][d], https://example.com/bare and someone@example.com.",
        "",
        "A claim.[^1]",
        "",
        "[d]: https://example.com/docs",
        "[^1]: The note, with ![pic](https://example.com/c.png) and [a](https://example.com).",
      ].join("\n")
    );
    expect(root.querySelector("a, img, [href], [src]")).toBeNull();
    expect(root.textContent).toContain("the docs");
    expect(root.textContent).toContain("https://example.com/bare");
    expect(root.textContent).toContain("someone@example.com");
    expect(root.textContent).toContain("The note");
    expect(root.textContent).toContain("[pic]");
  });

  it("shows an encoded tag as text, not markup", () => {
    const root = rendered("&lt;img src=x onerror=alert(1)&gt; and &amp;");
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});

describe("DecisionMarkdown GitHub alerts (#17333)", () => {
  it("draws an agent's alert as GitHub's titled box, without the marker", () => {
    const root = rendered("> [!WARNING]\n> This drops the **old** table.\n\nProceed?");
    const box = root.querySelector(".markdown-alert");
    expect(box?.getAttribute("data-markdown-alert")).toBe("warning");
    expect(box?.querySelector(".markdown-alert-title")?.textContent).toBe("Warning");
    expect(box?.querySelector("strong")?.textContent).toBe("old");
    expect(root.textContent).not.toContain("[!WARNING]");
  });

  it("keeps a link inside an alert as words with nothing to follow", () => {
    const root = rendered("> [!NOTE]\n> See [the docs](https://example.com).");
    expect(root.querySelector(".markdown-alert")).not.toBeNull();
    expect(root.querySelector("a, [href]")).toBeNull();
    expect(root.textContent).toContain("the docs");
  });
});
