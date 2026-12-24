import { readdirSync } from "node:fs";
import { RESTAURANT as shop, SOCIAL_LINKS } from "./menu";

// Reuse the locally built fonts without starting the shop or depending on a build hash.
let fonts: string | undefined;
function localFonts() {
  if (fonts !== undefined) return fonts;
  try {
    fonts = readdirSync(".next/static/media")
      .filter(name => /^(fraunces|nunito-sans)-latin-wght-normal\.[\da-f]+\.woff2$/.test(name))
      .map(name => `@font-face{font-family:${name.startsWith("fraunces") ? "Fraunces" : "Nunito"};src:url("/_next/static/media/${name}");font-weight:100 900;font-display:swap}`)
      .join("");
  } catch { fonts = ""; }
  return fonts;
}

// Only static, repository-owned values are interpolated. No cookies, query data or scripts.
export function maintenancePage(fi: boolean) {
  const title = fi ? "Palaamme pian!" : "We'll Be Back Soon!";
  const directions = "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(shop.address);
  return `<!doctype html>
<html lang="${fi ? "fi" : "en"}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · ${shop.name}</title><link rel="icon" href="/favicon-32x32.png">
<style>
${localFonts()}
*{box-sizing:border-box}body{margin:0;color:#0f3d3e;background:#fdf6e3;font:17px/1.5 Nunito,Arial,sans-serif}
main{min-height:100svh;display:grid;grid-template-columns:1.2fr 1fr}
section,aside{display:grid;align-content:center;padding:clamp(32px,6vw,100px)}
section{background:#0f3d3e;color:#fdf6e3}aside{align-content:center}
header,nav{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header{justify-content:space-between;margin-bottom:clamp(24px,5vh,64px)}
img{border-radius:50%;background:#fdf6e3}
a{color:inherit;font-weight:800;text-underline-offset:4px;display:inline-flex;align-items:center;min-height:44px}
a:focus-visible{outline:3px solid #e8792b;outline-offset:4px}a:hover{text-decoration-thickness:3px}
h1,h2{font-family:Fraunces,Georgia,serif;line-height:1.06;margin:0;text-wrap:balance}
h1{font-size:clamp(42px,5.6vw,84px);letter-spacing:-.035em}
h2{font-size:clamp(30px,3.2vw,52px);margin-bottom:18px}
p{max-width:43ch;margin:14px 0 0}strong{color:#ffb77e}
.call{background:#12433f;color:#fdf6e3;border-radius:32px;padding:12px 26px;text-decoration:none;font-size:21px;margin:22px 0 4px}
.call:hover{background:#06201f}nav{margin-top:22px;border-top:1px solid #0f3d3e44;padding-top:14px;gap:6px 20px}
@media(max-width:800px){main{display:block}section,aside{padding:24px 6vw}img{width:64px;height:64px}header{margin-bottom:18px}body{font-size:16px}h2{margin-bottom:6px}.call{margin-top:16px}}
</style></head>
<body><main><section>
<header><img src="/logo.png" width="88" height="88" alt="${shop.name}">
<a href="${fi ? "/?lang=en" : "/?lang=fi"}" lang="${fi ? "en" : "fi"}">${fi ? "English" : "Suomeksi"}</a></header>
<h1>${title}</h1>
<p>${fi ? "Huollamme parhaillaan verkkosivustoamme." : "Our website is temporarily undergoing maintenance."}<br>
<strong>${fi ? "Verkkotilaaminen ei ole tällä hetkellä mahdollista." : "Online ordering is currently unavailable."}</strong></p>
<p>${fi ? "Pahoittelemme häiriötä ja kiitämme kärsivällisyydestäsi." : "We apologise for the inconvenience and appreciate your patience."}</p>
<p>${fi ? "Kiitos ymmärryksestäsi." : "Thank you for your understanding."}<br><b>${fi ? "Kuopio Bites -tiimi" : "Team Kuopio Bites"}</b></p>
</section><aside>
<h2>${fi ? "Ota yhteyttä" : "Get in touch"}</h2>
<p>${fi ? "Voit ottaa meihin suoraan yhteyttä tai seurata ajankohtaisia uutisia sosiaalisessa mediassa." : "For enquiries, please contact us directly or follow us on social media for updates."}</p>
<div><a class="call" href="${shop.phoneHref}">${shop.phone}</a><br>
<a href="mailto:${shop.email}">${shop.email}</a></div>
<p>${shop.address}<br><a href="${directions}">${fi ? "Reittiohjeet" : "Get directions"}</a></p>
<nav aria-label="${fi ? "Sosiaalinen media" : "Social media"}">
${SOCIAL_LINKS.map(link => `<a href="${link.href}">${link.label}</a>`).join("")}
</nav></aside></main></body></html>`;
}
