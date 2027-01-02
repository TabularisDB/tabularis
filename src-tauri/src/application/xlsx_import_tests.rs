use std::io::{Cursor, Write};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use std::sync::Arc;

use uuid::Uuid;

use super::{
    ensure_parts_within, excel_cell_ref, execute_xlsx_import, extract_xlsx_import_rows,
    format_duration, preview_xlsx_bytes, preview_xlsx_import, ExecuteXlsxImportRequest,
    XlsxImportSource, MAX_XLSX_PART_BYTES, MAX_XLSX_WORKSHEET_PART_BYTES, XLSX_PREVIEW_ROW_LIMIT,
    XLSX_UPLOAD_UNAVAILABLE,
};
use crate::application::read_only::WRITE_BLOCKED;
use crate::clipboard_import::IfExistsStrategy;
use crate::models::ConnectionParams;
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use crate::runtime::RuntimeContext;

struct SheetSpec<'a> {
    name: &'a str,
    rows_xml: &'a str,
}

#[derive(Clone, Copy, PartialEq)]
enum SheetKind {
    Visible,
    Hidden,
    Chart,
}

/// Build a minimal valid `.xlsx` workbook in memory using `zip`.
/// Style index 0 = General, 1 = built-in date (numFmtId 14), 2 = built-in datetime (numFmtId 22),
/// 3 = built-in time of day (numFmtId 21), 4 = built-in duration (numFmtId 46).
fn build_xlsx(sheets: &[SheetSpec<'_>]) -> Vec<u8> {
    build_workbook(sheets, &vec![SheetKind::Visible; sheets.len()])
}

/// Like [`build_xlsx`], with each sheet visible, hidden, or a chart sheet.
fn build_workbook(sheets: &[SheetSpec<'_>], kinds: &[SheetKind]) -> Vec<u8> {
    let mut buf = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default();

        let mut content_types = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>"#,
        );
        for (i, kind) in kinds.iter().enumerate() {
            let (folder, part) = match kind {
                SheetKind::Chart => ("chartsheets", "chartsheet"),
                _ => ("worksheets", "worksheet"),
            };
            content_types.push_str(&format!(
                r#"<Override PartName="/xl/{folder}/sheet{}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.{part}+xml"/>"#,
                i + 1
            ));
        }
        content_types.push_str("</Types>");
        zip.start_file("[Content_Types].xml", opts).unwrap();
        zip.write_all(content_types.as_bytes()).unwrap();

        zip.start_file("_rels/.rels", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
        )
        .unwrap();

        let mut wb_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>"#,
        );
        let mut wb_rels = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>"#,
        );
        for (i, (sheet, kind)) in sheets.iter().zip(kinds).enumerate() {
            let idx = i + 1;
            let state = if *kind == SheetKind::Hidden {
                r#" state="hidden""#
            } else {
                ""
            };
            wb_xml.push_str(&format!(
                r#"<sheet name="{}" sheetId="{idx}"{state} r:id="rId{idx}"/>"#,
                sheet.name
            ));
            let (folder, part) = match kind {
                SheetKind::Chart => ("chartsheets", "chartsheet"),
                _ => ("worksheets", "worksheet"),
            };
            wb_rels.push_str(&format!(
                r#"<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/{part}" Target="{folder}/sheet{idx}.xml"/>"#
            ));
        }
        wb_xml.push_str("</sheets></workbook>");
        wb_rels.push_str("</Relationships>");

        zip.start_file("xl/workbook.xml", opts).unwrap();
        zip.write_all(wb_xml.as_bytes()).unwrap();

        zip.start_file("xl/_rels/workbook.xml.rels", opts).unwrap();
        zip.write_all(wb_rels.as_bytes()).unwrap();

        zip.start_file("xl/styles.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font/></fonts>
  <fills count="1"><fill/></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="21" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="46" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"#,
        )
        .unwrap();

        for (i, (sheet, kind)) in sheets.iter().zip(kinds).enumerate() {
            if *kind == SheetKind::Chart {
                zip.start_file(format!("xl/chartsheets/sheet{}.xml", i + 1), opts)
                    .unwrap();
                zip.write_all(
                    br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"/></sheetViews>
</chartsheet>"#,
                )
                .unwrap();
                continue;
            }
            let ws_xml = format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>{}</sheetData>
</worksheet>"#,
                sheet.rows_xml
            );
            zip.start_file(format!("xl/worksheets/sheet{}.xml", i + 1), opts)
                .unwrap();
            zip.write_all(ws_xml.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }
    buf.into_inner()
}

