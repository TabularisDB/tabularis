use std::io::{Cursor, Write};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use super::{
    excel_cell_ref, extract_xlsx_import_rows, preview_xlsx_bytes, XLSX_PREVIEW_ROW_LIMIT,
};

struct SheetSpec<'a> {
    name: &'a str,
    rows_xml: &'a str,
}

/// Build a minimal valid `.xlsx` workbook in memory using `zip`.
/// Style index 0 = General, 1 = built-in date (numFmtId 14), 2 = built-in datetime (numFmtId 22).
fn build_xlsx(sheets: &[SheetSpec<'_>]) -> Vec<u8> {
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
        for (i, _) in sheets.iter().enumerate() {
            content_types.push_str(&format!(
                r#"<Override PartName="/xl/worksheets/sheet{}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>"#,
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
        for (i, sheet) in sheets.iter().enumerate() {
            let idx = i + 1;
            wb_xml.push_str(&format!(
                r#"<sheet name="{}" sheetId="{idx}" r:id="rId{idx}"/>"#,
                sheet.name
            ));
            wb_rels.push_str(&format!(
                r#"<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{idx}.xml"/>"#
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
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"#,
        )
        .unwrap();

        for (i, sheet) in sheets.iter().enumerate() {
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
fn formula_error_reports_sheet_name_and_cell_coordinate() {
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

    let err = preview_xlsx_bytes(bytes, None, None).unwrap_err();
    assert!(err.contains("Broken"), "expected sheet name in: {err}");
    assert!(err.contains("C3"), "expected cell C3 in: {err}");
    assert!(err.contains("#DIV/0!"), "expected formula error in: {err}");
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
