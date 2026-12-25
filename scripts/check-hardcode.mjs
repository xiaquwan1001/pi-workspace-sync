#!/usr/bin/env node
// 零硬编码自检：代码面不得写死本机用户名、绝对 home、固定 IP、托管远端地址或 systemd 绝对路径。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PACKAGE_PREFIX = 'pi-workspace-sync-';

// 按各子目录 package.json 的 name 前缀自动发现目标包（不写死目录名，目录改名前后都能跑）。
function discoverTargets() {
  const targets = [];
  for (const name of fs.readdirSync(ROOT)) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const abs = path.join(ROOT, name);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isDirectory()) continue;
    const pkgPath = path.join(abs, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const pkgName = typeof pkg?.name === 'string' ? pkg.name : '';
      if (pkgName.startsWith(PACKAGE_PREFIX)) targets.push(name);
    } catch {
      // 忽略非法 package.json（不作为目标）
    }
  }
  return targets.sort();
}

const TARGETS = discoverTargets();
const ALLOW = [
  /^[^/]+\/test\//,
  /node_modules/,
];
const RULES = [
  { name: 'absolute-home', re: /\/home\//, hint: '不要写死 /home/...，用 home/env/配置推导' },
  { name: 'local-username', re: /\bxuqianhui\b/i, hint: '不要写死本机用户名' },
  { name: 'hardcoded-ip', re: /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/, hint: '地址/端口应从配置或 host 解析', allow: (m) => ['0.0.0.0', '127.0.0.1'].includes(m) },
  { name: 'ustc-remote', re: /git\.ustc\.edu\.cn/i, hint: '不要写死托管远端，从配置/仓库 remote 读取' },
];

function walk(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return [rel];
  if (!st.isDirectory()) return [];
  const out = [];
  for (const name of fs.readdirSync(abs)) out.push(...walk(path.join(rel, name)));
  return out;
}

const files = TARGETS.flatMap(walk).filter((rel) => /\.(mjs|js|json)$/.test(rel) || /(^|\/)README\.md$/.test(rel));
const hits = [];
for (const rel of files) {
  if (ALLOW.some((re) => re.test(rel))) continue;
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const rule of RULES) {
      const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
      let m;
      while ((m = re.exec(lines[i])) !== null) {
        if (rule.allow && rule.allow(m[0])) continue;
        hits.push({ file: rel, line: i + 1, rule: rule.name, match: m[0], hint: rule.hint });
      }
    }
  }
}
if (hits.length) {
  for (const h of hits) console.error(`${h.file}:${h.line}: [${h.rule}] ${h.match} — ${h.hint}`);
  console.error(`hardcode scan: ${hits.length} hit(s) in ${files.length} file(s)`);
  process.exitCode = 1;
} else {
  console.log(`hardcode scan: OK (${files.length} files, ${TARGETS.length} packages, 0 hit)`);
}