fn multi_sheet_workbook() -> Vec<u8> {
    // Excel serial 46037 = 2026-01-15, 46037.5 = 2026-01-15 12:00:00
    let sales_rows = r#"
<row r="1">
  <c r="A1" t="inlineStr"><is><t>ID</t></is></c>
  <c r="B1" t="inlineStr"><is><t>Price</t></is></c>
  <c r="C1" t="inlineStr"><is><t>Active</t></is></c>
  <c r="D1" t="inlineStr"><is><t>Order Date</t></is></c>
  <c r="E1" t="inlineStr"><is><t>Updated At</t></is></c>
  <c r="F1" t="inlineStr"><is><t>Code</t></is></c>
</row>
<row r="2">
  <c r="A2"><v>1</v></c>
  <c r="B2"><v>19.99</v></c>
  <c r="C2" t="b"><v>1</v></c>
  <c r="D2" s="1"><v>46037</v></c>
  <c r="E2" s="2"><v>46037.5</v></c>
  <c r="F2" t="inlineStr"><is><t>00123</t></is></c>
</row>
<row r="3">
  <c r="A3"><v>2</v></c>
  <c r="B3"><v>25</v></c>
  <c r="C3" t="b"><v>0</v></c>
  <c r="D3" s="1"><v>46038</v></c>
  <c r="F3" t="inlineStr"><is><t>00456</t></is></c>
</row>"#;

    let metrics_rows = r#"
<row r="1">
  <c r="A1"><v>10</v></c>
  <c r="B1" t="inlineStr"><is><t>alpha</t></is></c>
</row>
<row r="2">
  <c r="A2"><v>20</v></c>
  <c r="B2" t="inlineStr"><is><t>beta</t></is></c>
</row>"#;

    build_xlsx(&[
        SheetSpec {
            name: "Sales",
            rows_xml: sales_rows,
        },
        SheetSpec {
            name: "Metrics",
            rows_xml: metrics_rows,
        },
        SheetSpec {
            name: "Empty",
            rows_xml: "",
        },
    ])
}

#[test]
fn excel_cell_ref_formats_single_and_multi_letter_columns() {
    assert_eq!(excel_cell_ref(0, 0), "A1");
    assert_eq!(excel_cell_ref(3, 2), "C4");
    assert_eq!(excel_cell_ref(0, 25), "Z1");
    assert_eq!(excel_cell_ref(0, 26), "AA1");
    assert_eq!(excel_cell_ref(9, 27), "AB10");
}

#[test]
fn preview_multi_sheet_workbook_preserves_mixed_types_and_nulls() {
    let bytes = multi_sheet_workbook();
    let preview = preview_xlsx_bytes(bytes.clone(), None, None).unwrap();

    assert_eq!(preview.sheets, vec!["Sales", "Metrics", "Empty"]);
    assert_eq!(preview.selected_sheet, "Sales");
    assert!(preview.has_header_row);
    assert_eq!(preview.row_count, 2);
    assert_eq!(
        preview.headers,
        vec!["id", "price", "active", "order_date", "updated_at", "code"]
    );

    let types: Vec<&str> = preview
        .inferred_columns
        .iter()
        .map(|c| c.sql_type.as_str())
        .collect();
    assert_eq!(
        types,
        vec!["INTEGER", "REAL", "BOOLEAN", "DATE", "DATETIME", "TEXT"]
    );
    assert!(!preview.inferred_columns[0].nullable);
    assert!(preview.inferred_columns[4].nullable);

    assert_eq!(
        preview.rows[0],
        vec![
            "1",
            "19.99",
            "true",
            "2026-01-15",
            "2026-01-15 12:00:00",
            "00123"
        ]
    );
    assert_eq!(
        preview.rows[1],
        vec!["2", "25", "false", "2026-01-16", "", "00456"]
    );

    // Full row extraction turns empty cells into None (SQL NULL) and respects column_indices
    let extracted = extract_xlsx_import_rows(bytes, "Sales", true, &[0, 2, 4]).unwrap();
    assert_eq!(
        extracted,
        vec![
            vec![
                Some("1".to_string()),
                Some("true".to_string()),
                Some("2026-01-15 12:00:00".to_string()),
            ],
            vec![Some("2".to_string()), Some("false".to_string()), None],
        ]
    );
}

