// Reads kotar's Obsidian notes (English or Turkish boards) into plain task and area records for the store.
import { parse as parsePrinciples } from '../../skills/kotar/scripts/principles.mjs';

const KEY = { durum: 'status', oncelik: 'priority', alan: 'area', oturum: 'session', bekliyor: 'blockedBy' };
const STATUS = {
  yeni: 'new', sirada: 'queued', calisiyor: 'running', 'birlestirme-bekliyor': 'merge-pending', bitti: 'done',
  takildi: 'stuck', beklet: 'hold',
};
const PRIORITY = { yuksek: 'high', orta: 'medium', dusuk: 'low', acil: 'urgent' };
const SECTION = {
  Belirti: 'Symptom', İstek: 'Request', Değerlendirme: 'Evaluation', Dosyalar: 'Files', Testler: 'Tests',
  Yönlendirme: 'Guidance', Sonuç: 'Result', Zaman: 'Time', İnceleme: 'Review', Soru: 'Question', Ölçüm: 'Measure',
  İlkeler: 'Principles',
};
const KIND = { BUG: 'bug', ENH: 'enh', EXP: 'exp' };

// One frontmatter value: [a, "b"], true/false, a number, or text ('' for empty).
const value = (raw) => {
  const v = raw.trim();
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(/,(?![^[]*\]\])/).map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  if (v === 'true' || v === 'false') return v === 'true';
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v.replace(/^["']|["']$/g, '');
};

export function frontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  let list = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && list) {
      out[list] = [...(out[list] || []), value(item[1])]; // `key:` then `- item` lines
      continue;
    }
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = KEY[kv[1]] ?? kv[1];
    out[key] = kv[2].trim() === '' ? '' : value(kv[2]);
    list = kv[2].trim() === '' ? key : null;
  }
  return out;
}

// `## Heading` sections, keyed by the English name; text before the first one is `_intro`.
export function sections(md) {
  const body = md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const parts = body.split(/^## /m);
  const out = { _intro: parts[0].trim() };
  for (const p of parts.slice(1)) {
    const nl = p.indexOf('\n');
    const head = (nl < 0 ? p : p.slice(0, nl)).trim();
    const name = SECTION[head] ?? head;
    const text = (nl < 0 ? '' : p.slice(nl + 1)).trim();
    out[name] = out[name] ? `${out[name]}\n\n${text}` : text;
  }
  return out;
}

export const wikiIds = (v) =>
  [].concat(v ?? []).flatMap((s) => String(s).match(/\b(?:BUG|ENH|EXP)-\d+\b/g) ?? []);

// Paths named in backticks in the Files section (the plan's scope).
export const filePaths = (text = '') =>
  [...text.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]).filter((p) => /[/.]/.test(p) && !/^https?:/.test(p));

export function parseTask(md, fileName = '') {
  const title = md.match(/^# ((?:BUG|ENH|EXP)-\d+)\s+(.*)$/m);
  if (!title) return null; // an index or readme note
  const fm = frontmatter(md);
  const sec = sections(md);
  const id = title[1];
  const status = STATUS[fm.status] ?? fm.status ?? 'new';
  const props = {
    kind: KIND[id.split('-')[0]],
    title: title[2].trim(),
    status,
    priority: PRIORITY[fm.priority] ?? fm.priority ?? 'medium',
    area: String(fm.area ?? '').replace(/^\[\[|\]\]$/g, ''),
    file: fileName,
  };
  for (const k of ['size', 'risk', 'model', 'branch', 'session', 'started', 'waiting', 'approved', 'nudges', 'retries', 'needs', 'exclusive']) {
    if (fm[k] !== undefined && fm[k] !== '' && !(Array.isArray(fm[k]) && fm[k].length === 0)) props[k] = fm[k];
  }
  const known = new Set(['status', 'priority', 'area', 'blockedBy', 'group', ...Object.keys(props)]);
  const extra = Object.fromEntries(Object.entries(fm).filter(([k]) => !known.has(k)));
  if (Object.keys(extra).length) props.extra = extra;
  const { _intro, ...body } = sec;
  props.sections = body;
  return {
    id,
    hasFront: Object.keys(fm).length > 0,
    props,
    blockedBy: wikiIds(fm.blockedBy),
    group: wikiIds(fm.group),
    files: filePaths(sec.Files),
    related: [...new Set(wikiIds(md.match(/\[\[[^\]]+\]\]/g)))].filter((x) => x !== id),
  };
}

export function parseArea(md, fileName = '') {
  const name = md.match(/^# (.+)$/m)?.[1].trim() ?? fileName.replace(/\.md$/, '');
  const sec = sections(md);
  const pathsLine = sec._intro.match(/\b(?:Paths|Yollar)\s*:(.*)$/m)?.[1] ?? '';
  return {
    name,
    props: {
      paths: [...pathsLine.matchAll(/`([^`]+)`/g)].map((m) => m[1]),
      intro: sec._intro.replace(/^# .+\n?/, '').trim(),
      sections: Object.fromEntries(Object.entries(sec).filter(([k]) => k !== '_intro')),
      file: fileName,
    },
    principles: parsePrinciples(md),
  };
}
