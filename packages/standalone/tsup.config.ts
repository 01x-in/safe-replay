import { defineConfig } from 'tsup';

// One file with everything inside, so the container needs no node_modules.
export default defineConfig({ noExternal: [/.*/] });
