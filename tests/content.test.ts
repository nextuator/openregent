import assert from "node:assert/strict";
import { test } from "node:test";
import { saved } from "./fakes";
import { assembleDocument } from "../lib/assemble";
import { assertParsable, audit, parseDecls } from "../lib/audit";
import { linkHosts, sanitizeBody, sanitizeCss } from "../lib/page";
import { isPublicAddress, isPublicHttpUrl, publicLookup } from "../lib/net";

const IMG = "https://shop.example/a.jpg";
const clean = (b: string) => sanitizeBody(b, new Set([IMG]), new Set(["shop.example"])).body;

test("only public addresses", () => {
  for (const ip of ["127.0.0.1", "10.0.0.1", "100.64.0.1", "0.1.2.3", "169.254.169.254", "192.168.1.1", "172.20.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00:ec2::254", "ff02::1", "::ffff:127.0.0.1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2001:db8::1", "x"]) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
});

test("only public web addresses", () => {
  for (const u of ["http://localhost/", "http://localhost./", "http://a.internal./", "http://2130706433/", "http://0x7f.1/", "http://[::ffff:127.0.0.1]/", "http://100.64.0.1/", "https://a.example:8080/", "https://u:p@a.example/", "file:///etc/passwd", "ftp://a.example/", "http://intranet/"]) assert.equal(isPublicHttpUrl(u), false, u);
  for (const u of ["https://shop.example/a?b=c", "http://1.1.1.1/"]) assert.equal(isPublicHttpUrl(u), true, u);
});

test("the socket's lookup refuses a name that points home", async () => {
  // "localhost" resolves without any DNS server.
  const err = await new Promise((r) => publicLookup("localhost", {}, (e) => r(e)));
  assert.match(String(err), /Blocked/);
});

test("hostile markup loses everything active", () => {
  const vectors = [
    `<script>x</script>`, `<img src=x onerror=alert(1)>`, `<svg onload=alert(1)>`, `<svg><a xlink:href="javascript:alert(1)">x</a></svg>`, `<svg><animate attributeName=href to="javascript:alert(1)"></svg>`,
    `<svg><use href="data:image/svg+xml,x"></use></svg>`, `<math><mi xlink:href="javascript:alert(1)">x</mi></math>`, `<a href=" java\tscript:alert(1)">x</a>`, `<a href="javascript&colon;alert(1)">x</a>`, `<button formaction="javascript:alert(1)">x</button>`,
    `<iframe srcdoc="<script>x</script>"></iframe>`, `<meta http-equiv=refresh content="0;url=//evil.example">`, `<base href="//evil.example">`, `<form action="//evil.example"><input name=p></form>`, `<object data=x></object>`, `<video><source onerror=alert(1)></video>`,
    `<link rel=stylesheet href="//evil.example">`, `<template><script>x</script></template>`, `<noscript><p title="</noscript><script>x</script>"></noscript>`, `<div style="background:url(//evil.example/x)">x</div>`, `<svg><rect fill="url(//evil.example/x)"/></svg>`, `<style>@import "//evil.example";</style>`, `<img srcset="//evil.example/x 1x" src="${IMG}">`,
  ];
  for (const v of vectors) assert.doesNotMatch(clean(v), /<script|javascript|\son\w+=|evil\.example|srcdoc|formaction|<(iframe|meta|base|form|input|object|link|use|animate|math|template|noscript|source)\b|data:/i, v);
});

test("normal markup stays as it is", () => {
  const ok = `<header class="a"><img src="${IMG}" alt="A" width="10"><nav aria-label="Menu"><a href="#x">x</a><a href="tel:+4161">t</a><a href="https://shop.example/m">m</a></nav></header><svg viewBox="0 0 1 1" aria-hidden="true"><linearGradient id="g"></linearGradient><path d="M0 0" fill="url(#g)"></path></svg>`;
  assert.equal(clean(ok), ok);
  const c = saved.content;
  const html = saved.html.slice(saved.html.indexOf("</head>"));
  assert.deepEqual(sanitizeBody(html, new Set(c.images.map((i: { src: string }) => i.src).concat(c.logoUrl)), linkHosts(c, saved.meta.finalUrl)).removed.filter((x) => !/^<(head|body|html)>$/.test(x)), []);
});

test("CSS loads only the shop's own images", () => {
  const ok = new Set([IMG]);
  assert.match(sanitizeCss(`a{background:url("${IMG}")}`, ok), /shop\.example/);
  for (const c of [`a{background:url(//evil.example/a)}`, `a{background:URL( 'https://evil.example/a' )}`, `a{background:u\\72l(https://evil.example/a)}`, `a{background:\\75 rl(https://evil.example/a)}`, `@import "https://evil.example/a";`, `@\\69mport 'https://evil.example/a';`, `a{background:image-set("https://evil.example/a" 1x)}`]) assert.doesNotMatch(sanitizeCss(c, ok), /evil\.example/, c);
});

test("nothing closes the style element early", () => {
  const d = assembleDocument({ lang: "en", brand: "<b>", tokensCss: "--a: 1;}</style><script>1</script>", fontsHref: "https://evil.example/", css: "a{}</STYLE><script>2</script>", body: "<p>x</p>" });
  assert.equal(d.match(/<\/style>/gi)!.length, 2);
  assert.doesNotMatch(d, /evil\.example|<b>/);
});

test("the CSS scanner reads declarations like before", () => {
  const css = `/* x{y:z} */ a , b { color : #fff ; background:url(data:image/png;base64,AA==) } @media (min-width:1px){ p{font:1rem/2 "A", serif;--x1: red;margin:0} } q{}`;
  assert.deepEqual(parseDecls(css).map((d) => [d.selector, d.prop, d.value]), [["a , b", "color", "#fff"], ["a , b", "background", "url(data:image/png"], ["p", "font", `1rem/2 "A", serif`], ["p", "margin", "0"]]);
  assert.deepEqual(parseDecls("color:red;top:1px", "[style]").length, 2);
});

test("pages built to hang the audit don't", async () => {
  const n = 2_000_000;
  for (const css of ["a{b:c}" + "x".repeat(n), "a{b:c}" + "/*".repeat(n / 2), `a{${"y".repeat(n)}}`, `a{color:${"rgb(".repeat(n / 4)}}`, `a{font:${"1".repeat(n)}}`, `a{${":".repeat(n)}}`, `a{${" ".repeat(n)}:}`]) {
    const t = Date.now();
    await audit({ html: `<style>${css}</style>`, finalUrl: "https://shop.example/", markdown: "", pageHeight: 900 });
    assert.ok(Date.now() - t < 5000, `${css.slice(0, 12)}: ${Date.now() - t} ms`);
  }
  assert.throws(() => assertParsable("<div>".repeat(50_000)), /too deeply/);
  assertParsable("<p>".repeat(5000) + "<div></div>".repeat(5000));
});
