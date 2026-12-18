import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const distDir = path.resolve("dist")
const templatePath = path.join(distDir, "index.html")
const serverEntry = path.join(distDir, "server", "entry-server.js")

if (!fs.existsSync(templatePath)) {
  throw new Error(`Missing ${templatePath}. Run the client build first.`)
}
if (!fs.existsSync(serverEntry)) {
  throw new Error(`Missing ${serverEntry}. Run the SSR build first.`)
}

const { render } = await import(pathToFileURL(serverEntry).href)
// Vite's SSR build resolves the `./` base to `/` for imported assets, so the
// prerendered app HTML can contain root-relative `/assets/...` URLs. Rewrite
// them to relative URLs so the same build works under the GitHub Pages
// project path (/openbridge/) and in local previews.
const appHtml = render().replace(/(\b(?:src|href)=["'])\/assets\//g, "$1./assets/")
if (/(\b(?:src|href)=["'])\/assets\//.test(appHtml)) {
  throw new Error("Prerendered HTML still contains root-relative /assets/ URLs")
}
const template = fs.readFileSync(templatePath, "utf8")
const marker = '<div id="root"></div>'
if (!template.includes(marker)) {
  throw new Error("Could not find root marker in dist/index.html")
}

const html = template.replace(marker, `<div id="root">${appHtml}</div>`)
fs.writeFileSync(templatePath, html)
console.log(`Prerendered ${templatePath} (${appHtml.length} chars)`)