#[test]
fn preview_keeps_column_names_in_other_scripts() {
    let headers = [
        "Прізвище",
        "Ціна, USD",
        "Місто 2",
        "都道府県",
        "नाम",
        "Größe",
        "***",
    ];
    let (mut header_cells, mut data_cells) = (String::new(), String::new());
    for (col, header) in headers.into_iter().enumerate() {
        header_cells += &format!(
            r#"<c r="{}" t="inlineStr"><is><t>{header}</t></is></c>"#,
            excel_cell_ref(0, col as u32)
        );
        data_cells += &format!(r#"<c r="{}"><v>1</v></c>"#, excel_cell_ref(1, col as u32));
    }
    let bytes = build_xlsx(&[SheetSpec {
        name: "Аркуш",
        rows_xml: &format!(r#"<row r="1">{header_cells}</row><row r="2">{data_cells}</row>"#),
    }]);
    let preview = preview_xlsx_bytes(bytes, None, None).unwrap();

    assert_eq!(
        preview.headers,
        vec![
            "прізвище",
            "ціна_usd",
            "місто_2",
            "都道府県",
            "नाम",
            "größe",
            "col_7"
        ]
    );
}

#[test]
fn preview_selects_other_sheets_and_toggles_header_row() {
    let bytes = multi_sheet_workbook();

    // Metrics starts with numeric cell 10 -> auto-detects has_header_row = false
    let auto = preview_xlsx_bytes(bytes.clone(), Some("Metrics".to_string()), None).unwrap();
    assert_eq!(auto.selected_sheet, "Metrics");
    assert!(!auto.has_header_row);
    assert_eq!(auto.headers, vec!["col_1", "col_2"]);
    assert_eq!(auto.row_count, 2);
    assert_eq!(auto.inferred_columns[0].sql_type, "INTEGER");
    assert_eq!(auto.inferred_columns[1].sql_type, "TEXT");

    // Explicit header toggle treats row 1 of Sales as data
    let no_header =
        preview_xlsx_bytes(bytes.clone(), Some("Sales".to_string()), Some(false)).unwrap();
    assert!(!no_header.has_header_row);
    assert_eq!(no_header.row_count, 3);
    assert_eq!(no_header.headers[0], "col_1");
    assert_eq!(no_header.rows[0][0], "ID");

    // Empty sheet returns zero rows cleanly
    let empty = preview_xlsx_bytes(bytes.clone(), Some("Empty".to_string()), None).unwrap();
    assert_eq!(empty.row_count, 0);
    assert!(empty.rows.is_empty());

    // Unknown sheet names the missing sheet
    let err = preview_xlsx_bytes(bytes, Some("Missing".to_string()), None).unwrap_err();
    assert!(err.contains("Missing"));
}

#[test]
fn formula_error_cells_import_as_null_and_warn_with_sheet_and_cell() {
    let broken_rows = r#"
<row r="2">
  <c r="B2" t="inlineStr"><is><t>Name</t></is></c>
  <c r="C2" t="inlineStr"><is><t>Ratio</t></is></c>
</row>
<row r="3">
  <c r="B3" t="inlineStr"><is><t>Item</t></is></c>
  <c r="C3" t="e"><v>#DIV/0!</v></c>
</row>"#;

    let bytes = build_xlsx(&[SheetSpec {
        name: "Broken",
        rows_xml: broken_rows,
    }]);

    let preview = preview_xlsx_bytes(bytes.clone(), None, None).unwrap();
    assert_eq!(preview.headers, vec!["name", "ratio"]);
    assert_eq!(preview.rows, vec![vec!["Item", ""]]);
    assert!(preview.inferred_columns[1].nullable);
    assert_eq!(
        preview.warnings,
        vec!["Sheet \"Broken\": 1 formula error cells imported as NULL (C3 #DIV/0!)"]
    );

    let extracted = extract_xlsx_import_rows(bytes, "Broken", true, &[0, 1]).unwrap();
    assert_eq!(extracted, vec![vec![Some("Item".to_string()), None]]);
}

#[test]
fn rows_and_columns_holding_only_formula_errors_keep_their_place() {
    let rows_xml = r#"
<row r="1"><c r="A1" t="e"><v>#N/A</v></c><c r="B1"><v>1</v></c></row>
<row r="2"><c r="A2" t="e"><v>#N/A</v></c><c r="B2" t="e"><v>#REF!</v></c></row>
<row r="3"><c r="A3" t="e"><v>#DIV/0!</v></c><c r="B3"><v>3</v></c></row>"#;
    let bytes = build_xlsx(&[SheetSpec {
        name: "Errors",
        rows_xml,
    }]);

    let preview = preview_xlsx_bytes(bytes.clone(), None, Some(false)).unwrap();
    assert_eq!(preview.rows, vec![vec!["", "1"], vec!["", ""], vec!["", "3"]]);
    assert_eq!(
        preview.warnings,
        vec!["Sheet \"Errors\": 4 formula error cells imported as NULL (A1 #N/A, A2 #N/A, B2 #REF!, A3 #DIV/0!)"]
    );

    let extracted = extract_xlsx_import_rows(bytes, "Errors", false, &[0, 1]).unwrap();
    assert_eq!(
        extracted,
        vec![
            vec![None, Some("1".to_string())],
            vec![None, None],
            vec![None, Some("3".to_string())],
        ]
    );
}

#[test]
fn formula_error_warning_names_the_first_five_cells() {
    let mut rows_xml = String::from(
        r#"<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>lookup</t></is></c></row>"#,
    );
    for r in 2..=8 {
        rows_xml.push_str(&format!(
            r#"<row r="{r}"><c r="A{r}"><v>{r}</v></c><c r="B{r}" t="e"><v>#N/A</v></c></row>"#
        ));
    }
    let bytes = build_xlsx(&[SheetSpec {
        name: "Lookups",
        rows_xml: &rows_xml,
    }]);

    let preview = preview_xlsx_bytes(bytes, None, None).unwrap();
    assert_eq!(preview.row_count, 7);
    assert_eq!(
        preview.warnings,
        vec!["Sheet \"Lookups\": 7 formula error cells imported as NULL (B2 #N/A, B3 #N/A, B4 #N/A, B5 #N/A, B6 #N/A, ...)"]
    );
}

#[test]
fn times_of_day_and_durations_import_as_text_instead_of_1899_dates() {
    // 0.3958333 = 09:30, 1.5 days = 36 h, 0.0208333 = 30 min; 46037.5 = 2026-01-15 12:00
    let rows = r#"
<row r="1">
  <c r="A1" t="inlineStr"><is><t>start</t></is></c>
  <c r="B1" t="inlineStr"><is><t>worked</t></is></c>
  <c r="C1" t="inlineStr"><is><t>updated_at</t></is></c>
</row>
<row r="2">
  <c r="A2" s="3"><v>0.395833333333333</v></c>
  <c r="B2" s="4"><v>1.5</v></c>
  <c r="C2" s="2"><v>46037.5</v></c>
</row>
<row r="3">
  <c r="A3" s="3"><v>0</v></c>
  <c r="B3" s="4"><v>0.0208333333333333</v></c>
  <c r="C3" s="2"><v>46038</v></c>
</row>"#;
    let bytes = build_xlsx(&[SheetSpec {
        name: "Shifts",
        rows_xml: rows,
    }]);

    let preview = preview_xlsx_bytes(bytes, None, None).unwrap();
    assert_eq!(
        preview.rows,
        vec![
            vec!["09:30:00", "36:00:00", "2026-01-15 12:00:00"],
            vec!["00:00:00", "00:30:00", "2026-01-16"],
        ]
    );
    let types: Vec<&str> = preview
        .inferred_columns
        .iter()
        .map(|c| c.sql_type.as_str())
        .collect();
    assert_eq!(types, vec!["TEXT", "TEXT", "DATETIME"]);
}

#[test]
fn format_duration_keeps_hours_past_a_day_sign_and_milliseconds() {
    assert_eq!(format_duration(chrono::Duration::hours(36)), "36:00:00");
    assert_eq!(format_duration(chrono::Duration::zero()), "00:00:00");
    assert_eq!(
        format_duration(chrono::Duration::milliseconds(-5_400_500)),
        "-01:30:00.500"
    );
}

#[test]
fn lists_only_worksheets_and_opens_the_first_visible_one() {
    let data_rows = r#"<row r="1"><c r="A1"><v>1</v></c></row>"#;
    let bytes = build_workbook(
        &[
            SheetSpec {
                name: "Chart",
                rows_xml: "",
            },
            SheetSpec {
                name: "Lookup",
                rows_xml: data_rows,
            },
            SheetSpec {
                name: "Data",
                rows_xml: data_rows,
            },
        ],
        &[SheetKind::Chart, SheetKind::Hidden, SheetKind::Visible],
    );

    let preview = preview_xlsx_bytes(bytes.clone(), None, None).unwrap();
    assert_eq!(preview.sheets, vec!["Lookup", "Data"]);
    assert_eq!(preview.selected_sheet, "Data");
    assert_eq!(preview.row_count, 1);

    let hidden = preview_xlsx_bytes(bytes.clone(), Some("Lookup".to_string()), None).unwrap();
    assert_eq!(hidden.selected_sheet, "Lookup");
    assert_eq!(hidden.row_count, 1);

    let err = preview_xlsx_bytes(bytes, Some("Chart".to_string()), None).unwrap_err();
    assert!(err.contains("Chart") && err.contains("not found"), "unexpected err: {err}");
}

#[test]
fn rejects_whole_read_parts_that_inflate_past_the_limit() {
    assert!(ensure_parts_within(
        &multi_sheet_workbook(),
        MAX_XLSX_PART_BYTES,
        MAX_XLSX_WORKSHEET_PART_BYTES,
    )
    .is_ok());

    let payload = "a".repeat(2 * 1024 * 1024);
    let shared_strings = format!(
        r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>{payload}</t></si></sst>"#
    );
    let mut buf = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut buf);
        let opts =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip.start_file("xl/sharedStrings.xml", opts).unwrap();
        zip.write_all(shared_strings.as_bytes()).unwrap();
        zip.finish().unwrap();
    }
    let bomb = buf.into_inner();
    assert!(bomb.len() < 64 * 1024, "zipped fixture is {} bytes", bomb.len());

    let err = ensure_parts_within(&bomb, 1024 * 1024, 4 * 1024 * 1024).unwrap_err();
    assert!(err.contains("xl/sharedStrings.xml"), "unexpected err: {err}");
    assert!(ensure_parts_within(&bomb, 4 * 1024 * 1024, 4 * 1024 * 1024).is_ok());
}

