import {copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

/** Stage the verified WinGet NSIS build under its public download name. */
export function stageWingetInstaller(tag, root = process.cwd()) {
    if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
        throw new Error('Expected a stable release tag, for example v0.27.0');
    }
    const version = tag.slice(1);
    const source = join(root, 'signed-installers', `tabularis_${version}_x64-setup.exe`);
    const asset = `tabularis_${version}_winget_x64-setup.exe`;
    copyFileSync(source, join(root, 'signpath-results', asset));
    return asset;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    stageWingetInstaller(process.argv[2]);
}
