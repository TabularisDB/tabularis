import {readFileSync, writeFileSync, readdirSync} from 'fs';
import {resolve} from 'path';

// File paths
const paths = {
    package: resolve('package.json'),
    webUiPackage: resolve('packages/web-ui/package.json'),
    tauri: resolve('src-tauri/tauri.conf.json'),
    cargo: resolve('src-tauri/Cargo.toml'),
    appVersion: resolve('packages/web-ui/src/version.ts'),
    claudePluginManifest: resolve('agent-plugins/claude-code/.claude-plugin/plugin.json'),
    codexPluginManifest: resolve('agent-plugins/codex/.codex-plugin/plugin.json'),
};

// README.md at the root plus its translations in docs/translations (README.it.md, README.zh-CN.md, ...)
const readmeFiles = [
    resolve('README.md'),
    ...readdirSync(resolve('docs/translations'))
        .filter((name) => /^README\..+\.md$/.test(name))
        .map((name) => resolve('docs/translations', name)),
];

// 1. Read the new version from package.json (already updated by npm version)
const pkg = JSON.parse(readFileSync(paths.package, 'utf-8'));
const newVersion = pkg.version;

console.log(`🔄 Syncing version to ${newVersion}...`);

// Keep the shared UI package aligned with the application version.
const webUiPkg = JSON.parse(readFileSync(paths.webUiPackage, 'utf-8'));
webUiPkg.version = newVersion;
writeFileSync(paths.webUiPackage, `${JSON.stringify(webUiPkg, null, 2)}\n`);
console.log('✅ Updated packages/web-ui/package.json');

// 2. Update tauri.conf.json
const tauriConf = JSON.parse(readFileSync(paths.tauri, 'utf-8'));
tauriConf.version = newVersion;
// Also update the version in the package node if present
if (tauriConf.package) tauriConf.package.version = newVersion;
writeFileSync(paths.tauri, JSON.stringify(tauriConf, null, 2));
console.log('✅ Updated tauri.conf.json');

// 3. Update Cargo.toml
let cargo = readFileSync(paths.cargo, 'utf-8');
// Use a regex to replace only the version in the [package] block
cargo = cargo.replace(/^version = ".*"/m, `version = "${newVersion}"`);
writeFileSync(paths.cargo, cargo);
console.log('✅ Updated Cargo.toml');

// 4. Update packages/web-ui/src/version.ts
const versionContent = `export const APP_VERSION = '${newVersion}';\n`;
writeFileSync(paths.appVersion, versionContent);
console.log('✅ Updated packages/web-ui/src/version.ts');

// 4b. Keep host agent plugin manifests aligned with the application version.
for (const [label, manifestPath] of [
    ['agent-plugins/claude-code/.claude-plugin/plugin.json', paths.claudePluginManifest],
    ['agent-plugins/codex/.codex-plugin/plugin.json', paths.codexPluginManifest],
]) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    manifest.version = newVersion;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`✅ Updated ${label}`);
}

// 5. Update download links in every README (all languages)
for (const readmePath of readmeFiles) {
    let readme = readFileSync(readmePath, 'utf-8');

    readme = readme.replace(/releases\/download\/v.*?\//g, `releases/download/v${newVersion}/`);

    readme = readme.replace(/tabularis_\d+\.\d+\.\d+_/g, `tabularis_${newVersion}_`);

    // .rpm assets use dashes: tabularis-X.Y.Z-1.x86_64.rpm
    readme = readme.replace(/tabularis-\d+\.\d+\.\d+-/g, `tabularis-${newVersion}-`);

    writeFileSync(readmePath, readme);
    console.log(`✅ Updated ${readmePath.split('/').pop()}`);
}
