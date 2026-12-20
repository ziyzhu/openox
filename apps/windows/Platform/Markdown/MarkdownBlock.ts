import { Lexer, type Token, type Tokens } from "marked";

const inline = (token: Token): string => "tokens" in token && token.tokens?.length ? token.tokens.map(inline).join("")
  : token.type === "br" ? "\n" : token.type === "html" ? "" : "text" in token ? String(token.text) : "";

function plainLines(token: Token): string[] {
  switch (token.type) {
    case "space":
    case "hr":
    case "html": return [];
    case "code": return token.text ? [token.text] : [];
    case "blockquote": return (token as Tokens.Blockquote).tokens.flatMap(plainLines);
    case "list": return (token as Tokens.List).items.flatMap((item, index) => {
      const lines = item.tokens.flatMap(plainLines);
      return token.ordered && lines.length ? [`${index + 1}. ${lines[0]}`, ...lines.slice(1)] : lines;
    });
    case "table": {
      const { header, rows } = token as Tokens.Table;
      return [header, ...rows].map(row => row.map(cell => cell.tokens.map(inline).join("")).join(" "));
    }
    default: return [inline(token)].filter(Boolean);
  }
}

export const plainText = (source: string) => Lexer.lex(source, { gfm: true }).flatMap(plainLines).join("\n").trim();
