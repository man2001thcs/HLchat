// docs/tools/render-diagrams.mjs
// Xuất mọi diagram Mermaid trong docs/**/*.md (trừ templates/) thành ảnh SVG ở docs/diagrams/<file>-<n>.svg
// và kiểm tra cú pháp (lỗi -> in FAIL, thoát mã 1).
// Chạy: node docs/tools/render-diagrams.mjs   (cần Google Chrome / Chromium và mạng để tải mermaid từ jsdelivr)
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DOC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(DOC, 'diagrams');
const MERMAID = 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs';

const walk = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return ['diagrams', 'tools', 'templates'].includes(n) ? [] : walk(p);
    return n.endsWith('.md') ? [p] : [];
  });

const blocks = [];
for (const f of walk(DOC).sort()) {
  const rel = path.relative(DOC, f).replace(/\\/g, '/'); // Windows: giữ '/' như Linux để README không đổi
  const base = rel.replace(/\.md$/, '').replace(/\//g, '__');
  // Windows checkout có thể là CRLF – bỏ \r trước khi tìm khối mermaid
  [...readFileSync(f, 'utf8').replace(/\r\n/g, '\n').matchAll(/```mermaid\n([\s\S]*?)```/g)].forEach((m, i) =>
    blocks.push({ id: `${base}-${i + 1}`, file: rel, code: m[1] })
  );
}

const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><pre id="out"></pre><script type="module">
import mermaid from '${MERMAID}';
mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict', fontFamily: 'Arial, "Noto Sans", sans-serif', htmlLabels: false, flowchart: { htmlLabels: false } });
const blocks = ${JSON.stringify(blocks)};
const res = {};
// Một số hình (note, rough) dùng Math.random → gieo hạt cố định theo từng khối để SVG không đổi giữa các lần chạy.
let seed = 1;
Math.random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
for (const b of blocks) {
  seed = [...b.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  try { const { svg } = await mermaid.render('d' + b.id.replace(/[^A-Za-z0-9_-]/g, '_'), b.code); res[b.id] = { ok: true, svg }; }
  catch (e) { res[b.id] = { ok: false, error: String(e.message || e).split('\\n').slice(0, 3).join(' | ') }; }
}
document.getElementById('out').textContent = '@@JSON@@' + JSON.stringify(res) + '@@END@@';
</script></body></html>`;

const tmp = mkdtempSync(path.join(tmpdir(), 'mermaid-'));
const page = path.join(tmp, 'render.html');
writeFileSync(page, html);
// CHROME_PATH: đường dẫn Chrome / Edge (Windows không có lệnh google-chrome trong PATH)
const chrome = process.env.CHROME_PATH || ['google-chrome', 'chromium', 'chromium-browser'].find((c) => {
  try {
    execFileSync('which', [c], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
if (!chrome) throw new Error('Không tìm thấy Google Chrome / Chromium');
// Không tìm thấy khối nào thì dừng – tránh xóa sạch document/diagrams
if (!blocks.length) throw new Error('Không tìm thấy khối mermaid nào – không xóa ảnh cũ');
const dom = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--virtual-time-budget=60000', '--dump-dom', pathToFileURL(page).href], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
rmSync(tmp, { recursive: true, force: true });

const raw = dom.match(/@@JSON@@([\s\S]*?)@@END@@/);
if (!raw) throw new Error('Không render được (kiểm tra mạng tới cdn.jsdelivr.net)');
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const res = JSON.parse(unescape(raw[1]));

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
let fail = 0;
const index = ['# Ảnh diagram (tự sinh – không sửa tay)', '', 'Sinh bằng `node docs/tools/render-diagrams.mjs` từ các khối Mermaid trong tài liệu.', ''];
let lastFile = '';
for (const b of blocks) {
  const r = res[b.id];
  if (b.file !== lastFile) {
    index.push(`## ${b.file}`, '');
    lastFile = b.file;
  }
  if (r?.ok) {
    writeFileSync(path.join(OUT, `${b.id}.svg`), r.svg);
    index.push(`![${b.id}](${b.id}.svg)`, '');
    console.log('OK  ', `diagrams/${b.id}.svg`);
  } else {
    fail++;
    index.push(`- ⚠️ ${b.id}: lỗi cú pháp`, '');
    console.log('FAIL', b.id, r?.error);
  }
}
writeFileSync(path.join(OUT, 'README.md'), index.join('\n'));
console.log(`\n${blocks.length - fail}/${blocks.length} diagram -> ${path.relative(process.cwd(), OUT)}`);
process.exit(fail ? 1 : 0);
