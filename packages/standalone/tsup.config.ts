import { defineConfig } from 'tsup';

// One file with everything inside, so the container needs no node_modules.
// `node:sqlite` exists only under its full name, so the prefix must stay.
export default defineConfig({ noExternal: [/.*/], removeNodeProtocol: false });
