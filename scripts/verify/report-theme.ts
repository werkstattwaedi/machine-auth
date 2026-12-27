// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The one look of every verification report (ADR-0059): PR walkthrough page,
 * release report and the email card picture. Always light, whatever the
 * system prefers. Offline: no web fonts, stylesheets or scripts from outside.
 */

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** OWW teal and gold on white; every text colour has at least 4.5:1 on its ground. */
export const REPORT_TOKENS_CSS = `
:root{color-scheme:light;--bg:#fff;--ink:#1d2625;--mute:#566361;--line:#dfe5e4;--soft:#f6f8f8;
--teal:#1a727a;--teal-line:#4dbdc6;--gold-line:#e6b800;--gold-soft:#fff4d6;--gold-ink:#5c4700;
--red:#a8221c;--red-soft:#fce4e4;--green:#1d6b3c;--green-soft:#e5f4ea;
--head:Bitter,Georgia,Cambria,"Times New Roman",serif;--text:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 var(--text)}
code{font:0.88em ui-monospace,Menlo,Consolas,monospace}`;

export const MAIL_CARD_CSS = `
.mail{border:1px solid var(--line);border-radius:6px;background:var(--bg);padding:14px 16px;font-size:14px;overflow-wrap:anywhere}
.mail h5{font:700 16px/1.3 var(--head);margin:2px 0 10px}
.mail .kind{color:var(--mute);font-size:13px}
.mail table{width:100%;border-collapse:collapse}
.mail td{padding:4px 0;vertical-align:top;border-top:1px solid var(--line)}
.mail td:first-child{color:var(--mute);width:42%;padding-right:12px}`;

const PAGE_CSS = `
.in{max-width:1120px;margin:auto;padding:36px 20px 72px}
h1,h2,h3,h4{font-family:var(--head);line-height:1.2;margin:0;text-wrap:balance}
h1{font-size:clamp(26px,4vw,36px)}h2{font-size:24px}h3{font-size:18px}h4{font-size:16px}
p{margin:0;max-width:72ch}a{color:var(--teal)}
header{border-bottom:3px solid var(--teal-line);padding-bottom:24px;display:grid;gap:10px}
.mute{color:var(--mute);font-size:14px}
.verdict{font:700 20px/1.3 var(--head);padding:8px 14px;border-left:4px solid;justify-self:start}
.pill{display:inline-block;font-size:13px;font-weight:600;padding:2px 9px;border-radius:4px;white-space:nowrap}
.ok{background:var(--green-soft);color:var(--green)}
.remark{background:var(--gold-soft);color:var(--gold-ink)}
.bad{background:var(--red-soft);color:var(--red)}
.open{background:var(--soft);color:var(--mute)}
.verdict.open{color:var(--ink)}
.verdict.remark{border-color:var(--gold-line)}
.counts{display:flex;flex-wrap:wrap;gap:4px 18px;color:var(--mute)}
main{counter-reset:s}
section{padding-top:36px;display:grid;gap:16px}
section>h2::before{counter-increment:s;content:counter(s) "  ";color:var(--teal);white-space:pre}
ul.plain{margin:0;padding-left:20px;max-width:72ch}
.item{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,340px);gap:12px 28px;padding:16px 0;border-top:1px solid var(--line);align-items:start}
.item>div{display:grid;gap:6px;justify-items:start}
.step{border-top:1px solid var(--line);padding:18px 0;display:grid;gap:12px}
.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;max-width:780px}
.pair.one{grid-template-columns:minmax(0,390px)}
.wide .pair{max-width:none}.wide .pair.one{grid-template-columns:minmax(0,860px)}
figure{margin:0;display:grid;gap:8px;align-content:start}figcaption{font-size:14px;color:var(--mute)}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:20px}
.shots.narrow{grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr))}
.step .shots:not(.narrow){grid-template-columns:repeat(auto-fill,minmax(min(100%,500px),1fr))}
.shots b{display:block;color:var(--ink);font-size:15px}
button.shot{display:block;width:100%;padding:0;border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--bg);cursor:zoom-in}
button.shot.narrow{max-width:240px}
button.shot img{display:block;width:100%;height:auto}
video{width:100%;max-width:860px;border:1px solid var(--line);border-radius:6px;display:block}
button:focus-visible,summary:focus-visible,a:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
.play{justify-self:start;font:600 15px var(--text);min-height:42px;padding:0 16px;border:1px solid var(--teal);border-radius:6px;background:var(--bg);color:var(--teal);cursor:pointer}
.none{color:var(--mute);border:1px dashed var(--line);border-radius:6px;padding:16px}
.doc{container-type:inline-size;display:grid;gap:12px;background:var(--soft);border-radius:6px;padding:16px}
.doc>div:first-child{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:baseline}
.docbody{display:grid;gap:16px;align-items:start}
@container(min-width:760px){.docbody{grid-template-columns:minmax(0,1.2fr) minmax(0,1fr)}}
.pages{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:14px;align-items:start}
.pages button.shot{max-width:340px}
details{border-top:1px solid var(--line)}
summary{cursor:pointer;padding:14px 0;font-weight:600}
summary .pill{float:right;margin-left:12px}
.journey>div,.more>div{display:grid;gap:18px;padding:0 0 24px}
.domain{display:grid;gap:12px}
.domain>div{border-bottom:1px solid var(--line)}
.prose{white-space:pre-wrap;font-size:14px;color:var(--mute);overflow-wrap:anywhere}
dialog{border:0;padding:0;background:none;max-width:96vw;max-height:96vh;overflow:auto}
dialog::backdrop{background:rgba(29,38,37,.75)}
dialog img{display:block;max-width:100%;margin:auto;background:#fff}
dialog p{background:var(--bg);padding:8px 14px;max-width:none;font-size:14px}
@media(max-width:700px){.item{grid-template-columns:minmax(0,1fr)}.wide .pair{grid-template-columns:minmax(0,1fr)}.pair{gap:12px}}
@media print{details::details-content{content-visibility:visible}}`;

const PAGE_SCRIPT = `
const big = document.getElementById('big');
document.addEventListener('click', function (event) {
  const el = event.target instanceof Element ? event.target : null;
  const shot = el && el.closest('button.shot');
  if (shot) {
    big.querySelector('img').src = shot.querySelector('img').src;
    big.querySelector('p').textContent = shot.dataset.zoom || '';
    big.showModal();
  } else if (el && el.closest('#big')) {
    big.close();
  } else if (el && el.closest('.play')) {
    for (const v of document.querySelectorAll('video.full')) {
      v.currentTime = 0;
      v.play().catch(function () {});
    }
  }
});
// A link to a folded journey opens it.
function openTarget() {
  const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
  if (target instanceof HTMLDetailsElement) target.open = true;
}
window.addEventListener('hashchange', openTarget);
openTarget();`;

/** `header` and `main` are HTML built from escaped text. */
export function renderReportPage(opts: {
  title: string;
  header: string;
  main: string;
  /** Desktop recordings get the full width for each picture. */
  wide?: boolean;
}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(opts.title)}</title>
<style>${REPORT_TOKENS_CSS}${PAGE_CSS}${MAIL_CARD_CSS}</style>
</head>
<body${opts.wide ? ' class="wide"' : ""}>
<div class="in">
<header>
${opts.header}
</header>
<main>
${opts.main}
</main>
</div>
<dialog id="big" aria-label="Enlarged picture"><p></p><img src="data:," alt=""></dialog>
<script>${PAGE_SCRIPT}</script>
</body>
</html>
`;
}
