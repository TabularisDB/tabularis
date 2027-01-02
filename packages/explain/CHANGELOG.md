# Changelog

## [0.5.0](https://github.com/TabularisDB/tabularis/compare/explain-v0.4.0...explain-v0.5.0) (2027-01-02)


### Features

* **explain:** find plan nodes by operator, relation or index ([#1933](https://github.com/TabularisDB/tabularis/issues/1933)) ([332a2f7](https://github.com/TabularisDB/tabularis/commit/332a2f7f7c48e80b6c69b1f06173301c3e7a4ba8))


### Bug Fixes

* **explain:** cancel the graph's fit-view timer when it unmounts ([7ffaba8](https://github.com/TabularisDB/tabularis/commit/7ffaba8311c10b4b0368aa6c0dfaafffea208246))
* **explain:** cancel the graph's fit-view timer when it unmounts ([97dce42](https://github.com/TabularisDB/tabularis/commit/97dce4217153e14a5c7163b531a07c38307a2e3d))
* **explain:** count MySQL and MariaDB loops once in Visual Explain times ([#1922](https://github.com/TabularisDB/tabularis/issues/1922)) ([4134f72](https://github.com/TabularisDB/tabularis/commit/4134f72f18c85e559b8e6ebf05fbf779d19885b0))
* **explain:** ignore React Flow's late onInit after the graph unmounts ([#2203](https://github.com/TabularisDB/tabularis/issues/2203)) ([0a9a1ef](https://github.com/TabularisDB/tabularis/commit/0a9a1efa91e275019dbec7346fa42172fabfcde9))
* **explain:** restore Visual Explain colours and keep them readable in every theme ([#1920](https://github.com/TabularisDB/tabularis/issues/1920)) ([a73d4db](https://github.com/TabularisDB/tabularis/commit/a73d4dbfb6afd795839310874acb8024cb8449a3))

## [0.4.0](https://github.com/TabularisDB/tabularis/compare/explain-v0.3.1...explain-v0.4.0) (2026-12-18)


### Features

* **explain:** copy selected node details to clipboard ([#1400](https://github.com/TabularisDB/tabularis/issues/1400)) ([#1424](https://github.com/TabularisDB/tabularis/issues/1424)) ([ececaea](https://github.com/TabularisDB/tabularis/commit/ececaeacc2a1453c77be8dee6adf68ac63ce43a0))
* **explain:** find plan nodes by operator, relation or index ([#1933](https://github.com/TabularisDB/tabularis/issues/1933)) ([332a2f7](https://github.com/TabularisDB/tabularis/commit/332a2f7f7c48e80b6c69b1f06173301c3e7a4ba8))


### Bug Fixes

* **connections:** use shared outside-click handling for environment menu ([ad810a1](https://github.com/TabularisDB/tabularis/commit/ad810a107b524ef685ff5e6eb4ded60dfa2447f1))
* **editor:** integrate Vim mode and preserve notebook content height ([efe3205](https://github.com/TabularisDB/tabularis/commit/efe3205ccca21873b428cc3b98a4a5a84e9e223e))
* **explain:** cancel the graph's fit-view timer when it unmounts ([7ffaba8](https://github.com/TabularisDB/tabularis/commit/7ffaba8311c10b4b0368aa6c0dfaafffea208246))
* **explain:** cancel the graph's fit-view timer when it unmounts ([97dce42](https://github.com/TabularisDB/tabularis/commit/97dce4217153e14a5c7163b531a07c38307a2e3d))
* **explain:** count MySQL and MariaDB loops once in Visual Explain times ([#1922](https://github.com/TabularisDB/tabularis/issues/1922)) ([4134f72](https://github.com/TabularisDB/tabularis/commit/4134f72f18c85e559b8e6ebf05fbf779d19885b0))
* **explain:** parse never-executed nodes and Buffers in Postgres text plans ([#1548](https://github.com/TabularisDB/tabularis/issues/1548)) ([e9b401b](https://github.com/TabularisDB/tabularis/commit/e9b401b1bba45c81330fa1e7161157d59b197e5c))
* **explain:** restore Visual Explain colours and keep them readable in every theme ([#1920](https://github.com/TabularisDB/tabularis/issues/1920)) ([a73d4db](https://github.com/TabularisDB/tabularis/commit/a73d4dbfb6afd795839310874acb8024cb8449a3))

## [0.3.1](https://github.com/TabularisDB/tabularis/compare/explain-v0.3.0...explain-v0.3.1) (2026-11-14)


### Bug Fixes

* **explain:** parse never-executed nodes and Buffers in Postgres text plans ([#1548](https://github.com/TabularisDB/tabularis/issues/1548)) ([e9b401b](https://github.com/TabularisDB/tabularis/commit/e9b401b1bba45c81330fa1e7161157d59b197e5c))

## [0.3.0](https://github.com/TabularisDB/tabularis/compare/explain-v0.2.0...explain-v0.3.0) (2026-11-13)


### Features

* **explain:** add a Loops column, open the plan in its own window and reorder table columns ([#1368](https://github.com/TabularisDB/tabularis/issues/1368)) ([1590b32](https://github.com/TabularisDB/tabularis/commit/1590b323deea9cbfbd81cf6e537f0fbcc528aef5))
* **explain:** copy selected node details to clipboard ([#1400](https://github.com/TabularisDB/tabularis/issues/1400)) ([#1424](https://github.com/TabularisDB/tabularis/issues/1424)) ([ececaea](https://github.com/TabularisDB/tabularis/commit/ececaeacc2a1453c77be8dee6adf68ac63ce43a0))
* **explain:** export complete EXPLAIN table as CSV ([#1163](https://github.com/TabularisDB/tabularis/issues/1163)) ([#1184](https://github.com/TabularisDB/tabularis/issues/1184)) ([14888af](https://github.com/TabularisDB/tabularis/commit/14888afb4ecfffbc41abcfba6f9ba0b24031b386))
* **explain:** numeric cost and gap columns in the EXPLAIN CSV export ([#1237](https://github.com/TabularisDB/tabularis/issues/1237)) ([5caeaf7](https://github.com/TabularisDB/tabularis/commit/5caeaf7a2ed829fda95bf4f2d68696cbd1e9b1a0))
* **explain:** save plan snapshots and compare against a baseline ([#1431](https://github.com/TabularisDB/tabularis/issues/1431)) ([fc82c8c](https://github.com/TabularisDB/tabularis/commit/fc82c8c2bf2d9eeb3b40046eef4ef1b4567933d2))
* **explain:** show a Loops column in the EXPLAIN table view ([#1367](https://github.com/TabularisDB/tabularis/issues/1367)) ([aeee15a](https://github.com/TabularisDB/tabularis/commit/aeee15ac58e4147a957f6fa75e011d499e947f88))
* **plugins:** sandbox plugin UI extensions and EXPLAIN parsers in CSP-restricted iframes ([a17be51](https://github.com/TabularisDB/tabularis/commit/a17be51ff38ff7c6f8c88a4ce2a8f1416cb04bdd))


### Bug Fixes

* pass sandbox plugin CI checks ([6cc89d8](https://github.com/TabularisDB/tabularis/commit/6cc89d830227342ca732a7d80f5c73856c4e2983))
