import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import test from "node:test"
import { chromium } from "playwright-core"
import { MCP_CONFIG } from "../../src/config.js"
import { acquireWebResource } from "../../src/tools/web/web-acquisition.js"

test("fetch_url extracts Google Ads Preview iframe content across origins", {
  skip: process.env.RUN_CDP_TESTS !== "1",
  timeout: 90_000,
}, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "shellby-ad-preview-cdp-"))
  const context = await chromium.launchPersistentContext(profile, {
    executablePath:
      process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    args: ["--remote-debugging-port=0"],
  })
  t.after(async () => {
    await context.close()
    await rm(profile, { recursive: true, force: true })
  })

  const port = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]
  const previousEndpoint = MCP_CONFIG.chatGpt.cdpEndpoint
  MCP_CONFIG.chatGpt.cdpEndpoint = `http://127.0.0.1:${port}`
  t.after(() => {
    MCP_CONFIG.chatGpt.cdpEndpoint = previousEndpoint
  })

  await context.route("https://ads.google.com/anon/AdPreview**", async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><title>Ad Preview</title></head>
        <body><main>Preview settings</main><script>
          setTimeout(() => {
            const iframe = document.createElement("iframe");
            iframe.setAttribute("aria-label", "Search preview");
            iframe.src = new URL(location.href).searchParams.get("st") === "blocked"
              ? "https://www.google.com//search?q=blocked"
              : "https://www.google.com//search?q=web+design";
            document.body.appendChild(iframe);
          }, 1200);
        </script></body></html>`,
    })
  })
  await context.route("https://www.google.com/**", async (route) => {
    const blocked = route.request().url().includes("q=blocked")
    await route.fulfill({
      status: blocked ? 429 : 200,
      contentType: "text/html",
      body: blocked
        ? "<!doctype html><html><head><title>Unusual traffic</title></head><body>Google has detected unusual traffic.</body></html>"
        : `<!doctype html><html><head><title>Web design - Google Search</title></head>
        <body><main><h2>Businesses</h2><p>First Seattle Agency</p>
          <h2>Web results</h2><a href="https://example.org">First organic result</a>
        </main></body></html>`,
    })
  })

  const previewUrl =
    "https://ads.google.com/anon/AdPreview?lang=en&loc=1027744&device=30001&st=web+design"
  const read = (format: "html" | "markdown", compact: boolean) =>
    acquireWebResource({ url: previewUrl, format, compact, headless: false })
  const [markdown, html, blocked] = await Promise.all([
    read("markdown", true),
    read("html", false),
    acquireWebResource({
      url: previewUrl.replace("st=web+design", "st=blocked"),
      format: "markdown",
      compact: true,
      headless: false,
    }),
  ])
  for (const result of [markdown, html]) {
    assert.ok(result.kind !== "image")
    assert.match(result.url, /^https:\/\/www\.google\.com\/+search\?q=web\+design/u)
    assert.equal(result.title, "Web design - Google Search")
    assert.equal(result.status, 200)
    assert.match(result.content, /First Seattle Agency/u)
    assert.match(result.content, /First organic result/u)
    assert.doesNotMatch(result.content, /Preview settings/u)
  }
  assert.ok(markdown.kind !== "image")
  assert.match(markdown.content, /## Businesses/u)
  assert.ok(html.kind !== "image")
  assert.match(html.content, /<h2>Businesses<\/h2>/u)
  assert.ok(blocked.kind !== "image")
  assert.equal(blocked.status, 429, "Iframe HTTP errors must retain the iframe status")
  assert.match(blocked.content, /unusual traffic/u)
  assert.equal(context.pages().length, 1, "The browser's existing tab is preserved")
})