#[test]
fn rejects_worksheet_parts_that_inflate_past_the_limit() {
    let payload = "a".repeat(2 * 1024 * 1024);
    let sheet_xml = format!(
        r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>{payload}</t></is></c></row></sheetData></worksheet>"#
    );
    let mut buf = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut buf);
        let opts =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
        zip.write_all(sheet_xml.as_bytes()).unwrap();
        zip.finish().unwrap();
    }
    let bomb = buf.into_inner();
    assert!(
        bomb.len() < 64 * 1024,
        "zipped fixture is {} bytes",
        bomb.len()
    );

    let err = ensure_parts_within(&bomb, 1024 * 1024, 1024 * 1024).unwrap_err();
    assert!(
        err.contains("xl/worksheets/sheet1.xml"),
        "unexpected err: {err}"
    );
    assert!(ensure_parts_within(&bomb, 1024 * 1024, 4 * 1024 * 1024).is_ok());
}

struct NoSecrets;

impl RuntimeSecrets for NoSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

fn test_runtime(dir: &std::path::Path) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(dir.into(), dir.into())),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoSecrets),
    )
}

#[tokio::test]
async fn missing_browser_upload_reports_the_reupload_code() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = test_runtime(temp.path());
    let source = XlsxImportSource::SessionUpload {
        owner: Uuid::new_v4(),
        token: "expired-token".to_string(),
    };

    let err = preview_xlsx_import(&runtime, source, None, None)
        .await
        .unwrap_err();
    assert!(err.starts_with(XLSX_UPLOAD_UNAVAILABLE), "unexpected err: {err}");
}

