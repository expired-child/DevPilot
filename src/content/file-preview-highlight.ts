import { common, createLowlight } from 'lowlight';

const highlighter = createLowlight({
  ...common,
  sql: (hljs) => {
    const grammar = common.sql(hljs);
    return {
      ...grammar,
      // 通用 SQL 语法未覆盖部分 MySQL 建表写法，补齐反引号标识符和常用类型、属性。
      contains: [
        { scope: 'symbol', begin: /`/, end: /`/, contains: [{ match: /``/ }] },
        { scope: 'type', match: /\b(?:TINYINT|MEDIUMINT|DATETIME|TINYTEXT|MEDIUMTEXT|LONGTEXT|TINYBLOB|MEDIUMBLOB|LONGBLOB|JSON)\b|\b(?:ENUM|SET)(?=\s*\()/i },
        { scope: 'keyword', match: /\b(?:AUTO_INCREMENT|COMMENT|UNSIGNED|ZEROFILL|ENGINE)\b/i },
        ...grammar.contains,
      ],
    };
  },
});

const languageAliases = new Map([
  ['tsx', 'typescript'], ['properties', 'ini'],
  ['vue', 'xml'], ['svelte', 'xml'], ['aspx', 'xml'], ['asp', 'xml'],
]);

type SyntaxNodes = ReturnType<typeof highlighter.highlight>['children'];

// 颜色序号与预览调色板对应。只传偏移量，正文始终保留在原始文本节点。
const groups = [
  'keyword selector-tag doctag', 'type built_in name', 'string regexp addition',
  'comment quote', 'number literal', 'symbol variable attr attribute', 'title section selector-class',
  'meta deletion',
];
const colors = new Map(groups.flatMap((group, i) =>
  group.split(' ').map(name => ['hljs-' + name, i] as const)));

export function parsePreview(fileName: string, text: string): Uint16Array {
  const extension = fileName.match(/\.(\w+)$/)?.[1].toLowerCase();
  if (!extension) return new Uint16Array();
  const language = languageAliases.get(extension) ?? extension;
  if (!highlighter.registered(language)) return new Uint16Array();

  const spans: number[] = [];
  let offset = 0;
  function walk(nodes: SyntaxNodes, inherited?: number) {
    for (const node of nodes) {
      if (node.type === 'text') {
        const end = offset + node.value.length;
        if (inherited !== undefined && end > offset) spans.push(inherited, offset, end);
        offset = end;
      } else if (node.type === 'element') {
        const classes = node.properties.className;
        const color = Array.isArray(classes) ? colors.get(String(classes[0])) : undefined;
        walk(node.children, color ?? inherited);
      }
    }
  }
  walk(highlighter.highlight(language, text).children);
  return offset === text.length ? new Uint16Array(spans) : new Uint16Array();
}
