// Empties dist/ before a build, so files that were moved or deleted do not stay in it.
import { rmSync } from 'node:fs';

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true });
