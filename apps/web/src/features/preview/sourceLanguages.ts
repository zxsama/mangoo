import { LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { languageHint } from "./documentSource.ts";

type Rule = readonly [RegExp, string];
const hashComment: Rule = [/^#.*/, "comment"];
const annotation: Rule = [/^@\w+/, "meta"];
const type: Rule = [/^[A-Z][a-zA-Z0-9_]*/, "typeName"];
const assignment: Rule = [/^[\w.-]+(?=\s*[:?+]?=)/, "propertyName"];

function syntax(name: string, rules: Rule[], cComments = false) {
  return LanguageDescription.of({
    name,
    load: async () =>
      new LanguageSupport(
        StreamLanguage.define({
          name,
          startState: () => ({ block: false }),
          token(stream, state) {
            if (cComments) {
              if (state.block || stream.match("/*")) {
                state.block = true;
                while (!stream.eol()) {
                  if (stream.match("*/")) {
                    state.block = false;
                    break;
                  }
                  stream.next();
                }
                return "comment";
              }
              if (stream.match("//")) {
                stream.skipToEnd();
                return "comment";
              }
            }
            if (stream.eatSpace()) return null;
            for (const [pattern, tag] of rules) {
              if (stream.match(pattern)) return tag;
            }
            if (stream.match(/^(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)/)) return "string";
            if (stream.match(/^(?:0x[\da-f]+|\d[\d_]*(?:\.\d+)?)/i)) return "number";
            if (!stream.eatWhile(/[\w\u0080-\uffff]/)) stream.next();
            return null;
          }
        })
      )
  });
}

const batch = syntax("Windows 批处理", [
  [/^(?:@?rem\b|::).*/i, "comment"],
  [/^:[\w.-]+/, "heading"],
  [/^(?:%[\w:~-]+%|![\w:~-]+!|%~?\w|%%\w)/, "propertyName"],
  [
    /^@?(?:echo|setlocal|endlocal|set|if|else|not|defined|exist|for|in|do|call|goto|exit|pause|cd|pushd|popd|start|choice|shift|off|on)\b/i,
    "keyword"
  ]
]);
const make = syntax("Makefile", [
  hashComment,
  assignment,
  [/^[\w.%/-]+(?=\s*:)/, "heading"],
  [/^\$(?:\([^)]+\)|\{[^}]+}|[<@^?*])/, "propertyName"],
  [/^(?:ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|export|include|override|unexport|vpath)\b/, "keyword"]
]);
const graphQL = syntax("GraphQL", [
  hashComment,
  annotation,
  [/^\$\w+/, "propertyName"],
  [
    /^(?:query|mutation|subscription|fragment|on|type|interface|union|scalar|input|enum|schema|extend|implements|directive|true|false|null)\b/,
    "keyword"
  ],
  type,
  [/^\w+(?=\s*[:(])/, "propertyName"]
]);
const elixir = syntax("Elixir", [
  hashComment,
  annotation,
  type,
  [/^:\w+/, "atom"],
  [
    /^(?:defmodule|defp?|defmacro|defstruct|defimpl|defprotocol|do|end|fn|case|when|if|unless|else|cond|with|try|catch|rescue|after|receive|raise|alias|import|use|require|true|false|nil)\b/,
    "keyword"
  ]
]);
const ignore = syntax("路径规则", [
  hashComment,
  [/^!.+/, "keyword"],
  [/^[*?/]+/, "meta"],
  [/^[^\s*?/]+/, "string"]
]);
const shader = syntax(
  "Shader",
  [
    [/^#\w+/, "meta"],
    [
      /^(?:Shader|SubShader|Properties|Pass|Fallback|Tags|CGPROGRAM|ENDCG|HLSLPROGRAM|ENDHLSL|uniform|struct|return|void|if|else|for|while|in|out|const)\b/,
      "keyword"
    ],
    [/^(?:float|half|fixed|int|uint|bool|sampler|vec|mat)\w*/, "typeName"]
  ],
  true
);
const extra: Record<string, LanguageDescription> = {
  bat: batch,
  cmd: batch,
  mk: make,
  make,
  makefile: make,
  gnumakefile: make,
  graphql: graphQL,
  gql: graphQL,
  ex: elixir,
  exs: elixir,
  shader,
  ".gitignore": ignore,
  ".gitattributes": ignore,
  ".dockerignore": ignore,
  ".npmignore": ignore,
  zig: syntax(
    "Zig",
    [
      annotation,
      [
        /^(?:fn|pub|inline|export|extern|const|var|if|else|switch|while|for|break|continue|return|defer|errdefer|test|struct|enum|union|opaque|comptime|try|catch|error|orelse|unreachable|undefined|null|true|false)\b/,
        "keyword"
      ],
      [/^(?:[uif]\d+|[ui]size|void|bool|type|anytype|anyerror)\b/, "typeName"],
      type
    ],
    true
  ),
  wgsl: syntax(
    "WGSL",
    [
      annotation,
      [
        /^(?:fn|var|let|const|override|struct|return|if|else|for|loop|break|continue|switch|case|while|true|false|discard)\b/,
        "keyword"
      ],
      [/^(?:[fui]\d+|vec[234][fiuh]?|mat\dx\d[fh]?|bool|array|sampler|texture_\w+)\b/, "typeName"],
      type
    ],
    true
  ),
  sol: syntax(
    "Solidity",
    [
      [
        /^(?:pragma|solidity|contract|abstract|interface|library|import|is|using|enum|struct|event|emit|function|returns|return|public|private|external|internal|constructor|modifier|mapping|view|pure|payable|memory|calldata|storage|require|revert|if|else|for|while|true|false)\b/,
        "keyword"
      ],
      [/^(?:address|u?int\d*|bytes\d*|bool|string)\b/, "typeName"],
      type
    ],
    true
  ),
  smali: syntax("Smali", [
    hashComment,
    [/^\.\w+/, "meta"],
    [/^L[\w$/]+;/, "typeName"],
    [/^(?:invoke|move|const|return|iget|iput|sget|sput|goto|if|new|public|private|static)[\w/-]*/, "keyword"]
  ]),
  rst: syntax("reStructuredText", [
    [/^\.\. .*/, "meta"],
    [/^[-=~^*]{3,}/, "heading"],
    [/^\*\*[^*]+\*\*/, "heading"]
  ])
};

export function sourceLanguage(name: string) {
  const lower = name.toLowerCase();
  const key = Object.hasOwn(extra, lower) ? lower : lower.split(".").at(-1)!;
  if (Object.hasOwn(extra, key)) return extra[key];
  const hint = languageHint(name);
  return (
    (hint && LanguageDescription.matchLanguageName(languages, hint, false)) ||
    LanguageDescription.matchFilename(languages, lower)
  );
}
