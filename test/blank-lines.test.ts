/**
 * Pins the semantics of the vendored blank-line rules (lint/blank-lines.js),
 * including the one-line-guard exemption and the comment-zone behaviour.
 */
import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, it, afterAll } from "vitest";
import { afterIfRule, beforeReturnRule } from "../lint/blank-lines.js";

/** Join source-code lines written as an array, keeping fixtures readable. */
function src(lines: string[]): string {
  return lines.join("\n");
}

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.afterAll = afterAll;

const ruleTester = new RuleTester();

ruleTester.run("after-if", afterIfRule, {
  valid: [
    {
      code: src(["function f(a) {", "  if (a) {", "    doA();", "  }", "", "  doB();", "}"]),
    },
    { code: src(["function f(a) {", "  if (a) return 1;", "  doB();", "}"]) },
    { code: src(["function f(a) {", "  if (a) {", "    doA();", "  }", "}"]) },
    {
      code: src([
        "function f(a) {",
        "  if (a) {",
        "    doA();",
        "  } else {",
        "    doB();",
        "  }",
        "",
        "  doC();",
        "}",
      ]),
    },
  ],
  invalid: [
    {
      code: src(["function f(a) {", "  if (a) {", "    doA();", "  }", "  doB();", "}"]),
      output: src(["function f(a) {", "  if (a) {", "    doA();", "  }", "", "  doB();", "}"]),
      errors: 1,
    },
    {
      code: src([
        "function f(a) {",
        "  if (a) {",
        "    doA();",
        "  }",
        "  // next step",
        "  doB();",
        "}",
      ]),
      output: src([
        "function f(a) {",
        "  if (a) {",
        "    doA();",
        "  }",
        "",
        "  // next step",
        "  doB();",
        "}",
      ]),
      errors: 1,
    },
  ],
});

ruleTester.run("before-return", beforeReturnRule, {
  valid: [
    { code: src(["function f(x) {", "  doA();", "", "  return x;", "}"]) },
    { code: src(["function f(x) {", "  if (x) {", "    return 1;", "  }", "}"]) },
    {
      code: src([
        "function f(s) {",
        "  switch (s) {",
        "    case 'a': return 1;",
        "  }",
        "",
        "  return 0;",
        "}",
      ]),
    },
    { code: src(["function f(x) {", "  doA();", "", "  // note", "  return x;", "}"]) },
    { code: src(["function f(x) {", "  doA(); // trailing note", "", "  return x;", "}"]) },
  ],
  invalid: [
    {
      code: src(["function f(x) {", "  doA();", "  return x;", "}"]),
      output: src(["function f(x) {", "  doA();", "", "  return x;", "}"]),
      errors: 1,
    },
    {
      // A one-line guard is exempt from after-if but still needs a blank before return.
      code: src(["function f(x) {", "  if (x) throw new Error('x');", "  return x;", "}"]),
      output: src(["function f(x) {", "  if (x) throw new Error('x');", "", "  return x;", "}"]),
      errors: 1,
    },
  ],
});
