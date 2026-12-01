/**
 * Text metadata written as XML or HTML (OME-XML, XMP, GDAL metadata, the
 * descriptions of slide scanners and microscopes): what kind of text it is, a
 * lenient XML parser that runs anywhere (the decoder worker has no DOMParser),
 * and an indented rendering of what it parsed.
 */

/** What a text tag holds. */
export type TextKind = 'text' | 'xml' | 'html';

export interface XmlElement {
  type: 'element';
  name: string;
  attributes: [string, string][];
  children: XmlNode[];
}

export type XmlNode =
  | XmlElement
  | { type: 'text'; text: string }
  /** The text between `<!--` and `-->`, `<?` and `?>`, or `<!` and `>`. */
  | { type: 'comment' | 'instruction' | 'doctype'; text: string };

/**
 * Elements that make markup HTML when they are its root: some writers store
 * fragments of HTML (a table, a paragraph) rather than whole documents.
 */
const HTML_ROOTS = new Set([
  'html', 'head', 'body', 'title', 'div', 'p', 'span', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'b', 'i', 'u',
  'em', 'strong', 'font', 'br', 'ul', 'ol', 'li', 'pre', 'center', 'a', 'hr', 'section', 'article', 'header', 'footer',
]);

/** Deeper elements are added to the deepest open one, so that renderings of a tree need no deep recursion. */
export const MAX_XML_DEPTH = 256;

const isSpace = (code: number) => code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;

/**
 * Where the declaration at `start` (`<!DOCTYPE …>`, with any internal subset
 * in brackets) ends: the index after its `>`, or -1 if it does not.
 */
function endOfDeclaration(text: string, start: number): number {
  let depth = 0;
  let quote = '';
  for (let i = start + 2; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[') {
      depth++;
    } else if (c === ']') {
      depth = Math.max(0, depth - 1);
    } else if (c === '>' && depth === 0) {
      return i + 1;
    }
  }
  return -1;
}

/**
 * The name of the first element of markup, after any BOM, white space, XML
 * declaration, processing instructions, comments and doctype; and whether that
 * doctype is HTML's. No root if the text does not start with markup.
 */
function prolog(text: string): { root?: string; htmlDoctype: boolean } {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let htmlDoctype = false;
  for (;;) {
    while (i < text.length && isSpace(text.charCodeAt(i))) i++;
    let end: number;
    if (text.startsWith('<?', i)) {
      end = text.indexOf('?>', i + 2);
      end = end < 0 ? -1 : end + 2;
    } else if (text.startsWith('<!--', i)) {
      end = text.indexOf('-->', i + 4);
      end = end < 0 ? -1 : end + 3;
    } else if (text.startsWith('<!', i)) {
      end = endOfDeclaration(text, i);
      htmlDoctype ||= /^<!doctype\s+html\b/i.test(text.slice(i, i + 20));
    } else {
      break;
    }
    if (end < 0) {
      return { htmlDoctype };
    }
    i = end;
  }
  const match = /^<([A-Za-z_][\w.:-]*)/.exec(text.slice(i, i + 256));
  return { root: match?.[1], htmlDoctype };
}

/** The name of the root element of markup; undefined if the text does not start with markup. */
export function rootElementName(text: string): string | undefined {
  return prolog(text).root;
}

/**
 * Whether a text is XML, HTML or neither: markup starts with an element, after
 * any prolog. It is HTML with HTML's doctype or an HTML element as its root.
 */
