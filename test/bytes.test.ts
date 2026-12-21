import { expect, test } from "bun:test";
import { hexToBytes } from "../src/core/bytes.ts";

test("hex as bytes, in either case; anything else is undefined", () => {
  expect(Array.from(hexToBytes("00ff7FaB")!)).toEqual([0, 255, 127, 171]);
  expect(hexToBytes("")!.length).toBe(0);
  expect(hexToBytes("abc")).toBeUndefined();
  expect(hexToBytes("zz")).toBeUndefined();
});
