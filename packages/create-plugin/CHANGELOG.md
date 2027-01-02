# Changelog

## [0.6.0](https://github.com/TabularisDB/tabularis/compare/create-plugin-v0.5.1...create-plugin-v0.6.0) (2027-01-02)


### Features

* **create-plugin:** accept `[` as an identifier quote ([#2206](https://github.com/TabularisDB/tabularis/issues/2206)) ([4ce6f61](https://github.com/TabularisDB/tabularis/commit/4ce6f61a05cd901bc16921fdb147608d24705dcf))


### Bug Fixes

* **notebooks:** preserve scalar syntax in fenced code blocks on HTML export ([#1558](https://github.com/TabularisDB/tabularis/issues/1558)) ([e2e8890](https://github.com/TabularisDB/tabularis/commit/e2e88908327355a1dee694486c6a997bdb55a481))
* **themes:** point theme schema $id at its current location ([#1955](https://github.com/TabularisDB/tabularis/issues/1955)) ([c298b2e](https://github.com/TabularisDB/tabularis/commit/c298b2e71ba00648aa682864ec05dcb7c24609ff))

## [0.5.1](https://github.com/TabularisDB/tabularis/compare/create-plugin-v0.5.0...create-plugin-v0.5.1) (2026-12-18)


### Bug Fixes

* **connections:** use shared outside-click handling for environment menu ([ad810a1](https://github.com/TabularisDB/tabularis/commit/ad810a107b524ef685ff5e6eb4ded60dfa2447f1))
* **editor:** integrate Vim mode and preserve notebook content height ([efe3205](https://github.com/TabularisDB/tabularis/commit/efe3205ccca21873b428cc3b98a4a5a84e9e223e))
* **notebooks:** preserve scalar syntax in fenced code blocks on HTML export ([#1558](https://github.com/TabularisDB/tabularis/issues/1558)) ([e2e8890](https://github.com/TabularisDB/tabularis/commit/e2e88908327355a1dee694486c6a997bdb55a481))
* **themes:** point theme schema $id at its current location ([#1955](https://github.com/TabularisDB/tabularis/issues/1955)) ([c298b2e](https://github.com/TabularisDB/tabularis/commit/c298b2e71ba00648aa682864ec05dcb7c24609ff))
* **themes:** precompile validators for the desktop CSP ([#1627](https://github.com/TabularisDB/tabularis/issues/1627)) ([393000f](https://github.com/TabularisDB/tabularis/commit/393000fba8f04e281e16b1856eefcc1fd48515a3))

## [0.5.0](https://github.com/TabularisDB/tabularis/compare/create-plugin-v0.4.2...create-plugin-v0.5.0) (2026-11-13)


### Features

* **plugins:** sandbox plugin UI extensions and EXPLAIN parsers in CSP-restricted iframes ([a17be51](https://github.com/TabularisDB/tabularis/commit/a17be51ff38ff7c6f8c88a4ce2a8f1416cb04bdd))
* **web:** add authenticated browser-hosted Tabularis UI ([833613d](https://github.com/TabularisDB/tabularis/commit/833613dfa9ec65f1705cbd377069f4493dafdffa))


### Bug Fixes

* address sandbox plugin compatibility feedback ([ea41be7](https://github.com/TabularisDB/tabularis/commit/ea41be7dd38d7370b5813a6370c79b8390e65dd9))
* **ci:** format, refresh web inventory, move sandbox protocol into desktop transport, fix create-plugin smoke ([f10efe8](https://github.com/TabularisDB/tabularis/commit/f10efe8c6d34bd6bf727436762d0137f40c47178))
* **create-plugin:** add a create-plugin bin so npm and pnpm create work ([#1270](https://github.com/TabularisDB/tabularis/issues/1270)) ([fe1bab5](https://github.com/TabularisDB/tabularis/commit/fe1bab5f36923e00276bd6c4954e02de74e68dcd))
* **create-plugin:** build darwin-arm64 on macos-latest in the release template ([#1269](https://github.com/TabularisDB/tabularis/issues/1269)) ([377dee9](https://github.com/TabularisDB/tabularis/commit/377dee9511ada4dff9ba437121711bd9852ec6df))
* **create-plugin:** resolve shared aliases from web UI package ([5bbe34c](https://github.com/TabularisDB/tabularis/commit/5bbe34cbb319bea907774e8a7b6ed26cb0f93fb6))
* **create-plugin:** run the Windows justfile recipes as PowerShell scripts ([#1190](https://github.com/TabularisDB/tabularis/issues/1190)) ([355595c](https://github.com/TabularisDB/tabularis/commit/355595c840ace9023976546c64090a9f2ce3c54e))
* pass sandbox plugin CI checks ([6cc89d8](https://github.com/TabularisDB/tabularis/commit/6cc89d830227342ca732a7d80f5c73856c4e2983))
