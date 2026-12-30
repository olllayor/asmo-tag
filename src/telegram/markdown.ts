export const richTextLimit = 32768;
const active = /<|!\[/;
const lineBreaks = /(?<=\n|\r(?!\n))/;
const openingFence = /^([ \t>]*)(```+(?=[^`]*$)|~~~+)/;
const listItem = /^\s*(?:[-*+]|\d+[.)])\s/;
const simpleLink = /\]\([^()\s`"'<>\\]*\)/g;
const mathDollar = /(?<!\\)(?:\\\\)*\$/;

type Part = { code: boolean; text: string };

// Splits Markdown into prose and code. `certain` is false where Telegram might put the code
// boundaries elsewhere, because its docs only promise GitHub Flavored Markdown "where possible".
function splitCode(markdown: string): { parts: Part[]; certain: boolean } {
  const parts: Part[] = [];
  let certain = true;
  let fence: { prefix: string; marker: string } | undefined;
  let inList = false;
  let afterBlank = true;
  let inIndentedCode = false;
  const code = (text: string) => parts.push({ code: true, text });
  const prose = (text: string) => {
    if (mathDollar.test(text) || text.replace(simpleLink, "").includes("](")) certain = false;
    parts.push({ code: false, text });
  };
  for (const line of markdown.split(lineBreaks)) {
    const body = line.replace(/[\r\n]+$/, "");
    const blank = !body.trim();
    if (fence) {
      code(line);
      if (!blank && !body.startsWith(fence.prefix)) certain = false;
      const quoted = fence.prefix.includes(">") && body.startsWith(fence.prefix);
      const [, indent = "", closing] = /^( *)(```+|~~~+)[ \t]*$/.exec(quoted ? body.slice(fence.prefix.length) : body) ?? [];
      // At the top level, a fence line indented past three spaces is still content.
      if (closing?.startsWith(fence.marker) && (fence.prefix || indent.length <= 3)) {
        // An indented fence may sit in a list, where the closing rule differs.
        if (fence.prefix && indent !== fence.prefix) certain = false;
        fence = undefined;
      }
      continue;
    }
    const [, prefix, marker] = openingFence.exec(body) ?? [];
    if (prefix !== undefined && marker) {
      // Quoted, deeply indented and tilde fences are not shown in Telegram's docs.
      if (!/^ {0,3}$/.test(prefix) || marker.startsWith("~")) certain = false;
      fence = { prefix, marker };
      code(line);
      continue;
    }
    const indented = /^(?: {4}|\t)/.test(body);
    if (indented && active.test(body)) certain = false;
    inIndentedCode = indented && !inList && (afterBlank || inIndentedCode);
    if (listItem.test(body)) inList = true;
    else if (afterBlank && /^\S/.test(body)) inList = false;
    afterBlank = blank;
    if (inIndentedCode) { code(line); continue; }

    let start = 0;
    const runs = /`+/g;
    for (let run = runs.exec(line); run; run = runs.exec(line)) {
      let open = run.index;
      let length = run[0].length;
      const slashes = /\\*$/.exec(line.slice(0, open))?.[0].length ?? 0;
      if (slashes % 2) { open++; length--; }
      if (!length) continue;
      const closer = new RegExp(`(?<!\`)\`{${length}}(?!\`)`, "g");
      closer.lastIndex = open + length;
      // An unpaired run may pair with one on a later line and move every code span after it.
      if (!closer.exec(line)) { certain = false; continue; }
      const span = line.slice(open, closer.lastIndex);
      // A bare link or a table cell can swallow the opening backtick first.
      if (/(?::\/\/|www\.)\S*$/.test(line.slice(0, open)) || (line.includes("|") && active.test(span))) certain = false;
      prose(line.slice(start, open));
      code(span);
      start = runs.lastIndex = closer.lastIndex;
    }
    prose(line.slice(start));
  }
  return { parts, certain: certain && !fence };
}

// Rich Markdown accepts HTML actions and media. Outside code, character references keep them
// literal whatever the parser does with backslashes. Null means send the text as plain.
export function inertMarkdown(markdown: string): string | null {
  if (!active.test(markdown)) return markdown;
  const { parts, certain } = splitCode(markdown);
  if (!certain) return null;
  return parts.map(part => part.code ? part.text : part.text.replace(/(\\*)(<|!\[)/g,
    (_, slashes: string, token: string) => slashes.slice(slashes.length % 2) + (token === "<" ? "&lt;" : "&#33;["))).join("");
}

// Numbers each cited source in order of first use. Only ids in `links` become links.
export function citeSources(markdown: string, links: ReadonlyMap<string, string>): string {
  const numbers = new Map<string, number>();
  return splitCode(markdown).parts.map(part => part.code ? part.text : part.text.replace(/\[Source: ([^\]\r\n]+)\]/g, (_, id: string) => {
    const number = numbers.get(id) ?? numbers.size + 1;
    numbers.set(id, number);
    const link = links.get(id);
    return link ? `[[${number}]](${link})` : `[${number}]`;
  })).join("");
}

// Splits a long answer at line breaks, closing and reopening a code fence that straddles two parts.
export function splitAnswer(markdown: string, limit = richTextLimit): [string, ...string[]] {
  if (Array.from(markdown).length <= limit) return [markdown];
  const budget = limit - 32; // Room for the closing fence.
  const parts: string[] = [];
  let current = "";
  let size = 0;
  let reopened = 0;
  let fence: { open: string; marker: string } | undefined;
  const flush = () => {
    const part = fence ? `${current.replace(/\n$/, "")}\n${fence.marker}` : current;
    if (part.trim()) parts.push(part);
    current = fence?.open ?? "";
    size = reopened = Array.from(current).length;
  };
  for (const line of markdown.split(/(?<=\n)/)) {
    let characters = Array.from(line);
    if (size > reopened && size + characters.length > budget) flush();
    while (size + characters.length > budget) {
      current += characters.slice(0, budget - size).join("");
      characters = characters.slice(budget - size);
      size = budget;
      flush();
    }
    current += characters.join("");
    size += characters.length;
    const marker = /^ {0,3}(```+|~~~+)/.exec(line)?.[1];
    if (!marker) continue;
    if (fence && marker.startsWith(fence.marker) && line.trim() === marker) fence = undefined;
    else if (!fence && line.length <= 32) fence = { open: line.endsWith("\n") ? line : `${line}\n`, marker };
  }
  if (current.trim() && current !== fence?.open) parts.push(current);
  const [head = markdown, ...rest] = parts;
  return [head, ...rest];
}
