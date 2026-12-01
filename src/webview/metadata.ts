/**
 * The metadata viewer: the whole text of a text tag (a description, XMP, GDAL
 * metadata, …) over the image, readable whatever it is written in. XML is shown
 * as a tree whose elements fold, HTML as its text (headings, paragraphs, list
 * items, table rows), other text line by line; all of it can be searched.
 *
 * The text comes from the file, which may come from anyone, so none of it is
 * ever markup to the browser: XML and HTML are read by the extension's own
 * parser (../shared/xml.ts), and every element shown is made here and given its
 * text with textContent. Nothing in the text runs, and nothing it names is loaded.
 */
import { htmlRows, inlineText, parseXml, type TextKind, type TextRow, type XmlElement, type XmlNode } from '../shared/xml';

export interface MetadataText {
  label: string;
  kind: TextKind;
  root?: string;
  /** The text shown: all of it, or its start (see MAX_TEXT_LENGTH). */
  text: string;
  /** The length of the whole text. */
  length: number;
}

export interface MetadataActions {
  openAsText(): void;
  copy(): void;
  /** The viewer was closed. */
  closed(): void;
}

type Content = { kind: 'tree'; nodes: XmlNode[] } | { kind: 'flat'; rows: TextRow[] };

/** Elements nearer the root than this are shown open. */
const OPEN_DEPTH = 2;
/** Rows, or children of an element, shown at once; more on request. */
const CHUNK = 1000;
/** Searches stop at this many matches. */
const MAX_MATCHES = 1000;

const section = document.getElementById('metadata') as HTMLElement;
const title = document.getElementById('metadataTitle') as HTMLElement;
const kindLabel = document.getElementById('metadataKind') as HTMLElement;
const searchInput = document.getElementById('metadataSearch') as HTMLInputElement;
const matchLabel = document.getElementById('metadataMatches') as HTMLElement;
const body = document.getElementById('metadataBody') as HTMLElement;

let shown: MetadataText | undefined;
let actions: MetadataActions | undefined;
let content: Content | undefined;
/** The search, in lower case. */
let query = '';
let matches: object[] = [];
let matchSet = new Set<object>();
/** Elements that hold matches: shown open. */
let forced = new Set<XmlElement>();
let current = -1;
/** The element showing each node or row that is on screen. */
let rendered = new Map<object, HTMLElement>();
let searchTimer: ReturnType<typeof setTimeout> | undefined;

/** What a text is, for the info panel and the viewer's title: "XML, <OME>, 12,345 characters". */
export function describeText(text: { kind: TextKind; root?: string; length: number }): string {
  const kind = text.kind === 'xml' ? 'XML' : text.kind === 'html' ? 'HTML' : 'Text';
  const root = text.kind === 'xml' && text.root ? `, <${text.root}>` : '';
  return `${kind}${root}, ${text.length.toLocaleString('en')} characters`;
}

export function isMetadataOpen(): boolean {
  return !section.hidden;
}

export function showMetadata(text: MetadataText, handlers: MetadataActions): void {
  closeMetadata();
  shown = text;
  actions = handlers;
  content = build(text);
  title.textContent = text.label;
  kindLabel.textContent = describeText(text);
  searchInput.value = '';
  setQuery('');
  section.hidden = false;
  body.scrollTop = 0;
  body.focus();
}

export function closeMetadata(): void {
  if (section.hidden) {
    return;
  }
  clearTimeout(searchTimer);
  section.hidden = true;
  body.replaceChildren();
  rendered = new Map();
  shown = undefined;
  content = undefined;
  const handlers = actions;
  actions = undefined;
  handlers?.closed();
}

export function focusMetadataSearch(): void {
  searchInput.focus();
  searchInput.select();
}

