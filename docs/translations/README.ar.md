<div dir="rtl" lang="ar">

<br />
<p align="center">
  <img src="../../.github/assets/banner-light.png#gh-light-mode-only" alt="Tabularis" width="100%">
  <img src="../../.github/assets/banner-dark.png#gh-dark-mode-only" alt="Tabularis" width="100%">
</p>

# Tabularis

Tabularis بيئة عمل SQL مفتوحة المصدر تدعم MySQL/MariaDB وSQLite وPostgreSQL، مع [أكثر من 30 مشغّلًا إضافيًا](https://tabularis.dev/plugins/drivers) عبر الإضافات. يتيح خادم MCP لوكلاء الذكاء الاصطناعي استكشاف المخططات وتنفيذ الاستعلامات. تتطلب عمليات الكتابة موافقة وفق الإعدادات الافتراضية.

<p align="center">
  <b><a href="https://tabularis.dev">الموقع</a></b> ·
  <b><a href="https://tabularis.dev/wiki">التوثيق</a></b> ·
  <b><a href="https://tabularis.dev/download">التنزيل</a></b> ·
  <b><a href="../../CHANGELOG.md">سجل التغييرات</a></b>
</p>

<br />

<p align="center">
  <img src="https://img.shields.io/github/release/TabularisDB/tabularis.svg?style=flat" alt="الإصدار" />
  <img src="https://img.shields.io/github/stars/TabularisDB/tabularis?style=flat" alt="نجوم GitHub" />
  <img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FTabularisDB%2Ftabularis%2Fdownload-stats%2Fdownloads.json&amp;style=flat" alt="التنزيلات" />
  <img src="https://github.com/TabularisDB/tabularis/workflows/Release/badge.svg" alt="حالة البناء والإصدار" />
  <a href="https://www.blacksmith.sh/?utm_source=tabularis&amp;utm_medium=referral&amp;utm_campaign=sponsor"><img src="https://img.shields.io/badge/CI_powered_by-Blacksmith-0B1015?style=flat" height="20" alt="التكامل المستمر بدعم من Blacksmith" /></a>
  <a href="https://discord.com/invite/K2hmhfHRSt"><img src="https://img.shields.io/discord/1502944695808950282?color=5865F2&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://gitster.dev/repo/TabularisDB/tabularis"><img src="https://gitster.dev/api/repositories/badge/cmlko1jr60005ne4yh7i7oy3e" alt="Gitster" /></a>
  <br />
  <a href="https://snapcraft.io/tabularis"><img src="https://img.shields.io/badge/snap-tabularis-blue?logo=snapcraft" alt="Snap Store" /></a>
  <a href="https://flatpark.org/apps/dev.tabularis.Tabularis/"><img src="https://img.shields.io/badge/flatpak-tabularis-4A90D9?logo=flatpak&logoColor=white" alt="Flatpak (Flatpark)" /></a>
  <a href="https://aur.archlinux.org/packages/tabularis-bin"><img src="https://img.shields.io/badge/AUR-tabularis--bin-1793D1?logo=archlinux&logoColor=white" alt="AUR" /></a>
  <a href="https://winstall.app/apps/Debba.Tabularis"><img src="https://img.shields.io/winget/v/Debba.Tabularis?label=WinGet&logo=windows&color=0078D4" alt="WinGet" /></a>
  <a href="https://www.tensorblock.co/mcp/servers/github-tabularisdb-tabularis-9ebf8200"><img src="https://mcp-index.tensorblock.co/v1/servers/github-tabularisdb-tabularis-9ebf8200/badge.svg" alt="Indexed on TensorBlock MCP Index" /></a>
</p>

<p align="center">
  <a href="https://vercel.com/open-source-program"><img alt="Vercel OSS Program" src="https://vercel.com/oss/program-badge-2026.svg" /></a>
</p>

<p align="center">
  <sub>
    <a href="../../README.md">English</a> ·
    <a href="./README.it.md">Italiano</a> ·
    <a href="./README.es.md">Español</a> ·
    <a href="./README.zh-CN.md">中文</a> ·
    <a href="./README.fr.md">Français</a> ·
    <a href="./README.de.md">Deutsch</a> ·
    <a href="./README.ja.md">日本語</a> ·
    <a href="./README.ru.md">Русский</a> ·
    <a href="./README.tl.md">Tagalog</a> ·
    <a href="./README.ko.md">한국어</a> ·
    <a href="./README.pt-BR.md">Português (Brasil)</a> ·
    <a href="./README.ar.md" lang="ar">العربية</a>
    <br />
    تتوفر واجهة التطبيق أيضًا بالصينية التقليدية والفيتنامية والإندونيسية.
  </sub>
</p>

> [!NOTE]
> هذه ترجمة عربية للدليل. يمكنك الرجوع إلى [النسخة الإنجليزية](../../README.md) للاطلاع على أحدث التغييرات.

<br />

<div align="center">
  <a href="https://tabularis.dev/overview?mtm_campaign=github-readme-overview-gif&mtm_source=github&mtm_medium=readme&mtm_content=readme-ar" title="شاهد الفيديو التعريفي بتطبيق Tabularis">
    <img src="https://raw.githubusercontent.com/TabularisDB/website/main/public/img/overview.gif" alt="عرض لتطبيق Tabularis يبيّن محرر استعلامات SQL وشبكة البيانات" />
  </a>
</div>

## التنزيل

<div dir="ltr">

```bash
winget install Debba.Tabularis    # Windows
brew install --cask tabularis     # macOS
sudo snap install tabularis       # Linux
```

</div>

أو نزّل برنامج التثبيت المناسب لنظامك مباشرة:

- **Windows:** [![Windows](https://img.shields.io/badge/Windows-Download-blue?logo=windows)](https://github.com/TabularisDB/tabularis/releases/download/v0.38.0/tabularis_0.38.0_x64-setup.exe)

- **macOS:** [![macOS (Apple Silicon)](https://img.shields.io/badge/macOS-Apple%20Silicon-black?logo=apple)](https://github.com/TabularisDB/tabularis/releases/download/v0.38.0/tabularis_0.38.0_aarch64.dmg) [![macOS (Intel)](https://img.shields.io/badge/macOS-Intel-black?logo=apple)](https://github.com/TabularisDB/tabularis/releases/download/v0.38.0/tabularis_0.38.0_x64.dmg)

- **Linux:** [![Linux AppImage](https://img.shields.io/badge/Linux-AppImage-green?logo=linux)](https://github.com/TabularisDB/tabularis/releases/download/v0.38.0/tabularis_0.38.0_amd64.AppImage) [![Linux .deb](https://img.shields.io/badge/Linux-.deb-orange?logo=debian)](https://github.com/TabularisDB/tabularis/releases/download/v0.38.0/tabularis_0.38.0_amd64.deb) [![Linux .rpm](https://img.shields.io/badge/Linux-.rpm-red?logo=redhat)](https://github.com/TabularisDB/tabularis/releases/download/v0.38.0/tabularis-0.38.0-1.x86_64.rpm)

تتوفر واجهة التطبيق بالإنجليزية والإيطالية والإسبانية والصينية المبسطة والصينية التقليدية والفرنسية والألمانية واليابانية والروسية والكورية والتاغالوغية والبرتغالية البرازيلية والفيتنامية والعربية والإندونيسية.

> [!TIP]
> **Discord:** انضم إلى [خادم Discord](https://discord.com/invite/K2hmhfHRSt) للتواصل مع القائمين على المشروع ومشاركة ملاحظاتك وطلب المساعدة من المجتمع.

## المحتويات

- [لماذا Tabularis؟](#لماذا-tabularis)
  - [قواعد البيانات المدعومة](#قواعد-البيانات-المدعومة)
- [التثبيت](#التثبيت)
  - [Windows](#windows)
  - [macOS](#macos)
  - [Linux (Snap)](#linux-snap)
  - [Linux (Flatpak)](#linux-flatpak)
  - [Linux (AppImage)](#linux-appimage)
  - [Arch Linux (AUR)](#arch-linux-aur)
  - [Solus Linux (eopkg)](#solus-linux-eopkg)
- [التحديثات](#التحديثات)
- [Discord](#discord)
- [سجل التغييرات](#سجل-التغييرات)
- [الميزات](#الميزات)
  - [إدارة الاتصالات](#إدارة-الاتصالات)
  - [مستكشف قواعد البيانات](#مستكشف-قواعد-البيانات)
  - [محرر SQL](#محرر-sql)
  - [دفاتر SQL](#دفاتر-sql)
  - [اختصارات لوحة المفاتيح](#اختصارات-لوحة-المفاتيح)
  - [منشئ الاستعلامات المرئي](#منشئ-الاستعلامات-المرئي)
  - [العرض المرئي لخطط التنفيذ](#العرض-المرئي-لخطط-التنفيذ)
  - [شبكة البيانات](#شبكة-البيانات)
  - [نظام الإضافات](#نظام-الإضافات)
  - [السجلات](#السجلات)
  - [تخزين الإعدادات](#تخزين-الإعدادات)
  - [ميزات الذكاء الاصطناعي الاختيارية](#ميزات-الذكاء-الاصطناعي-الاختيارية)
  - [ربط وكلاء الذكاء الاصطناعي بخادم MCP](#ربط-وكلاء-الذكاء-الاصطناعي-بخادم-mcp)
- [التقنيات المستخدمة](#التقنيات-المستخدمة)
- [التطوير](#التطوير)
- [خارطة الطريق](#خارطة-الطريق)
- [المساهمة](#المساهمة)
- [الرعاة والداعمون](#الرعاة-والداعمون)
- [كيف بدأ المشروع](#كيف-بدأ-المشروع)
- [الترخيص](#الترخيص)

## لماذا Tabularis؟

|                                                                    |          **tabularis**           |           DBeaver CE           |     TablePlus      |   Beekeeper Studio    |
| ------------------------------------------------------------------ | :------------------------------: | :----------------------------: | :----------------: | :-------------------: |
| الترخيص | Apache 2.0، مجاني | Apache 2.0، مجاني (نسخة Pro مدفوعة) | تجاري | GPLv3 (مع إصدارات مدفوعة) |
| دفاتر SQL تضم خلايا SQL وMarkdown ومتغيرات مشتركة ورسومًا بيانية | ✅ | ❌ | ❌ | ❌ |
| خادم MCP مدمج لوكلاء الذكاء الاصطناعي | ✅ | ❌ | ❌ | ❌ |
| إضافات **بأي لغة برمجة** (JSON-RPC عبر الإدخال والإخراج القياسيين) | ✅ | إضافات Java/Eclipse | إضافات JavaScript | ❌ |
| توليد SQL من النص باستخدام **نماذج محلية** (Ollama) | ✅ | مساعد ذكاء اصطناعي سحابي | ❌ | ❌ |
| عرض EXPLAIN بصريًا مع مخططات تفاعلية لخطط التنفيذ | ✅ | ✅ | ❌ | ❌ |
| مشغّلات قواعد البيانات المتاحة | MySQL/MariaDB, SQLite, PostgreSQL + [أكثر من 30 مشغّلًا إضافيًا](https://tabularis.dev/plugins/drivers) | أكثر من 100 | أكثر من 20 | نحو 10 |

> [!NOTE]
> تعكس المقارنة حالة الأدوات في يونيو 2026، وقد تكون خصائصها تغيّرت منذ ذلك الوقت. إذا كنت بحاجة إلى عشرات المشغّلات، فاستخدم DBeaver. يركّز Tabularis على إتقان العمل مع مجموعة أصغر من قواعد البيانات.

### قواعد البيانات المدعومة

يثبّت Tabularis إضافة PostgreSQL تلقائيًا وفق الإعدادات الافتراضية. يعرض [دليل المشغّلات](https://tabularis.dev/plugins/drivers) العدد الحالي للإضافات المتاحة للتثبيت. وفيما يلي بعض الأمثلة.

**المشغّلات المتاحة للتثبيت**

| قاعدة البيانات | الإضافة | قاعدة البيانات | الإضافة |
| ------------------------ | ----------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------- |
| Google BigQuery          | [tabularis-bigquery-plugin](https://github.com/TabularisDB/tabularis-bigquery-plugin)           | CockroachDB    | [tabularis-cockroachdb-plugin](https://github.com/TabularisDB/tabularis-cockroachdb-plugin)     |
| ClickHouse               | [tabularis-clickhouse-plugin](https://github.com/TabularisDB/tabularis-clickhouse-plugin)       | LibSQL / Turso | [tabularis-libsql-plugin](https://github.com/TabularisDB/tabularis-libsql-plugin)               |
| Cloudflare D1            | [tabularis_cloudflare_d1_plugin](https://github.com/josejorge/tabularis_cloudflare_d1_plugin)   | MongoDB        | [tabularis-mongodb-plugin](https://github.com/danielnuld/tabularis-mongodb-plugin)              |
| Cloudflare D1 (HTTP API) | [cloudflare-tabularis](https://github.com/GabrielMalava/cloudflare-tabularis)                   | MongoDB Atlas  | [tabularis-mongodb-plugin](https://github.com/TabularisDB/tabularis-mongodb-plugin)             |
| DM / Dameng              | [tabularis-dameng-plugin](https://github.com/haos666/tabularis-dameng-plugin)                   | Oracle         | [tabularis-oracle-plugin](https://github.com/TabularisDB/tabularis-oracle-plugin)               |
| DuckDB                   | [tabularis-duckdb-plugin](https://github.com/TabularisDB/tabularis-duckdb-plugin)               | Redis (Go)     | [tabularis-redis-plugin-go](https://github.com/gzamboni/tabularis-redis-plugin-go)              |
| DynamoDB                 | [tabularis-dynamodb-plugin](https://github.com/TabularisDB/tabularis-dynamodb-plugin)           | Redis (Rust)   | [tabularis-redis-plugin](https://github.com/nicholas-papachriston/tabularis-redis-plugin)       |
| Elasticsearch            | [tabularis-elasticsearch-plugin](https://github.com/TabularisDB/tabularis-elasticsearch-plugin) | SQL Server     | [tabularis-sqlserver-plugin](https://github.com/TabularisDB/tabularis-sqlserver-plugin)         |
| Firestore                | [firestore-tabularis](https://codeberg.org/NewtTheWolf/firestore-tabularis)                     | CSV Folder     | [tabularis-csv-plugin](https://github.com/TabularisDB/tabularis-csv-plugin)                     |
| IBM Db2                  | [tabularis-db2-plugin](https://github.com/TabularisDB/tabularis-db2-plugin)                     | Google Sheets  | [tabularis-google-sheets-plugin](https://github.com/TabularisDB/tabularis-google-sheets-plugin) |
| IBM Informix             | [tabularis-informix-plugin](https://github.com/danielnuld/tabularis-informix-plugin)            | HackerNews     | [tabularis-hackernews-plugin](https://github.com/TabularisDB/tabularis-hackernews-plugin)       |
| Cassandra / ScyllaDB     | [tabularis-cassandra-plugin](https://github.com/TabularisDB/tabularis-cassandra-plugin)         | Harper         | [tabularis-harper-plugin](https://github.com/HarperFast/tabularis-harper-plugin)                |
| PostgreSQL               | [tabularis-postgresql-plugin](https://github.com/TabularisDB/tabularis-postgresql-plugin)       | Trino          | [tabularis-trino-plugin](https://github.com/TabularisDB/tabularis-trino-plugin)                 |
| Meilisearch              | [meilisearch-tabularis](https://github.com/NewtTheWolf/meilisearch-tabularis)                   | OpenSearch     | [tabularis-opensearch-plugin-go](https://github.com/Xrondev/tabularis-opensearch-plugin-go)     |
| SurrealDB                | [tabularis-surrealdb-plugin](https://github.com/TabularisDB/tabularis-surrealdb-plugin)         | Firebird       | [tabularis-firebird-plugin](https://github.com/TabularisDB/tabularis-firebird-plugin)           |

**المشغّلات المدرجة في لوحة المكافآت**

| الحالة | قواعد البيانات |
| ----------- | ---------------------------------------------------------------------------- |
| قيد التطوير | InfluxDB |
| قريبًا | Snowflake |
| حُدّد نطاق العمل | TiDB |
| مفتوح للمساهمين | Etcd، SQL Anywhere |

> [!NOTE]
> يمكنك تثبيت **المشغّلات المتاحة** من [سجل الإضافات](https://tabularis.dev/plugins). وتجد طلبات المشغّلات في [لوحة المكافآت](https://tabularis.dev/plugins/bounties)، حيث يمكنك تولّي تطوير مشغّل أو تمويله أو [طلب دعم قاعدة بيانات](https://github.com/TabularisDB/tabularis/discussions).

ينشر Tabularium أيضًا [سبعة مظاهر](https://tabularis.dev/plugins/themes)، وإضافة [Neon](https://registry.tabularis.dev/plugins/neon) لإدارة قواعد البيانات السحابية، ومساعد الذكاء الاصطناعي [Google Gemini](https://registry.tabularis.dev/plugins/gemini).

## التثبيت

### Windows

**التثبيت باستخدام WinGet (موصى به)**

<div dir="ltr">

```bash
winget install Debba.Tabularis
```

</div>

**التنزيل المباشر**

نزّل برنامج التثبيت من [صفحة الإصدارات](https://github.com/TabularisDB/tabularis/releases)، ثم شغّل الملف التالي:

<div dir="ltr">

```
tabularis_x.x.x_x64-setup.exe
```

</div>

اتبع التعليمات الظاهرة على الشاشة لإكمال التثبيت.

### macOS

**التثبيت باستخدام Homebrew (موصى به)**

<div dir="ltr">

```bash
brew install --cask tabularis
```

</div>

[![Homebrew](https://img.shields.io/badge/Homebrew-Repository-orange?logo=homebrew)](https://github.com/debba/homebrew-tabularis)

**التنزيل المباشر**

بدءًا من الإصدار **v0.13.1**، تحمل حزم التطبيق توقيعًا رقميًا وتوثيقًا من Apple، ويمكن فتحها مباشرة.

<details>
<summary>ملاحظات حول الإصدارات السابقة للإصدار v0.13.1</summary>

<br />

تنطبق الملاحظات التالية على **الإصدارات الأقدم من v0.13.1** عند تنزيلها مباشرة:

- امنح تطبيق Tabularis إذن تسهيلات الاستخدام من إعدادات «الخصوصية والأمان». عند الترقية، إذا كان التطبيق مدرجًا بالفعل في قائمة التطبيقات المسموح بها، فأزله يدويًا أولًا حتى تتمكن من منح الإذن للإصدار الجديد.
- قد تحتاج بعد نسخ التطبيق إلى مجلد التطبيقات إلى تنفيذ `xattr -c /Applications/tabularis.app`.

</details>

### Linux (Snap)

<div dir="ltr">

```bash
sudo snap install tabularis
sudo snap connect tabularis:password-manager-service   # السماح بالوصول إلى مخزن بيانات الاعتماد
```

</div>

> [!IMPORTANT]
> لا يربط متجر Snap واجهة `password-manager-service` تلقائيًا حتى الآن. إذا لم تُربط هذه الواجهة، يفشل حفظ الاتصال وتظهر رسالة الخطأ `Platform secure storage failure`.

[![Snap Store](https://img.shields.io/badge/snap-tabularis-blue?logo=snapcraft)](https://snapcraft.io/tabularis)

### Linux (Flatpak)

<div dir="ltr">

```bash
flatpak remote-add --if-not-exists flatpark https://dl.flatpark.org/flatpark.flatpakrepo
flatpak install flatpark dev.tabularis.Tabularis
```

</div>

[![Flatpak (Flatpark)](https://img.shields.io/badge/flatpak-tabularis-4A90D9?logo=flatpak&logoColor=white)](https://flatpark.org/apps/dev.tabularis.Tabularis/)

### Linux (AppImage)

نزّل ملف `.AppImage` من [صفحة الإصدارات](https://github.com/TabularisDB/tabularis/releases)، ثم امنحه صلاحية التنفيذ وشغّله:

<div dir="ltr">

```bash
chmod +x tabularis_x.x.x_amd64.AppImage
./tabularis_x.x.x_amd64.AppImage
```

</div>

### Arch Linux (AUR)

<div dir="ltr">

```bash
yay -S tabularis-bin
```

</div>

### Solus Linux (eopkg)

<div dir="ltr">

```bash
sudo eopkg it tabularis
```

</div>

## التحديثات

يتحقق Tabularis من وجود تحديثات تلقائيًا عند بدء التشغيل ويُشعرك بتوفر إصدار جديد. ويمكنك أيضًا تنزيل أحدث إصدار مباشرة من [صفحة الإصدارات](https://github.com/TabularisDB/tabularis/releases).

## Discord

انضم إلى [خادم Discord](https://discord.com/invite/K2hmhfHRSt) للتحدث مع القائمين على المشروع، أو مشاركة ملاحظاتك، أو اقتراح ميزات، أو طلب مساعدة المجتمع.

## سجل التغييرات

تجد تفاصيل كل إصدار في [سجل التغييرات](../../CHANGELOG.md).

## الميزات

### إدارة الاتصالات

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/connections)</sub>

- اتصل بقواعد **MySQL/MariaDB** و**PostgreSQL** (مع دعم مخططات متعددة) و**SQLite**. يمكنك اختيار عدة قواعد بيانات لكل اتصال.
- احفظ ملفات تعريف الاتصالات وأدرها وأنشئ نسخًا منها. ويمكنك حفظ كلمات المرور بأمان في **مخزن مفاتيح النظام**.
- أنشئ **أنفاق SSH** مع كشف جاهزية النفق تلقائيًا.
- **مظهر كل اتصال:** اختر لونًا وأيقونة لكل اتصال محفوظ، سواء من مجموعة [Lucide](https://lucide.dev/icons/) أو من الرموز التعبيرية أو من صورة تختارها.

### مستكشف قواعد البيانات

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/schema-management)</sub>

- **العرض الشجري:** استعرض الجداول والأعمدة والمفاتيح والفهارس وطرق العرض والبرامج المخزنة، وعدّلها مباشرة من الشريط الجانبي.
- **مخطط الكيانات والعلاقات (ER):** استكشف العلاقات تفاعليًا بالتكبير والتحريك وتغيير التخطيط، وأنشئ مخططًا للجداول التي تختارها فقط.
- **القائمة السياقية:** اعرض البيانات، واحسب عدد الصفوف، وعدّل المخطط، وانسخ الجداول أو احذفها.
- **تصدير SQL واستيراده:** صدّر قواعد البيانات واستعدها من الواجهة نفسها.
- **تصدير جدول واستيراده:** احفظ بنية جدول وصفوفه في ملف SQL، ثم استورده إلى أي اتصال يستخدم المشغّل نفسه من الشريط الجانبي أو لوحة الأوامر.

### محرر SQL

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/editor)</sub>

- يدعم **محرر Monaco** تلوين الصياغة والإكمال التلقائي. لكل علامة تبويب اتصال مستقل، ويمكنك العمل في **عرض منقسم** قابل لتغيير الحجم.
- **تنفيذ عدة عبارات:** نفّذ جميع الاستعلامات أو النص المحدد أو استعلامات تختارها. تظهر النتائج في علامات تبويب منفصلة، لكل منها صفحاتها الخاصة.
- **تقسيم الاستعلامات:** يتعرف المحرر على حدود الإجراءات والدوال المخزنة والكتل المحددة بعلامات `$$`.
- **ملفات SQL:** افتح ملفات `.sql` و`.psql` و`.pgsql` وعدّلها واحفظها في علامات تبويب المحرر دون تنفيذها.
- استخدم **الاستعلامات المحفوظة** واستدعِ **مساعد الذكاء الاصطناعي** مباشرة من داخل المحرر.

### دفاتر SQL

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/notebooks)</sub>

- **خلايا متعددة:** اجمع خلايا SQL وMarkdown في مستند واحد، واعرض النتائج في موضعها على هيئة جداول أو مخططات عمودية أو خطية أو دائرية.
- **متغيرات بين الخلايا:** استخدم نتيجة خلية كاملة كجدول عبر `{{cell_N}}`، الذي يتحول عند التنفيذ إلى تعبير جدولي مشترك (CTE). ويمكنك أيضًا استخدام المعاملات العامة بصيغة `@paramName`.
- **معاملات ذات أنواع محددة:** تُدرج قيمة المعامل افتراضيًا في SQL كما كُتبت. ويمكنك تحديد نوعها: نص أو عدد أو قيمة منطقية أو تاريخ أو قائمة خيارات. عندئذ تُرسل القيم بوصفها قيم SQL. عدّلها كمسودة ثم اعتمدها معًا بزر **تطبيق**. تتوفر هذه الميزة مع PostgreSQL وMySQL/MariaDB وSQLite.
- **تنفيذ الكل:** شغّل الخلايا بالتتابع، مع خيار التوقف عند حدوث خطأ وتلخيص النتائج عند الانتهاء.
- **الحفظ والتصدير:** تُحفظ الدفاتر تلقائيًا بصيغة `.tabularis-notebook`، ويمكن تصديرها بصيغ HTML وCSV وJSON.
- تنقّل عبر لوحة المحتويات، وغيّر ترتيب الخلايا بالسحب والإفلات، وولّد أسماءها باستخدام الذكاء الاصطناعي.

### اختصارات لوحة المفاتيح

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/keyboard-shortcuts)</sub>

- **اختصارات مدمجة** للتنقل والتحرير والعمل في شبكة البيانات، تراعي نظام التشغيل (`Cmd` على macOS و`Ctrl` على Windows وLinux).
- **تخصيص الاختصارات:** أعد تعيين أي اختصار غير مقفل من **الإعدادات ← اختصارات لوحة المفاتيح**. تُحفظ اختياراتك في `keybindings.json`.
- اضغط مطولًا على `Ctrl+Shift` في الشريط الجانبي لتظهر شارات مرقّمة من 1 إلى 9 تتيح التبديل الفوري بين الاتصالات.

### منشئ الاستعلامات المرئي

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/visual-query-builder)</sub>

- **السحب والإفلات:** أنشئ الاستعلامات بصريًا باستخدام ReactFlow.
- **الربط المرئي:** صِل الجداول لإنشاء العلاقات بينها.
- **منطق الاستعلام:** استخدم شروط `WHERE` و`HAVING`، ودوال التجميع مثل `COUNT` و`SUM` و`AVG`، والفرز والحد الأقصى للنتائج.
- **توليد SQL فورًا:** اعرض نص الاستعلام أثناء بنائه.

### العرض المرئي لخطط التنفيذ

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/visual-explain)</sub>

- **مخططات تفاعلية:** استكشف خطة التنفيذ بالتنقل بين عُقدها.
- **طرق عرض متعددة:** تنقّل بين القياسات الدقيقة لكل عقدة والمخرجات الأصلية لقاعدة البيانات والتحليل الاختياري بالذكاء الاصطناعي.
- **دعم قواعد متعددة:** يستخدم التطبيق أفضل صيغة `EXPLAIN` متاحة لكل مشغّل من مشغّلات PostgreSQL وMySQL/MariaDB وSQLite.
- **تحسين الاستعلامات:** تعرّف من المحرر على عمليات المسح المكلفة والفجوات في تقديرات الكلفة وسلوك الربط والخيارات التي يتخذها مُحسِّن الاستعلامات.

### شبكة البيانات

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/data-grid)</sub>

- **التحرير المباشر والجماعي:** عدّل الخلايا واعتمد عدة تغييرات دفعة واحدة. ويمكنك إضافة الصفوف وحذفها وتحديد أكثر من صف.
- **التصدير:** احفظ النتائج بصيغة CSV أو JSON أو NDJSON أو Markdown أو HTML أو Excel (`.xlsx`)، أو انسخ الصفوف المحددة إلى الحافظة. تتسع ورقة Excel لما يصل إلى 1,048,575 صف بيانات تحت رأس الجدول. تُوزّع النتائج الأطول على أوراق إضافية يُكرَّر فيها الرأس.
- **خلايا JSON وJSONB:** اعرض القيم مع تلوين الصياغة في الشبكة وافتحها في محرر مستقل يدعم العرض الشجري ومحرر Monaco والنص الخام.
- **البيانات المكانية:** دعم أولي لنوع `GEOMETRY` في MySQL.

### نظام الإضافات

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/plugins)</sub>

يمكن **توسيع Tabularis بإضافات خارجية**. كل إضافة برنامج تنفيذي مستقل يتواصل مع التطبيق باستخدام **JSON-RPC 2.0 عبر الإدخال والإخراج القياسيين**، ويمكن كتابتها بأي لغة برمجة.

- **تثبيت الإضافات:** تصفّح مشغّلات المجتمع وثبّتها من **الإعدادات ← الإضافات المتاحة**. يسري التغيير فورًا دون إعادة التشغيل.
- **إدارة المشغّلات:** اعرض جميع المشغّلات المسجّلة، المدمجة والمضافة، من **الإعدادات ← المشغّلات المثبّتة**، وأزِل الإضافات بنقرة واحدة.
- **إضافة قاعدة بيانات:** ادعم DuckDB أو MongoDB أو غيرهما بكتابة إضافة أو تثبيتها.
- **سجل الإضافات:** تصفّح المشغّلات والمظاهر والتكاملات السحابية ومساعدي الذكاء الاصطناعي المنشورين في [سجل Tabularium](https://registry.tabularis.dev). يقرأ التطبيق أيضًا الإدخالات القديمة من [`plugins/registry.json`](../../plugins/registry.json).
- **دليل المطوّرين:** راجع [دليل الإضافات](../../plugins/PLUGIN_GUIDE.md) لبناء مشغّل خاص بك بأي لغة.
- **المظاهر التصريحية (قيد التطوير):** من **الإعدادات ← المظهر** يمكنك استيراد حزمة محلية عبر **استيراد مظهر ← حزمة محلية**، ومعاينة المظاهر واستيراد مظاهرك الشخصية أو مظاهر VS Code دون تفعيل إضافة تنفيذية. يشرح [دليل تأليف المظاهر](../../packages/create-plugin/THEMES.md) أداة `tabularis-theme` المستقلة وخطوات التعبئة وشروط الإصدار. لا تعني إتاحة هذه الميزة في نسخة التطوير أن بيئة التشغيل أو أدواتها طُرحت للاستخدام العام.

### السجلات

- تابع السجلات مباشرة من الإعدادات، وصفِّها حسب المستوى أو صدّرها إلى ملفات `.log`.
- يمكنك توسيع استعلامات SQL تلقائيًا وفحصها في السجلات.
- **التنقيح من سطر الأوامر:** شغّل `tabularis --debug` للحصول على سجل مفصّل منذ بدء التشغيل.

### تخزين الإعدادات

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/configuration)</sub>

تُحفظ ملفات تعريف الاتصالات والاستعلامات المحفوظة وإعدادات التطبيق (`config.json`) والمظاهر المخصصة وتفضيلات المحرر لكل اتصال في `~/.config/tabularis/` على Linux، أو `~/Library/Application Support/tabularis/` على macOS، أو `%APPDATA%\tabularis\` على Windows. يمكنك نقل المجلد من **الإعدادات ← التخزين** أو باستخدام متغير البيئة `TABULARIS_DATA_DIR`. اختر مثلًا مجلدًا على iCloud Drive أو Dropbox لمزامنة الاتصالات بين الأجهزة، بينما تظل الإضافات المثبتة محلية على كل جهاز. عند إعادة فتح الاتصال، يستعيد التطبيق علامات التبويب والاستعلامات. يوثّق الويكي بنية الملفات وكل خيارات `config.json`، بما فيها تخصيص نماذج الذكاء الاصطناعي.

<details>
<summary>كيف يعمل خيار «اتباع مظهر النظام» على Linux؟</summary>

<br />

على Linux، يقرأ خيار **اتباع مظهر النظام** التفضيل `org.freedesktop.appearance/color-scheme` من بوابة إعدادات سطح المكتب XDG ويتابع تغيّراته مباشرة، بما فيها التبديل إلى الوضع الداكن في GNOME عند استخدام مظهر Adwaita القياسي لـ GTK. يطبّق التطبيق المظهر الفاتح أو الداكن على إطار نافذة GTK وعلى عارض الويب. إذا أعادت البوابة القيمة `0` (لا تفضيل)، يختار التطبيق المظهر الفاتح، حتى إذا كان قد فرض المظهر الداكن من قبل. إذا تعذّر الوصول إلى البوابة أو أعادت قيمة غير مدعومة، يعتمد التطبيق مظهر النافذة الأصلي، ثم يستعين باستعلام الوسائط في المتصفح. تمنح صلاحيات النافذة الافتراضية الإذن `core:window:allow-set-theme` لتغيير المظهر الأصلي. أما على macOS وWindows فيعتمد التطبيق على إشعارات النظام بتغيّر المظهر. راجع [مواصفة البوابة](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Settings.html).

تُعيد أوامر القراءة من البوابة استخدام اتصال D-Bus واحد مخزّن مؤقتًا، بينما يستخدم مراقب التغييرات اتصالًا مستقلًا. عند فشل القراءة، يُستبعد الاتصال المخزّن ليتمكن الطلب التالي من إنشاء اتصال جديد. ولا تُخزَّن محاولات الاتصال الفاشلة. وتسري مهلة الأمر البالغة ثانيتين أيضًا على الطلبات المتزامنة التي تنتظر الاتصال المخزّن.

</details>

### ميزات الذكاء الاصطناعي الاختيارية

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/ai-assistant)</sub>

يمكنك تحويل النص إلى SQL وطلب شرح الاستعلامات باستخدام **OpenAI** أو **Anthropic** أو **MiniMax** أو **OpenRouter** أو **Requesty** أو **API Route** أو **Ollama**، الذي يشغّل نماذج محلية بخصوصية تامة ودون مفتاح API. ويمكن استخدام أي **واجهة متوافقة مع OpenAI** مثل Groq وPerplexity وAzure OpenAI وLocalAI. يجلب التطبيق قائمة النماذج من المزوّد ويحفظها مؤقتًا على جهازك، ويمكنك تعريف نماذج مخصصة لكل مزوّد.

لاستخدام [API Route](https://www.api-route.com)، افتح **الإعدادات ← الذكاء الاصطناعي**، وفعّل الميزة واختر **API Route**. احفظ مفتاح API Route، ثم حدّث قائمة النماذج واختر النموذج الافتراضي. ويمكنك بدلًا من ذلك ضبط متغير البيئة `API_ROUTE_API_KEY` لتطبيق سطح المكتب أو خادم الويب. يستخدم التكامل `https://global.api-route.com/v1/models` و`/chat/completions`، وتسري إعدادات الوكيل الخاصة بالمزوّد على النقطتين. يعتمد الوصول إلى النماذج وتكلفتها على حسابك في API Route، وتظل اختيارات المزوّدين السابقة محفوظة.

المزوّدون الحاليون **مدمجون في التطبيق** وتظل إعداداتهم متاحة دون اتصال. لتثبيت مزوّد إضافي مثل **Google Gemini**، افتح **الإعدادات ← الذكاء الاصطناعي** واختر **تثبيت واستخدام**. ويمكنك أيضًا إدارة الحزم الخارجية من مركز الإضافات. يستخدم جميع المزوّدين الذين يتطلبون مفتاح API بيئة تشغيل HTTP تصريحية مشتركة. عند الترقية تُحفظ بيانات الاعتماد والنماذج ونقاط الاتصال وإعدادات الوكيل، ويظل تسجيل الدخول بحساب ChatGPT مدمجًا.

لنشر مزوّد خاص بك، راجع [دليل حزم مساعدي الذكاء الاصطناعي](../../plugins/ai-assistants/README.md).

### ربط وكلاء الذكاء الاصطناعي بخادم MCP

<sub>[الدليل الكامل على tabularis.dev](https://tabularis.dev/wiki/mcp-server)</sub>

يضم Tabularis خادمًا مدمجًا لبروتوكول سياق النموذج **MCP** يتيح لوكلاء الذكاء الاصطناعي قراءة مخطط قاعدة البيانات وتنفيذ الاستعلامات مباشرة من واجهة المحادثة.

<div dir="ltr">

```bash
tabularis --mcp
```

</div>

**الإعداد بنقرة واحدة** متاح لـ Claude Desktop وClaude Code وCodex وGrok Build (Cursor) وDevin Desktop (Windsurf) وAntigravity. افتح **الإعدادات ← تكامل خادم MCP**، واختر **تثبيت الإعدادات** بجوار اسم العميل، ثم أعد تشغيل العميل. يشرح الويكي أيضًا طريقة الإعداد اليدوي.

تُنفّذ استعلامات القراءة افتراضيًا دون طلب تأكيد. تتطلب عمليات الكتابة وتغييرات المخطط والتعليمات غير المعروفة موافقة في Tabularis. ويمكن حظرها بتفعيل وضع القراءة فقط في MCP لكل الاتصالات أو لاتصال معيّن.

#### الأدوات المتاحة

بعد الاتصال، يستطيع الوكيل استخدام الأدوات التالية:

| الأداة | الوظيفة |
| ------------------ | --------------------------------------------------------- |
| `list_connections` | سرد جميع اتصالات قواعد البيانات المحفوظة |
| `list_databases` | سرد قواعد البيانات المتاحة ضمن اتصال معيّن |
| `list_tables` | سرد جداول الاتصال مع إمكانية تصفيتها حسب المخطط |
| `describe_table` | عرض مخطط الجدول كاملًا، بما فيه الأعمدة والفهارس والمفاتيح الأجنبية |
| `run_query`        | تنفيذ SQL وفق صلاحيات الاتصال وإعدادات MCP |

تقبل كل أداة المعامل الاختياري `output_format`. الصيغة الافتراضية هي JSON لتظل الاستجابات متوافقة مع العملاء الحاليين. ويمكن اختيار JSON أو [TOON](https://toonformat.dev/) كصيغة افتراضية من **الإعدادات ← تكامل خادم MCP**. إذا مرّرت `output_format` عند استدعاء الأداة فإنه يتقدّم على هذا التفضيل. تتميز TOON بصغر حجمها عند إرسال نتائج الاستعلامات الجدولية إلى نموذج لغوي كبير. ويظل MCP يستخدم JSON-RPC للنقل في الحالتين، ويتغيّر فقط النص داخل نتيجة الأداة.

#### أمثلة على الطلبات

> «اعرض جميع جداول قاعدة بيانات الإنتاج واشرح بنية جدول `orders`.»

> «اكتب ونفّذ استعلامًا يعرض العملاء العشرة الأعلى من حيث إجمالي قيمة طلباتهم هذا الشهر.»

> «تحقّق مما إذا كان جدول `users` يحتاج إلى فهارس إضافية.»

## التقنيات المستخدمة

| الطبقة | التقنيات |
| -------- | ------------------------------------- |
| الواجهة الأمامية | React 19، TypeScript، Tailwind CSS v4 |
| الواجهة الخلفية | Rust، Tauri v2، SQLx |

## التطوير

**إعداد بيئة التطوير**

<div dir="ltr">

```bash
pnpm install
pnpm tauri dev
```

</div>

**بناء التطبيق**

<div dir="ltr">

```bash
pnpm tauri build
```

</div>

## خارطة الطريق

- [x] [منصة سجل الإضافات: النشر باستخدام OAuth ومزامنة الإصدارات وإحصاءات التنزيل](https://github.com/TabularisDB/tabularis/issues/196)
- [x] [مشغّل SQL Server: خطة التنفيذ ودعوة للمساهمة](https://github.com/TabularisDB/tabularis/issues/150)
- [x] [تحميل عدة قواعد بيانات لكل اتصال](https://github.com/TabularisDB/tabularis/issues/47)
- [x] [لوحة الأوامر](https://github.com/TabularisDB/tabularis/issues/25)
- [x] [محرر وعارض JSON وJSONB](https://github.com/TabularisDB/tabularis/issues/24)
- [x] [تنسيق SQL وتكامله مع Prettier](https://github.com/TabularisDB/tabularis/issues/23)
- [x] [عرض تحليل خطة التنفيذ بصريًا](https://github.com/TabularisDB/tabularis/issues/22)
- [x] [نظام الإضافات](https://github.com/TabularisDB/tabularis/issues/19)
- [x] [سجل الاستعلامات](https://github.com/TabularisDB/tabularis/issues/18)
- [ ] [نظام تصميم الواجهة والهوية البصرية: دعوة للمساهمة](https://github.com/TabularisDB/tabularis/issues/195)
- [ ] [التحكم عن بُعد](https://github.com/TabularisDB/tabularis/issues/46)
- [ ] [أداة مقارنة البيانات وعرض الفروق](https://github.com/TabularisDB/tabularis/issues/21)
- [ ] [التعاون بين أعضاء الفريق](https://github.com/TabularisDB/tabularis/issues/20)
- [ ] [تحسين دعم SQLite](https://github.com/TabularisDB/tabularis/issues/17)
- [ ] [تحسين دعم PostgreSQL](https://github.com/TabularisDB/tabularis/issues/16)

## المساهمة

نرحّب بمساهمتك. راجع [إرشادات المساهمة](../../CONTRIBUTING.md)، ويمكنك البدء بأحد الخيارين التاليين:

- [المساهمة في نظام تصميم الواجهة والهوية البصرية](https://github.com/TabularisDB/tabularis/issues/195)
- كتابة إضافة مشغّل بأي لغة برمجة بالاستعانة بـ[دليل الإضافات](../../plugins/PLUGIN_GUIDE.md).

<!-- SPONSORS:START -->

## الرعاة والداعمون

- <a href="https://www.serversmtp.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/turbosmtp_compact.png" height="28" alt="turboSMTP" /></a> **[turboSMTP](https://www.serversmtp.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — خدمة احترافية لترحيل البريد عبر SMTP وإيصاله إلى صندوق الوارد بدلًا من مجلد البريد المزعج.
- <a href="https://www.kilo.ai/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/kilocode_compact.png" height="28" alt="Kilo Code" /></a> **[Kilo Code](https://www.kilo.ai/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — وكيل برمجة مفتوح المصدر يساعد على تطوير البرمجيات وإصدارها وتحسينها باستخدام أكثر من 500 نموذج.
- <a href="https://openai.com/codex/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/openai_compact.png" height="28" alt="OpenAI" /></a> **[OpenAI](https://openai.com/codex/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — تدعم Tabularis من خلال برنامج Codex for Open Source.
- <a href="https://claude.com/programs/startups?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/anthropic_compact.png" height="28" alt="Anthropic" /></a> **[Anthropic](https://claude.com/programs/startups?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — تدعم Tabularis من خلال برنامج Claude for Startups.
- <a href="https://neon.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/neon_compact.svg" height="28" alt="Neon" /></a> **[Neon](https://neon.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — خدمة Postgres مُدارة تدعم تفريع قواعد البيانات، وتساند Tabularis من خلال برنامج Neon للمشاريع مفتوحة المصدر.
- <a href="https://www.blacksmith.sh/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/blacksmith_compact.svg" height="28" alt="Blacksmith" /></a> **[Blacksmith](https://www.blacksmith.sh/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — توفّر بيئات تشغيل أسرع وأقل تكلفة لـ GitHub Actions، وتشغّل عمليات التكامل المستمر في Tabularis.
- <a href="https://m.do.co/c/f6ab3d158275?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/digitalocean_compact.png" height="28" alt="DigitalOcean" /></a> **[DigitalOcean](https://m.do.co/c/f6ab3d158275?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — بنية تحتية سحابية بسيطة ويمكن التنبؤ بتكاليفها للمطوّرين والفرق المتنامية.
- <a href="https://vercel.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/vercel_compact.svg" height="28" alt="Vercel" /></a> **[Vercel](https://vercel.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — منصة لنشر واجهات الويب ومعاينتها وتوسيعها دون إعداد مسبق.
- <a href="https://usero.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/usero_compact.png" height="28" alt="Usero" /></a> **[Usero](https://usero.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — تحوّل ملاحظات المستخدمين تلقائيًا إلى تعديلات في الشيفرة.
- <a href="https://devglobe.app/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/devglobe_compact.png" height="28" alt="DevGlobe" /></a> **[DevGlobe](https://devglobe.app/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — اربط بيئة التطوير الخاصة بك لتظهر على خريطة العالم وتعرض مشاريعك على مجتمع المطوّرين.
- <a href="https://tolgee.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/tolgee_compact.svg" height="28" alt="Tolgee" /></a> **[Tolgee](https://tolgee.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — منصة توطين مفتوحة المصدر تتيح ترجمة التطبيق في سياقه دون إدارة جداول البيانات.
- <a href="https://1password.com/developers?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/1password_compact.png" height="28" alt="1Password" /></a> **[1Password](https://1password.com/developers?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — مدير لكلمات المرور والأسرار يستخدمه المطوّرون، وهو مجاني للمشاريع مفتوحة المصدر.
- <a href="https://www.jetbrains.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/jetbrains_compact.png" height="28" alt="JetBrains" /></a> **[JetBrains](https://www.jetbrains.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — أدوات احترافية للمطوّرين، منها IntelliJ IDEA وWebStorm وDataGrip وسائر أدوات حزمة All Products Pack.
- <a href="https://signpath.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/signpath_compact.png" height="28" alt="SignPath" /></a> **[SignPath](https://signpath.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — توقيع الشيفرة للمشاريع مفتوحة المصدر، بما يتيح إصدار نسخ موقّعة لنظام Windows دون تحمّل تكلفة الشهادات.

_[كن راعيًا للمشروع](https://tabularis.dev/sponsors)_

<!-- SPONSORS:END -->

## كيف بدأ المشروع

بدأ Tabularis كتجربة للإجابة عن سؤال: إلى أي مدى يمكن أن يساعد الذكاء الاصطناعي في بناء أداة عملية من الصفر؟ تجاوزت النتيجة التوقعات. اليوم يحظى المشروع بصيانة مستمرة، وتصدر منه نسخ منتظمة، وله منظومة إضافات خاصة به.

## الترخيص

[رخصة Apache 2.0](../../LICENSE)

---

<p align="center">
  هل أعجبك Tabularis؟ <a href="https://github.com/TabularisDB/tabularis">امنح المستودع نجمة</a> ⭐ لدعم المشروع.
</p>

<p align="center">
  <a href="https://repostars.dev/?repos=TabularisDB%2Ftabularis&theme=dark">
    <img src="https://repostars.dev/api/embed?repo=TabularisDB%2Ftabularis&theme=dark" alt="RepoStars" />
  </a>
</p>

</div>
