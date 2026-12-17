'use strict';
/* DOM simulé minimal pour exécuter les scripts de page de SEN GP Survey dans Node (aucune dépendance).
 * Les éléments sont créés à partir des identifiants présents dans le fichier HTML de la page. Ce fichier ne contient aucun test. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class Node_ {
  constructor(id) {
    this.id = id; this.children = []; this.attrs = {}; this.listeners = {}; this._text = '';
    this.hidden = false; this.className = ''; this.style = {}; this.value = ''; this.disabled = false; this.readOnly = false;
    this.type = ''; this.title = ''; this.href = ''; this.validity = { badInput: false }; this.focused = 0;
  }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  contains(n) { return n === this || this.children.some((c) => c === n || (c.contains && c.contains(n))); }
  focus() { this.focused += 1; }
  reset() { this.value = ''; }
  fire(type, ev = {}) {
    const e = { type, target: this, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...ev };
    (this.listeners[type] || []).forEach((f) => f(e));
    return e;
  }
  /** Tous les descendants (ordre du document) dont la classe contient `cls`. */
  find(cls) { return this.children.flatMap((c) => [...(String(c.className).split(' ').includes(cls) ? [c] : []), ...c.find(cls)]); }
  findTag(tag) { return this.children.flatMap((c) => [...(c.id === tag ? [c] : []), ...c.findTag(tag)]); }
}

/** Charge `scriptFile` (relatif à src/) dans un contexte isolé muni d'un DOM construit depuis `htmlFile`. */
function boot({ src, htmlFile, scriptFile, search = '', hash = '', api, libs = {}, hiddenIds = [], globals = {} }) {
  const html = fs.readFileSync(path.join(src, htmlFile), 'utf8');
  const ids = [...html.matchAll(/ id="([\w-]+)"/g)].map((m) => m[1]);
  const nodes = {};
  for (const id of ids) nodes[id] = new Node_(id);
  // Attribut `type` des champs (ex. password) : état initial comme dans un vrai navigateur.
  for (const id of ids) {
    const tag = new RegExp(`<[a-z]+[^>]*\\sid="${id}"[^>]*>`).exec(html);
    const t = tag && /\stype="(\w+)"/.exec(tag[0]);
    if (t) nodes[id].type = t[1];
  }
  // Attribut `hidden` du HTML : état initial.
  for (const id of ids) if (new RegExp(` id="${id}"[^>]*\\shidden(\\s|>)`).test(html) || hiddenIds.includes(id)) nodes[id].hidden = true;
  const docListeners = {};
  const doc = {
    title: '',
    getElementById: (id) => nodes[id] || null,
    createElement: (t) => new Node_(t),
    createElementNS: (_ns, t) => new Node_(t),
    createTextNode: (t) => { const n = new Node_('#text'); n._text = t; return n; },
    addEventListener: (t, f) => { (docListeners[t] = docListeners[t] || []).push(f); },
    fireDoc: (t, ev = {}) => (docListeners[t] || []).forEach((f) => f({ type: t, target: ev.target || doc, preventDefault() {}, ...ev })),
  };
  const sandbox = {
    document: doc, location: { search, hash }, URLSearchParams, console, setTimeout, clearTimeout, Date,
    window: { SurveyApi: api, ...libs },
    ...globals,
  };
  vm.runInNewContext(fs.readFileSync(path.join(src, 'js', scriptFile), 'utf8'), sandbox);
  return { nodes, doc };
}

const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (data) => Promise.resolve({ ok: true, status: 200, data });
const fail = (status, code, extra = {}) => Promise.resolve({ ok: false, status, code, ...extra });

module.exports = { Node_, boot, tick, settle, wait, ok, fail };
