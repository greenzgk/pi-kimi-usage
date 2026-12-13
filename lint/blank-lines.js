/**
 * Vendored oxlint rules enforcing this repo's blank-line conventions:
 * a blank line after a multiline if statement, and before every return statement.
 * Compact one-line guards (`if (x) return;`) are exempt from the after-if rule, and
 * a comment directly above a statement counts as part of that statement's line.
 */
import { definePlugin, defineRule } from "vite-plus/lint/plugins";

/** Build one rule: `after-if` checks the previous statement, `before-return` the next. */
function makeRule(kind) {
  return defineRule({
    meta: {
      type: "layout",
      fixable: "whitespace",
      messages: {
        afterIf: "Blank line missing after if statement.",
        beforeReturn: "Blank line missing before return statement.",
      },
    },
    create(context) {
      const source = context.sourceCode;
      /** Check consecutive statement pairs inside one statement list. */
      function check(body) {
        for (let i = 0; i + 1 < body.length; i++) {
          const prev = body[i];
          const next = body[i + 1];
          if (kind === "after-if") {
            if (prev.type !== "IfStatement") continue;
            if (prev.loc.start.line === prev.loc.end.line) continue;
          } else if (next.type !== "ReturnStatement") {
            continue;
          }

          // The boundary element is the first token or comment on a line after prev;
          // a trailing comment on prev's own line belongs to prev.
          let boundary = source.getTokenAfter(source.getLastToken(prev), {
            includeComments: true,
          });
          while (boundary && boundary.loc.start.line <= prev.loc.end.line) {
            boundary = source.getTokenAfter(boundary, { includeComments: true });
          }
          if (!boundary) continue;

          const startLine = Math.max(boundary.loc.start.line, prev.loc.end.line + 1);
          let hasBlank = false;
          for (let line = prev.loc.end.line + 1; line < startLine; line++) {
            if (source.lines[line - 1].trim() === "") {
              hasBlank = true;
              break;
            }
          }
          if (hasBlank) continue;
          const at = source.getIndexFromLoc({ line: startLine, column: 0 });
          context.report({
            node: next,
            messageId: kind === "after-if" ? "afterIf" : "beforeReturn",
            fix: (fixer) => fixer.insertTextAfterRange([at, at], "\n"),
          });
        }
      }

      return {
        Program(node) {
          check(node.body);
        },
        BlockStatement(node) {
          check(node.body);
        },
        TSModuleBlock(node) {
          check(node.body);
        },
      };
    },
  });
}

export const afterIfRule = makeRule("after-if");
export const beforeReturnRule = makeRule("before-return");

export default definePlugin({
  meta: { name: "blank" },
  rules: {
    "after-if": afterIfRule,
    "before-return": beforeReturnRule,
  },
});