function build(text: MetadataText): Content {
  if (text.kind === 'xml') {
    const nodes = parseXml(text.text);
    if (nodes) return { kind: 'tree', nodes };
  } else if (text.kind === 'html') {
    const rows = htmlRows(text.text);
    if (rows.length) return { kind: 'flat', rows };
  }
  return { kind: 'flat', rows: text.text.split(/\r?\n/).map((line) => ({ kind: 'line', text: line })) };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const includes = (text: string) => text.toLowerCase().includes(query);

function nodeMatches(node: XmlNode): boolean {
  if (node.type !== 'element') {
    return includes(node.text);
  }
  const inline = inlineText(node);
  return (
    includes(node.name) ||
    node.attributes.some(([name, value]) => includes(name) || includes(value)) ||
    (inline !== undefined && includes(inline))
  );
}

function rowMatches(row: TextRow): boolean {
  return row.kind === 'row' ? row.cells.some(includes) : includes(row.text);
}

function setQuery(value: string): void {
  query = value.trim().toLowerCase();
  matches = [];
  forced = new Set();
  if (query && content?.kind === 'tree') {
    const ancestors: XmlElement[] = [];
    const walk = (nodes: XmlNode[]) => {
      for (const node of nodes) {
        if (matches.length >= MAX_MATCHES) return;
        if (nodeMatches(node)) {
          matches.push(node);
          for (const ancestor of ancestors) forced.add(ancestor);
        }
        if (node.type === 'element' && inlineText(node) === undefined) {
          ancestors.push(node);
          walk(node.children);
          ancestors.pop();
        }
      }
    };
    walk(content.nodes);
  } else if (query && content?.kind === 'flat') {
    for (const row of content.rows) {
      if (rowMatches(row) && matches.push(row) >= MAX_MATCHES) break;
    }
  }
  matchSet = new Set(matches);
  current = matches.length ? 0 : -1;
  render();
  reveal();
}

function updateMatchLabel(): void {
  const total = `${matches.length}${matches.length >= MAX_MATCHES ? '+' : ''}`;
  matchLabel.textContent = !query ? '' : matches.length ? `${current + 1} of ${total}` : 'No matches';
}

/** Shows the current match, highlighted. */
function reveal(): void {
  body.querySelector('.current')?.classList.remove('current');
  updateMatchLabel();
  const element = current >= 0 ? rendered.get(matches[current]) : undefined;
  if (element) {
    element.classList.add('current');
    element.scrollIntoView({ block: 'center' });
  }
}

function step(delta: number): void {
  if (matches.length) {
    current = (current + delta + matches.length) % matches.length;
    reveal();
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render(): void {
  rendered = new Map();
  body.replaceChildren();
  if (shown && shown.text.length < shown.length) {
    const note = document.createElement('p');
    note.className = 'metadata-note';
    note.textContent = `Showing the first ${shown.text.length.toLocaleString('en')} of ${shown.length.toLocaleString('en')} characters.`;
    body.append(note);
  }
  if (content?.kind === 'tree') {
    appendChildren(body, content.nodes, 0);
  } else if (content) {
    appendRows(body, content.rows);
  }
}

/** Appends `text` to `parent`, in a span of that class if given, with the matches of the search marked. */
function appendText(parent: HTMLElement, text: string, className?: string): void {
  let target = parent;
  if (className) {
    target = document.createElement('span');
    target.className = className;
    parent.append(target);
  }
  const lower = text.toLowerCase();
  // (Lower case of a few characters changes the length; their matches are not marked.)
  if (!query || lower.length !== text.length) {
    target.append(text);
    return;
  }
  let from = 0;
  for (let at = lower.indexOf(query); at >= 0; at = lower.indexOf(query, at + query.length)) {
    const mark = document.createElement('mark');
    mark.textContent = text.slice(at, at + query.length);
    target.append(text.slice(from, at), mark);
    from = at + query.length;
  }
  target.append(text.slice(from));
}

function register(item: object, element: HTMLElement): void {
  rendered.set(item, element);
  if (matchSet.has(item)) element.classList.add('match');
}

function moreButton(container: HTMLElement, shownTo: number, total: number, more: (from: number) => void): void {
  const button = document.createElement('button');
  button.className = 'metadata-more';
  button.textContent = `Show ${Math.min(CHUNK, total - shownTo).toLocaleString('en')} more of ${(total - shownTo).toLocaleString('en')}`;
  button.addEventListener('click', () => {
    button.remove();
    more(shownTo);
  });
  container.append(button);
}

/** The rows from `from` on, a chunk of them: more if a match lies further. */
function appendRows(container: HTMLElement, rows: TextRow[], from = 0): void {
  let end = Math.min(rows.length, from + CHUNK);
  for (let k = rows.length - 1; k >= end && matches.length; k--) {
    if (matchSet.has(rows[k])) {
      end = k + 1;
      break;
    }
  }
  for (let k = from; k < end; k++) {
    container.append(renderRow(rows[k]));
  }
  if (end < rows.length) {
    moreButton(container, end, rows.length, (next) => appendRows(container, rows, next));
  }
}

function renderRow(row: TextRow): HTMLElement {
  const element = document.createElement('div');
  if (row.kind === 'row') {
    element.className = row.cells.length === 2 ? 'md-row md-pair' : 'md-row';
    for (const cell of row.cells) appendText(element, cell, 'md-cell');
  } else {
    element.className = `md-${row.kind}`;
    appendText(element, row.text);
  }
  register(row, element);
  return element;
}

/** Children of an element (or the top nodes) from `from` on, a chunk of them: more if a match lies further. */
function appendChildren(container: HTMLElement, nodes: XmlNode[], depth: number, from = 0): void {
  let end = Math.min(nodes.length, from + CHUNK);
  for (let k = nodes.length - 1; k >= end && matches.length; k--) {
    const node = nodes[k];
    if (matchSet.has(node) || (node.type === 'element' && forced.has(node))) {
      end = k + 1;
      break;
    }
  }
  for (let k = from; k < end; k++) {
    container.append(renderNode(nodes[k], depth));
  }
  if (end < nodes.length) {
    moreButton(container, end, nodes.length, (next) => appendChildren(container, nodes, depth, next));
  }
}

function appendStartTag(row: HTMLElement, element: XmlElement, selfClosing: boolean): void {
  appendText(row, `<${element.name}`, 'xml-tag');
  for (const [name, value] of element.attributes) {
    row.append(' ');
    appendText(row, name, 'xml-attr');
    row.append('=');
    appendText(row, `"${value}"`, 'xml-value');
  }
  appendText(row, selfClosing ? '/>' : '>', 'xml-tag');
}

function renderNode(node: XmlNode, depth: number): HTMLElement {
  if (node.type !== 'element') {
    const row = document.createElement('div');
    if (node.type === 'text') {
      row.className = 'xml-row xml-text';
      appendText(row, node.text.trim());
    } else {
      row.className = 'xml-row xml-other';
      const [open, close] = node.type === 'comment' ? ['<!--', '-->'] : node.type === 'instruction' ? ['<?', '?>'] : ['<!', '>'];
      appendText(row, `${open}${node.text}${close}`);
    }
    register(node, row);
    return row;
  }
  const inline = inlineText(node);
  if (node.children.length === 0 || inline !== undefined) {
    const row = document.createElement('div');
    row.className = 'xml-row';
    appendStartTag(row, node, inline === undefined);
    if (inline !== undefined) {
      appendText(row, inline, 'xml-inline');
      appendText(row, `</${node.name}>`, 'xml-tag');
    }
    register(node, row);
    return row;
  }
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.className = 'xml-row';
  // Shown after the start tag while the element is folded.
  summary.dataset.close = `</${node.name}>`;
  appendStartTag(summary, node, false);
  details.append(summary);
  register(node, summary);
  let filled = false;
  const fill = () => {
    if (filled) return;
    filled = true;
    const children = document.createElement('div');
    children.className = 'xml-children';
    appendChildren(children, node.children, depth + 1);
    const close = document.createElement('div');
    close.className = 'xml-row';
    appendText(close, `</${node.name}>`, 'xml-tag');
    details.append(children, close);
  };
  if (depth < OPEN_DEPTH || forced.has(node)) {
    details.open = true;
    fill();
  }
  details.addEventListener('toggle', () => {
    if (details.open) fill();
  });
  return details;
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setQuery(searchInput.value), 150);
});

searchInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  if (searchTimer !== undefined && searchInput.value.trim().toLowerCase() !== query) {
    clearTimeout(searchTimer);
    setQuery(searchInput.value);
  } else {
    step(event.shiftKey ? -1 : 1);
  }
});

document.getElementById('metadataOpen')!.addEventListener('click', () => actions?.openAsText());
document.getElementById('metadataCopy')!.addEventListener('click', () => actions?.copy());
document.getElementById('metadataClose')!.addEventListener('click', () => closeMetadata());
