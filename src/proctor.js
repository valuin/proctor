#!/usr/bin/env node
// The proctor command: `proctor <subcommand>`, run by src/cli.ts.
//
// Node strips the types from every .ts file it loads, which costs each process about 25 ms
// before it does anything. Its compile cache keeps the stripped output, but only for files
// loaded after it is on, so this entry is plain JS: it turns the cache on, then loads the
// CLI. It also names the cache's folder in the environment, so the node processes proctor
// starts (the sweeper, the warm reaper, a remote program) start from the cache too.
import module from "node:module";

const { directory } = module.enableCompileCache();
if (directory) process.env.NODE_COMPILE_CACHE ??= directory;
await import("./cli.ts");
