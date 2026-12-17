import { expect, test } from "bun:test";

import { spawnJob } from "../src/job.ts";
import { type Keeper, keeperAlive } from "../src/tree.js";

test("a job whose slot cannot adopt its tree stops the tree before failing", async () => {
  let adopted: Keeper | undefined;
  const slot = {
    adopt(keeper: Keeper) {
      adopted = keeper;
      throw Object.assign(new Error("EBUSY: rename"), { code: "EBUSY" });
    },
  };
  await expect(spawnJob(["sleep", "30"], { env: process.env, slot })).rejects.toThrow("EBUSY");
  if (!adopted) throw new Error("adopt was not called");
  expect(keeperAlive(adopted)).toBe(false);
});
