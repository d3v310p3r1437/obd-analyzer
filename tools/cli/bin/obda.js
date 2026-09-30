#!/usr/bin/env node
// Runs the TypeScript sources directly via tsx (no build step in P0).
import { register } from "tsx/esm/api";

register();
await import("../src/main.ts");