#[tokio::test]
async fn read_only_connection_is_refused_before_the_workbook_is_read() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = test_runtime(temp.path());
    let params = ConnectionParams {
        driver: "sqlite".into(),
        read_only: true,
        ..Default::default()
    };
    std::fs::write(
        runtime.paths.connections_file(),
        serde_json::to_vec(&serde_json::json!([
            {"id": "ro", "name": "Read only", "params": params}
        ]))
        .unwrap(),
    )
    .unwrap();
    let req = ExecuteXlsxImportRequest {
        connection_id: "ro".to_string(),
        table_name: "imported".to_string(),
        schema: None,
        sheet_name: "Sheet1".to_string(),
        has_header_row: true,
        column_indices: Vec::new(),
        columns: Vec::new(),
        create_table: true,
        if_exists: IfExistsStrategy::Fail,
        add_columns: Vec::new(),
        row_mode: Default::default(),
        key_columns: Vec::new(),
    };

    // The workbook does not exist, so the read-only error proves it was never opened.
    let missing = XlsxImportSource::FilePath(temp.path().join("missing.xlsx"));
    let err = execute_xlsx_import(&runtime, None, missing, req)
        .await
        .unwrap_err();
    assert_eq!(err, WRITE_BLOCKED);
}

#[test]
fn large_sheet_caps_preview_rows_while_extracting_all_rows() {
    let mut rows_xml = String::from(
        r#"<row r="1"><c r="A1" t="inlineStr"><is><t>n</t></is></c></row>"#,
    );
    for i in 1..=150 {
        rows_xml.push_str(&format!(
            r#"<row r="{}"><c r="A{}"><v>{i}</v></c></row>"#,
            i + 1,
            i + 1
        ));
    }

    let bytes = build_xlsx(&[SheetSpec {
        name: "Big",
        rows_xml: &rows_xml,
    }]);

    let preview = preview_xlsx_bytes(bytes.clone(), None, None).unwrap();
    assert_eq!(preview.row_count, 150);
    assert_eq!(preview.rows.len(), XLSX_PREVIEW_ROW_LIMIT);

    let extracted = extract_xlsx_import_rows(bytes, "Big", true, &[0]).unwrap();
    assert_eq!(extracted.len(), 150);
    assert_eq!(extracted[0], vec![Some("1".to_string())]);
    assert_eq!(extracted[149], vec![Some("150".to_string())]);
}