export function textKind(text: string): TextKind {
  const { root, htmlDoctype } = prolog(text);
  if (htmlDoctype) return 'html';
  if (!root) return 'text';
  return HTML_ROOTS.has(root.toLowerCase()) ? 'html' : 'xml';
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** HTML's named entities that metadata uses most, besides XML's. */
const HTML_ENTITIES: Record<string, string> = {
  ...XML_ENTITIES,
  nbsp: ' ', copy: '©', reg: '®', trade: '™', deg: '°', micro: 'µ', plusmn: '±', times: '×', divide: '÷',
  middot: '·', bull: '•', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', sect: '§', para: '¶', euro: '€', pound: '£', yen: '¥', cent: '¢', frac12: '½',
  frac14: '¼', frac34: '¾', sup2: '²', sup3: '³', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', lambda: 'λ',
  mu: 'μ', pi: 'π', sigma: 'σ', Omega: 'Ω', ge: '≥', le: '≤', ne: '≠', asymp: '≈', infin: '∞', auml: 'ä',
  ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', aacute: 'á', agrave: 'à', eacute: 'é',
  egrave: 'è', ccedil: 'ç',
};

/** Replaces character references and the named entities given; others are left as they are. */
function decodeEntities(text: string, named = XML_ENTITIES): string {
  if (!text.includes('&')) {
    return text;
  }
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, body: string) => {
    if (body[0] !== '#') {
      return named[body] ?? whole;
    }
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

/** HTML elements without content, and so without a closing tag. */
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** HTML elements whose content is text up to their closing tag, whatever it holds. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);
/** HTML elements that end open elements of these names (implied end tags), where those are the innermost open. */
const IMPLIED_ENDS: Record<string, Set<string>> = {
  li: new Set(['li', 'p']),
  dt: new Set(['dt', 'dd', 'p']),
  dd: new Set(['dt', 'dd', 'p']),
  tr: new Set(['tr', 'td', 'th']),
  td: new Set(['td', 'th']),
  th: new Set(['td', 'th']),
  option: new Set(['option']),
};
for (const block of [
  'address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul',
]) {
  IMPLIED_ENDS[block] ??= new Set(['p']);
}

const OPEN_TAG = /<([A-Za-z_:][^\s/>]*)/y;
const ATTRIBUTE = /\s*([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/y;
const TAG_END = /\s*(\/?)>/y;
const CLOSE_TAG = /<\/\s*([^\s>]*)\s*>?/y;

/**
 * Parses XML leniently, since metadata is not always well formed: elements left
 * open are closed where an enclosing one closes (or at the end), closing tags
 * that match no open element are ignored, and a `<` that starts no tag is text.
 * Text of white space alone is dropped; CDATA sections are text. Null if the
 * text holds no element.
 *
 * With `html`, it reads HTML as metadata writers write it: names in lower case,
 * elements without content (`<br>`) or whose content is text (`<script>`), end
 * tags left out where HTML implies them (`<li>`, `<td>`, `<p>`), HTML's common
 * named entities, and white space kept. Nothing of it is run or loaded: it is
 * only text, read here rather than by the browser.
 */
export function parseXml(text: string, html = false): XmlNode[] | null {
  const top: XmlNode[] = [];
  const open: XmlElement[] = [];
  const entities = html ? HTML_ENTITIES : XML_ENTITIES;
  const siblings = () => (open.length ? open[open.length - 1].children : top);
  const addText = (value: string) => {
    if (!value || (!html && !value.trim())) return;
    const list = siblings();
    const last = list[list.length - 1];
    if (last?.type === 'text') last.text += value;
    else list.push({ type: 'text', text: value });
  };
  const n = text.length;
  let found = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      addText(decodeEntities(text.slice(i), entities));
      break;
    }
    if (lt > i) {
      addText(decodeEntities(text.slice(i, lt), entities));
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      siblings().push({ type: 'comment', text: text.slice(lt + 4, end < 0 ? n : end) });
      i = end < 0 ? n : end + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      addText(text.slice(lt + 9, end < 0 ? n : end));
      i = end < 0 ? n : end + 3;
    } else if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      siblings().push({ type: 'instruction', text: text.slice(lt + 2, end < 0 ? n : end) });
      i = end < 0 ? n : end + 2;
    } else if (text.startsWith('<!', lt)) {
      const end = endOfDeclaration(text, lt);
      siblings().push({ type: 'doctype', text: text.slice(lt + 2, end < 0 ? n : end - 1) });
      i = end < 0 ? n : end;
    } else if (text[lt + 1] === '/') {
      CLOSE_TAG.lastIndex = lt;
      const match = CLOSE_TAG.exec(text)!;
      const name = html ? match[1].toLowerCase() : match[1];
      for (let at = open.length - 1; at >= 0; at--) {
        if (open[at].name === name) {
          open.length = at;
          break;
        }
      }
      i = CLOSE_TAG.lastIndex;
    } else {
      OPEN_TAG.lastIndex = lt;
      const match = OPEN_TAG.exec(text);
      if (!match) {
        addText('<');
        i = lt + 1;
        continue;
      }
      const name = html ? match[1].toLowerCase() : match[1];
      const element: XmlElement = { type: 'element', name, attributes: [], children: [] };
      let j = OPEN_TAG.lastIndex;
      let selfClosing = false;
      while (j < n) {
        ATTRIBUTE.lastIndex = j;
        const attribute = ATTRIBUTE.exec(text);
        if (attribute) {
          element.attributes.push([attribute[1], decodeEntities(attribute[2] ?? attribute[3] ?? attribute[4] ?? '', entities)]);
          j = ATTRIBUTE.lastIndex;
          continue;
        }
        TAG_END.lastIndex = j;
        const end = TAG_END.exec(text);
        if (end) {
          selfClosing = end[1] === '/';
          j = TAG_END.lastIndex;
          break;
        }
        j++; // a stray quote, `=` or `/`
      }
      if (html) {
        const ends = IMPLIED_ENDS[name];
        while (ends && open.length && ends.has(open[open.length - 1].name)) open.pop();
        selfClosing ||= VOID_ELEMENTS.has(name);
        if (!selfClosing && RAW_TEXT_ELEMENTS.has(name)) {
          const closing = new RegExp(`</${name}\\s*>`, 'gi');
          closing.lastIndex = j;
          const closed = closing.exec(text);
          const raw = text.slice(j, closed ? closed.index : n);
          if (raw.trim()) {
            element.children.push({ type: 'text', text: name === 'title' || name === 'textarea' ? decodeEntities(raw, entities) : raw });
          }
          selfClosing = true;
          j = closed ? closing.lastIndex : n;
        }
      }
      siblings().push(element);
      found = true;
      if (!selfClosing && open.length < MAX_XML_DEPTH) {
        open.push(element);
      }
      i = j;
    }
  }
  return found ? top : null;
}

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (text: string) => escapeText(text).replace(/"/g, '&quot;');

/** An element's start tag, as written out. */
export function startTag(element: XmlElement, selfClosing = false): string {
  const attributes = element.attributes.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join('');
  return `<${element.name}${attributes}${selfClosing ? '/' : ''}>`;
}

/** The text of an element that holds a single short line of text and nothing else, which renderings show on its line. */
export function inlineText(element: XmlElement): string | undefined {
  const [child] = element.children;
  if (element.children.length === 1 && child.type === 'text') {
    const text = child.text.trim();
    if (text.length <= 200 && !text.includes('\n')) return text;
  }
  return undefined;
}

/** Parsed XML written out again, one element per line, indented by depth. */
export function formatXml(nodes: XmlNode[], indent = '  '): string {
  const lines: string[] = [];
  const write = (node: XmlNode, depth: number) => {
    const pad = indent.repeat(depth);
    switch (node.type) {
      case 'element': {
        const inline = inlineText(node);
        if (node.children.length === 0) {
          lines.push(pad + startTag(node, true));
        } else if (inline !== undefined) {
          lines.push(`${pad}${startTag(node)}${escapeText(inline)}</${node.name}>`);
        } else {
          lines.push(pad + startTag(node));
          for (const child of node.children) write(child, depth + 1);
          lines.push(`${pad}</${node.name}>`);
        }
        break;
      }
      case 'text':
        for (const line of node.text.trim().split(/\r?\n/)) {
          lines.push(pad + escapeText(line.trim()));
        }
        break;
      case 'comment':
        lines.push(`${pad}<!--${node.text}-->`);
        break;
      case 'instruction':
        lines.push(`${pad}<?${node.text}?>`);
        break;
      case 'doctype':
        lines.push(`${pad}<!${node.text}>`);
        break;
    }
  };
  for (const node of nodes) write(node, 0);
  return lines.join('\n');
}

/**
 * Whether XML is written on few lines (e.g. all on one), so that an indented
 * rendering reads better than the text itself.
 */
export function isCompactXml(text: string): boolean {
  const head = text.slice(0, 65536);
  const tags = head.split('<').length - 1;
  const lines = head.split('\n').length;
  return lines * 4 < tags;
}

// ---------------------------------------------------------------------------
// HTML as text
// ---------------------------------------------------------------------------

/** A line of a text shown without a tree: a part of HTML made into text, or a line of plain text. */
export type TextRow = { kind: 'heading' | 'text' | 'item' | 'pre' | 'line'; text: string } | { kind: 'row'; cells: string[] };

/** Elements whose content is not text to read. */
const SKIPPED = new Set([
  'head', 'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'svg', 'math', 'canvas', 'video',
  'audio', 'select', 'button', 'input', 'textarea',
]);
/** Elements that start and end a block of text. */
const BLOCKS = new Set([
  'html', 'body', 'p', 'div', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'section', 'article', 'header', 'footer', 'main',
  'nav', 'aside', 'blockquote', 'center', 'address', 'figure', 'figcaption', 'form', 'fieldset', 'legend', 'table',
  'thead', 'tbody', 'tfoot', 'caption', 'hr', 'details', 'summary',
]);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The text in a node, but for elements that hold none to read; line breaks as spaces. */
function textOf(node: XmlNode): string {
  if (node.type === 'text') return node.text;
  if (node.type !== 'element' || SKIPPED.has(node.name)) return '';
  return node.name === 'br' ? ' ' : node.children.map(textOf).join('');
}

function findElement(nodes: XmlNode[], name: string): XmlElement | undefined {
  for (const node of nodes) {
    if (node.type !== 'element') continue;
    if (node.name === name) return node;
    const found = findElement(node.children, name);
    if (found) return found;
  }
  return undefined;
}

/**
 * The text of HTML, as its title and headings, paragraphs, list items and
 * table rows; where links go is shown as text.
 */
export function htmlRows(html: string): TextRow[] {
  const nodes = parseXml(html, true) ?? [];
  const rows: TextRow[] = [];
  const title = findElement(nodes, 'title');
  if (title && normalise(textOf(title))) {
    rows.push({ kind: 'heading', text: normalise(textOf(title)) });
  }
  let buffer = '';
  let item = false;
  const flush = () => {
    const text = normalise(buffer);
    buffer = '';
    if (text) rows.push({ kind: item ? 'item' : 'text', text });
    item = false;
  };
  const walk = (list: XmlNode[]) => {
    for (const node of list) {
      if (node.type === 'text') {
        buffer += node.text;
        continue;
      }
      if (node.type !== 'element' || SKIPPED.has(node.name) || node.name === 'title') continue;
      const tag = node.name;
      if (tag === 'br') {
        flush();
      } else if (HEADINGS.has(tag)) {
        flush();
        const text = normalise(textOf(node));
        if (text) rows.push({ kind: 'heading', text });
      } else if (tag === 'tr') {
        flush();
        const cells = node.children
          .filter((cell): cell is XmlElement => cell.type === 'element' && (cell.name === 'td' || cell.name === 'th'))
          .map((cell) => normalise(textOf(cell)));
        if (cells.some(Boolean)) rows.push({ kind: 'row', cells });
      } else if (tag === 'pre') {
        flush();
        const text = textOf(node).replace(/^\r?\n/, '').trimEnd();
        if (text.trim()) rows.push({ kind: 'pre', text });
      } else if (BLOCKS.has(tag)) {
        flush();
        item = tag === 'li';
        walk(node.children);
        flush();
      } else {
        walk(node.children);
        const href = tag === 'a' ? node.attributes.find(([name]) => name.toLowerCase() === 'href')?.[1].trim() : undefined;
        if (href && href !== normalise(textOf(node))) buffer += ` (${href})`;
      }
    }
  };
  walk(nodes);
  flush();
  return rows;
}
