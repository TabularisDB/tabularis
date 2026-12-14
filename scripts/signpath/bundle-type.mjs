import {readFileSync, writeFileSync} from 'node:fs';

// Match the fixed-width marker used by tauri-bundler's patch_binary. Bundling
// after Authenticode signing must leave these bytes intact.
const [operation, path] = process.argv.slice(2);
const marker = {msi: 'MSI', nsis: 'NSS', 'prepare-nsis': 'UNK'}[operation];
if (!marker) throw new Error('Expected msi, nsis or prepare-nsis');
const bytes = readFileSync(path);
const expected = Buffer.from(`__TAURI_BUNDLE_TYPE_VAR_${marker}`);
const index = bytes.indexOf(expected);
if (index < 0 || bytes.lastIndexOf(expected) !== index) {
    throw new Error(`Expected one ${marker} updater marker in ${path}`);
}
if (operation === 'prepare-nsis') {
    bytes.write('__TAURI_BUNDLE_TYPE_VAR_NSS', index, expected.length, 'ascii');
    writeFileSync(path, bytes);
}