#[test]
fn deduplicates_colliding_header_suffixes() {
    let rows = r#"
<row r="1">
  <c r="A1" t="inlineStr"><is><t>id</t></is></c>
  <c r="B1" t="inlineStr"><is><t>id</t></is></c>
  <c r="C1" t="inlineStr"><is><t>id_1</t></is></c>
</row>
<row r="2">
  <c r="A2"><v>1</v></c>
  <c r="B2"><v>2</v></c>
  <c r="C2"><v>3</v></c>
</row>"#;
    let bytes = build_xlsx(&[SheetSpec {
        name: "Headers",
        rows_xml: rows,
    }]);
    let preview = preview_xlsx_bytes(bytes, None, Some(true)).unwrap();
    let unique: std::collections::HashSet<&String> = preview.headers.iter().collect();
    assert_eq!(unique.len(), 3, "headers must be unique: {:?}", preview.headers);
}

#[test]
fn marks_column_nullable_when_blank_appears_after_sample_window() {
    let mut rows_xml = String::from(
        r#"<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>note</t></is></c></row>"#,
    );
    for i in 1..=60 {
        if i == 58 {
            rows_xml.push_str(&format!(
                r#"<row r="{}"><c r="A{}"><v>{i}</v></c></row>"#,
                i + 1,
                i + 1
            ));
        } else {
            rows_xml.push_str(&format!(
                r#"<row r="{}"><c r="A{}"><v>{i}</v></c><c r="B{}" t="inlineStr"><is><t>ok</t></is></c></row>"#,
                i + 1,
                i + 1,
                i + 1
            ));
        }
    }
    let bytes = build_xlsx(&[SheetSpec {
        name: "LateNull",
        rows_xml: &rows_xml,
    }]);
    let preview = preview_xlsx_bytes(bytes, None, Some(true)).unwrap();
    assert!(!preview.inferred_columns[0].nullable);
    assert!(preview.inferred_columns[1].nullable);
}

#[test]
fn sparse_sheet_avoids_dense_expansion_and_rejects_excessive_width() {
    // Sparse 900,000-row gap between row 1 and row 900,000 must not materialize 90M cells
    let sparse_rows = r#"
<row r="1">
  <c r="A1" t="inlineStr"><is><t>k</t></is></c>
</row>
<row r="900000">
  <c r="CV900000"><v>42</v></c>
</row>"#;
    let sparse_bytes = build_xlsx(&[SheetSpec {
        name: "Sparse",
        rows_xml: sparse_rows,
    }]);
    let preview = preview_xlsx_bytes(sparse_bytes, None, Some(false)).unwrap();
    assert_eq!(preview.row_count, 2);
    assert_eq!(preview.headers.len(), 100);

    // Column span > MAX_XLSX_COLUMNS (A1 to XFD1 = 16,384 columns) is rejected immediately
    let wide_rows = r#"
<row r="1">
  <c r="A1"><v>1</v></c>
  <c r="XFD1"><v>2</v></c>
</row>"#;
    let wide_bytes = build_xlsx(&[SheetSpec {
        name: "TooWide",
        rows_xml: wide_rows,
    }]);
    let err = preview_xlsx_bytes(wide_bytes, None, None).unwrap_err();
    assert!(err.contains("TooWide") && err.contains("columns"), "unexpected err: {err}");
}

