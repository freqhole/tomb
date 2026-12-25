import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const px = /(?<![\w-])-?(?:\d+(?:\.\d+)?|\.\d+)px\b/gi;
const colors = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|device-cmyk|light-dark)\((?:[^()]|\([^()]*\))*\)/gi;
const names = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhipp peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(" "));

export function violations(path, source) {
  const hits = [];
  function inspect(value, property, start) {
    const raw = value.replace(/url\([^)]*\)/gi, "").replace(/--[\w-]+/g, "");
    const add = (kind, token) => hits.push({ kind, token: token.replace(/\s+/g, " ").toLowerCase(), line: source.slice(0, start).split("\n").length });
    for (const match of raw.matchAll(px)) add("px", match[0]);
    for (const match of raw.matchAll(colors)) add("color", match[0]);
    if (/radius/i.test(property)) {
      for (const match of raw.matchAll(/(?<![\w.-])(?:\d+(?:\.\d+)?|\.\d+)(?:[a-z]+|%)/gi)) {
        if (!/px$/i.test(match[0])) add("radius", match[0]);
      }
    }
    if (/color|background|border|outline|shadow|fill|stroke|decoration/i.test(property) || /^--/.test(property)) {
      for (const token of raw.toLowerCase().match(/[a-z][\w-]*/g) ?? []) {
        if (names.has(token)) add("color", token);
      }
    }
  }
  function css(text, offset = 0) {
    for (const match of text.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:\s*([^;{}]+)/g)) {
      inspect(match[2], match[1], offset + match.index + match[0].indexOf(match[1]));
    }
    for (const match of text.matchAll(/@(?:media|container|supports)\s+[^{}]+/g)) {
      inspect(match[0], "", offset + match.index);
    }
  }
  if (path.endsWith(".css")) {
    css(source.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, " ")));
  } else {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const visit = node => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        const parent = node.parent;
        const property = ts.isPropertyAssignment(parent) && parent.initializer === node
          ? parent.name.getText(file).replace(/['"]/g, "")
          : ts.isJsxAttribute(parent) ? parent.name.getText(file) : "";
        if (!ts.isImportDeclaration(parent) && !ts.isExportDeclaration(parent)) {
          if (property === "style") css(node.text, node.getStart(file));
          else inspect(node.text, property, node.getStart(file));
        }
      } else if (ts.isNumericLiteral(node) && Number(node.text) !== 0 && ts.isPropertyAssignment(node.parent) &&
        node.parent.initializer === node && /radius/i.test(node.parent.name.getText(file))) {
        hits.push({ kind: "radius", token: node.text, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return hits;
}

export function checkTokens(files, allowlist) {
  const allowances = new Map();
  for (const line of allowlist.split("\n").filter(line => line && !line.startsWith("#"))) {
    const [path, ...tokens] = line.split("\t");
    if (!tokens.length) throw new Error(`empty token allowance: ${path}`);
    for (const entry of tokens) {
      const [token, count = "1"] = entry.split("*");
      if (!token || !/^[1-9]\d*$/.test(count)) throw new Error(`invalid token allowance: ${path}\t${entry}`);
      const key = `${path}\t${token}`;
      allowances.set(key, (allowances.get(key) ?? 0) + Number(count));
    }
  }
  const errors = [];
  for (const [path, source] of files) {
    for (const { kind, token, line } of violations(path, source)) {
      const key = `${path}\t${kind}:${token}`;
      if (allowances.get(key)) allowances.set(key, allowances.get(key) - 1);
      else errors.push(`${path}:${line}: raw ${kind}: ${token}`);
    }
  }
  for (const [key, remaining] of allowances) {
    if (remaining) errors.push(`${key}: stale token allowance (${remaining})`);
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = globSync("src/solid/**/*.{css,ts,tsx}").sort()
    .filter(path => path !== "src/solid/ui/theme.css" && !path.startsWith("src/solid/ui/primitives/"))
    .map(path => [path, readFileSync(path, "utf8")]);
  const allowlist = readFileSync(new URL("./ui-tokens-allowlist.txt", import.meta.url), "utf8");
  const errors = checkTokens(files, allowlist);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("no new or stale UI token violations");
}
