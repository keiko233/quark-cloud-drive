import { expect, test } from "bun:test";
import { shellQuote, splitArgs } from "./process.ts";

test("shellQuote handles spaces and embedded single quotes", () => {
  expect(shellQuote("plain")).toBe("'plain'");
  expect(shellQuote("two words")).toBe("'two words'");
  expect(shellQuote("it's")).toBe(`'it'\\''s'`);
});

test("splitArgs normalizes Chromium flags from the environment", () => {
  expect(splitArgs(undefined)).toEqual([]);
  expect(splitArgs("  --disable-gpu\n --no-first-run  ")).toEqual([
    "--disable-gpu",
    "--no-first-run",
  ]);
});