#[test]
fn widens_inferred_type_when_late_row_changes_kind() {
    let mut rows_xml = String::from(
        r#"<row r="1"><c r="A1" t="inlineStr"><is><t>amount</t></is></c><c r="B1" t="inlineStr"><is><t>code</t></is></c></row>"#,
    );
    for i in 1..=60 {
        if i == 58 {
            rows_xml.push_str(&format!(
                r#"<row r="{}"><c r="A{}"><v>12.5</v></c><c r="B{}" t="inlineStr"><is><t>N/A</t></is></c></row>"#,
                i + 1,
                i + 1,
                i + 1
            ));
        } else {
            rows_xml.push_str(&format!(
                r#"<row r="{}"><c r="A{}"><v>{i}</v></c><c r="B{}"><v>{i}</v></c></row>"#,
                i + 1,
                i + 1,
                i + 1
            ));
        }
    }
    let bytes = build_xlsx(&[SheetSpec {
        name: "LateTypes",
        rows_xml: &rows_xml,
    }]);
    let preview = preview_xlsx_bytes(bytes, None, Some(true)).unwrap();
    assert_eq!(preview.inferred_columns[0].sql_type, "REAL");
    assert_eq!(preview.inferred_columns[1].sql_type, "TEXT");
}

#[test]
fn rejects_shared_string_amplification_exceeding_text_byte_limit() {
    let payload = "a".repeat(32_767);
    let shared_strings_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">
  <si><t>{payload}</t></si>
</sst>"#
    );

    // 2,100 cells * 32,767 bytes ~= 68.8 MB > 64 MiB MAX_XLSX_TEXT_BYTES
    let mut sheet_rows = String::new();
    for r in 1..=2_100 {
        sheet_rows.push_str(&format!(r#"<row r="{r}"><c r="A{r}" t="s"><v>0</v></c></row>"#));
    }
    let sheet_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>{sheet_rows}</sheetData>
</worksheet>"#
    );

    let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#;

    let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;

    let workbook_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="SharedBomb" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#;

    let workbook_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>"#;

    let mut buf = Vec::new();
    {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in [
            ("[Content_Types].xml", content_types),
            ("_rels/.rels", root_rels),
            ("xl/workbook.xml", workbook_xml),
            ("xl/_rels/workbook.xml.rels", workbook_rels),
            ("xl/sharedStrings.xml", shared_strings_xml.as_str()),
            ("xl/worksheets/sheet1.xml", sheet_xml.as_str()),
        ] {
            zip.start_file(name, opts).unwrap();
            std::io::Write::write_all(&mut zip, data.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    let err = preview_xlsx_bytes(buf, None, None).unwrap_err();
    assert!(
        err.contains("SharedBomb") && err.contains("text size"),
        "unexpected err: {err}"
    );
}

#[test]
fn huge_negative_date_serial_is_rejected_with_sheet_and_cell() {
    let bytes = build_xlsx(&[SheetSpec {
        name: "Neg",
        rows_xml: r#"<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="A2" s="1"><v>-110000000000</v></c></row>"#,
    }]);
    let err = preview_xlsx_bytes(bytes, None, None).unwrap_err();
    assert_eq!(err, "Sheet \"Neg\", cell A2: invalid date value");
}

#[test]
fn huge_negative_duration_serial_is_rejected_with_sheet_and_cell() {
    let bytes = build_xlsx(&[SheetSpec {
        name: "Neg",
        rows_xml: r#"<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="A2" s="4"><v>-110000000000</v></c></row>"#,
    }]);
    let err = preview_xlsx_bytes(bytes, None, None).unwrap_err();
    assert_eq!(err, "Sheet \"Neg\", cell A2: invalid time value");
}

#[test]
fn rejects_out_of_range_date_and_duration_serials_and_keeps_valid_boundaries() {
    let yyyymmdd_date = build_xlsx(&[SheetSpec {
        name: "Dates",
        rows_xml: r#"<row r="1"><c r="B1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="B2" s="1"><v>20240115</v></c></row>"#,
    }]);
    let err = preview_xlsx_bytes(yyyymmdd_date, None, None).unwrap_err();
    assert_eq!(err, "Sheet \"Dates\", cell B2: invalid date value");

    let past_max_date = build_xlsx(&[SheetSpec {
        name: "OverMax",
        rows_xml: r#"<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="A2" s="1"><v>2958466</v></c></row>"#,
    }]);
    let err = preview_xlsx_bytes(past_max_date, None, None).unwrap_err();
    assert_eq!(err, "Sheet \"OverMax\", cell A2: invalid date value");

    let rounded_past_max = build_xlsx(&[SheetSpec {
        name: "RoundOver",
        rows_xml: r#"<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="A2" s="2"><v>2958465.999999999</v></c></row>"#,
    }]);
    let err = preview_xlsx_bytes(rounded_past_max, None, None).unwrap_err();
    assert_eq!(err, "Sheet \"RoundOver\", cell A2: invalid date value");

    let past_max_duration = build_xlsx(&[SheetSpec {
        name: "OverDur",
        rows_xml: r#"<row r="1"><c r="A1" t="inlineStr"><is><t>t</t></is></c></row><row r="2"><c r="A2" s="4"><v>2958466</v></c></row>"#,
    }]);
    let err = preview_xlsx_bytes(past_max_duration, None, None).unwrap_err();
    assert_eq!(err, "Sheet \"OverDur\", cell A2: invalid time value");

    let valid_boundaries = build_xlsx(&[SheetSpec {
        name: "Bounds",
        rows_xml: r#"
<row r="1">
  <c r="A1" t="inlineStr"><is><t>d</t></is></c>
  <c r="B1" t="inlineStr"><is><t>t</t></is></c>
</row>
<row r="2">
  <c r="A2" s="1"><v>1</v></c>
  <c r="B2" s="4"><v>0</v></c>
</row>
<row r="3">
  <c r="A3" s="1"><v>2958465</v></c>
  <c r="B3" s="4"><v>2958465</v></c>
</row>"#,
    }]);
    let preview = preview_xlsx_bytes(valid_boundaries, None, None).unwrap();
    assert_eq!(
        preview.rows,
        vec![
            vec!["1900-01-01", "00:00:00"],
            vec!["9999-12-31", "71003160:00:00"],
        ]
    );
}

/// The row mode and key chosen in the modal reach the import: an upsert from a
/// sheet updates the row whose key exists and inserts the other one.
#[tokio::test(flavor = "multi_thread")]
async fn xlsx_import_passes_the_row_mode_and_key_through() {
    use crate::application::import_row_modes::RowMode;
    use crate::models::{ColumnDefinition, DatabaseSelection};

    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let temp = tempfile::tempdir().unwrap();
    let runtime = test_runtime(temp.path());
    let db = temp.path().join("items.db");
    // The driver opens an existing file only.
    std::fs::File::create(&db).unwrap();
    let params = ConnectionParams {
        driver: "sqlite".into(),
        database: DatabaseSelection::Single(db.to_str().unwrap().to_string()),
        ..Default::default()
    };
    crate::drivers::sqlite::execute_in_transaction(
        &params,
        &[
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)".into(),
            "INSERT INTO items VALUES (1, 'old')".into(),
        ],
    )
    .await
    .unwrap();
    std::fs::write(
        runtime.paths.connections_file(),
        serde_json::to_vec(&serde_json::json!([
            {"id": "items", "name": "Items", "params": params}
        ]))
        .unwrap(),
    )
    .unwrap();
    let rows = r#"
<row r="1">
  <c r="A1" t="inlineStr"><is><t>id</t></is></c>
  <c r="B1" t="inlineStr"><is><t>name</t></is></c>
</row>
<row r="2">
  <c r="A2"><v>1</v></c>
  <c r="B2" t="inlineStr"><is><t>new</t></is></c>
</row>
<row r="3">
  <c r="A3"><v>2</v></c>
  <c r="B3" t="inlineStr"><is><t>two</t></is></c>
</row>"#;
    let workbook = temp.path().join("items.xlsx");
    std::fs::write(
        &workbook,
        build_xlsx(&[SheetSpec {
            name: "Sheet1",
            rows_xml: rows,
        }]),
    )
    .unwrap();
    let column = |name: &str, data_type: &str| ColumnDefinition {
        name: name.into(),
        data_type: data_type.into(),
        is_nullable: false,
        is_pk: false,
        is_auto_increment: false,
        default_value: None,
        comment: None,
        on_update: None,
    };
    let req = ExecuteXlsxImportRequest {
        connection_id: "items".to_string(),
        table_name: "items".to_string(),
        schema: None,
        sheet_name: "Sheet1".to_string(),
        has_header_row: true,
        column_indices: vec![0, 1],
        columns: vec![column("id", "INTEGER"), column("name", "TEXT")],
        create_table: false,
        if_exists: IfExistsStrategy::Fail,
        add_columns: Vec::new(),
        row_mode: RowMode::Upsert,
        key_columns: vec!["id".to_string()],
    };

    let result = execute_xlsx_import(&runtime, None, XlsxImportSource::FilePath(workbook), req)
        .await
        .unwrap();
    assert_eq!(
        (result.rows_inserted, result.rows_updated, result.rows_skipped),
        (1, 1, 0)
    );
    let table = crate::drivers::sqlite::execute_query(
        &params,
        "SELECT id, name FROM items ORDER BY id",
        None,
        1,
    )
    .await
    .unwrap();
    assert_eq!(
        table.rows,
        vec![
            vec![serde_json::json!(1), serde_json::json!("new")],
            vec![serde_json::json!(2), serde_json::json!("two")],
        ]
    );
}
