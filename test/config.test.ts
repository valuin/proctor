import { expect, test } from "bun:test";

import { configOf } from "../src/config.ts";

test("unset and empty settings take their defaults", () => {
  for (const env of [{}, { PROCTOR_CAS: "", PROCTOR_SLOTS: "", PROCTOR_CAS_VERIFY: "" }]) {
    expect(configOf(env)).toMatchObject({
      PROCTOR_CAS: "on",
      PROCTOR_CAS_VERIFY: 10,
      PROCTOR_SLOTS: 0,
      PROCTOR_E2E_SLOTS: 1,
      PROCTOR_PARALLEL: "auto",
      PROCTOR_PGLITE_SNAP: "auto",
      PROCTOR_RTS: true,
      PROCTOR_TEE: false,
      PROCTOR_REMOTE_SSH: "ssh",
      PROCTOR_REMOTE_UPLOAD_LIMIT: 60,
    });
  }
});

test("settings parse to the values their readers use", () => {
  expect(
    configOf({
      PROCTOR_SLOTS: "auto",
      PROCTOR_HEAVY_SLOTS: "off",
      PROCTOR_FAST_SLOTS: "3",
      PROCTOR_E2E_SLOTS: "off",
      PROCTOR_CAS_VERIFY: "0",
      PROCTOR_RTS: "0",
      PROCTOR_TEE: "1",
      PROCTOR_PGLITE_SNAP: "on",
      PROCTOR_REMOTE_REPOS: "a, b",
    }),
  ).toMatchObject({
    PROCTOR_SLOTS: "auto",
    PROCTOR_HEAVY_SLOTS: 0,
    PROCTOR_FAST_SLOTS: 3,
    PROCTOR_E2E_SLOTS: 0,
    PROCTOR_CAS_VERIFY: 0,
    PROCTOR_RTS: false,
    PROCTOR_TEE: true,
    PROCTOR_PGLITE_SNAP: true,
    PROCTOR_REMOTE_REPOS: ["a", "b"],
  });
});

test("a value a setting does not take throws, naming every such setting", () => {
  expect(() => configOf({ PROCTOR_LANE: "medium", PROCTOR_E2E_SLOTS: "many", PROCTOR_CAS_VERIFY: "often" })).toThrow(
    [
      'PROCTOR_LANE must be fast or heavy, not "medium"',
      'PROCTOR_E2E_SLOTS must be off or a whole number, not "many"',
      'PROCTOR_CAS_VERIFY must be a whole number, not "often"',
    ].join("\n"),
  );
});
