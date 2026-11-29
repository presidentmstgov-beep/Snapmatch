'use strict';
/* Собирает одностраничное демо: node demo/build-demo.js [выходной_файл] */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const pub = f => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const out = process.argv[2] || path.join(__dirname, 'snapmatch-demo.html');

const html = pub('index.html');
const css = pub('style.css');
const app = pub('app.js');
const core = fs.readFileSync(path.join(root, 'core.js'), 'utf8');
const host = fs.readFileSync(path.join(__dirname, 'demo-host.js'), 'utf8');
const logo = 'data:image/jpeg;base64,' + fs.readFileSync(path.join(root, 'public', 'logo.jpg')).toString('base64');

for (const [n, s] of [['app', app], ['core', core], ['host', host]]) if (/<\/script/i.test(s)) throw new Error(n + ' contains </script');

let body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
body = body.replace('<script src="app.js"></script>', '').replace(/src="logo\.jpg"/g, `src="${logo}"`);
const note = '<p id="authNote" class="note hidden"></p>';
if (!body.includes(note)) throw new Error('auth note placeholder missing');
body = body.replace(note, '<p id="authNote" class="note">Демо-режим: войти можно с любыми данными. Собеседников изображают боты, всё живёт только на этой странице.</p>');

const overrides = `
/* демо: уместиться в рамку артефакта */
body { height: 100% !important; }
.toast { bottom: calc(26px + env(safe-area-inset-bottom, 0px)); }
`;
const prefill = `(function () {
  try { localStorage.removeItem('sm_token'); } catch (e) {}
  var u = document.getElementById('fUser'), p = document.getElementById('fPass');
  if (u) u.value = 'demo';
  if (p) p.value = 'demo123';
})();
`;

const page = `<title>Snapmatch</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap">
<style>
${css}
${overrides}</style>
${body}
<script>
${core}
</script>
<script>
${host}
</script>
<script>
${prefill}
${app}
</script>
`;
fs.writeFileSync(out, page);
fs.writeFileSync(out + '.check1.js', host);
fs.writeFileSync(out + '.check2.js', prefill + app);
fs.writeFileSync(out + '.check0.js', core);
console.log('written', out, (page.length / 1024).toFixed(1) + ' KB');
