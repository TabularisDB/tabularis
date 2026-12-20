use super::{write_rows_to_xlsx, xlsx_cell, ExportFormat, RowSink, XlsxCell, XlsxSink};
use serde_json::{json, Value};
use std::io::{Cursor, Read};

fn names(headers: &[&str]) -> Vec<String> {
    headers.iter().map(|h| h.to_string()).collect()
}

/// Streams `rows` through an `XlsxSink` and returns the workbook bytes.
fn export(rows_per_sheet: u32, headers: &[&str], rows: &[Value]) -> Vec<u8> {
    let headers = names(headers);
    let mut out = Vec::new();
    {
        let mut sink = XlsxSink::with_rows_per_sheet(&mut out, rows_per_sheet);
        for row in rows {
            sink.write_row(&headers, row.as_array().unwrap()).unwrap();
        }
        sink.finish().unwrap();
    }
    out
}

fn entry(file: &[u8], name: &str) -> Option<String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(file)).unwrap();
    let mut entry = archive.by_name(name).ok()?;
    let mut xml = String::new();
    entry.read_to_string(&mut xml).unwrap();
    Some(xml)
}

fn sheet(file: &[u8], index: usize) -> Option<String> {
    entry(file, &format!("xl/worksheets/sheet{index}.xml"))
}

fn text_cell(cell: &str, text: &str) -> String {
    format!(r#"<c r="{cell}" t="inlineStr"><is><t>{text}</t></is></c>"#)
}

// ---------------------------------------------------------------------------
// ExportFormat
// ---------------------------------------------------------------------------

#[test]
fn parse_xlsx_format_is_case_insensitive() {
    assert_eq!(ExportFormat::parse("xlsx").unwrap(), ExportFormat::Xlsx);
    assert_eq!(ExportFormat::parse("XLSX").unwrap(), ExportFormat::Xlsx);
}

#[test]
fn xlsx_format_has_spreadsheet_extension_and_mime_type() {
    assert_eq!(ExportFormat::Xlsx.extension(), "xlsx");
    assert_eq!(
        ExportFormat::Xlsx.mime_type(),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
}

// ---------------------------------------------------------------------------
// xlsx_cell
// ---------------------------------------------------------------------------

#[test]
fn null_becomes_an_empty_cell() {
    assert_eq!(xlsx_cell(&Value::Null), XlsxCell::Empty);
}

#[test]
fn booleans_stay_booleans() {
    assert_eq!(xlsx_cell(&json!(true)), XlsxCell::Bool(true));
    assert_eq!(xlsx_cell(&json!(false)), XlsxCell::Bool(false));
}

#[test]
fn integers_a_double_holds_exactly_become_numbers() {
    assert_eq!(xlsx_cell(&json!(0)), XlsxCell::Number(0.0));
    assert_eq!(xlsx_cell(&json!(-42)), XlsxCell::Number(-42.0));
    assert_eq!(
        xlsx_cell(&json!(9_007_199_254_740_991i64)),
        XlsxCell::Number(9_007_199_254_740_991.0)
    );
    assert_eq!(
        xlsx_cell(&json!(-9_007_199_254_740_991i64)),
        XlsxCell::Number(-9_007_199_254_740_991.0)
    );
}

#[test]
fn integers_beyond_2_pow_53_become_text() {
    assert_eq!(
        xlsx_cell(&json!(9_007_199_254_740_992i64)),
        XlsxCell::Text("9007199254740992".into())
    );
    assert_eq!(
        xlsx_cell(&json!(-9_007_199_254_740_993i64)),
        XlsxCell::Text("-9007199254740993".into())
    );
    assert_eq!(
        xlsx_cell(&json!(u64::MAX)),
        XlsxCell::Text("18446744073709551615".into())
    );
}

#[test]
fn floats_become_numbers() {
    assert_eq!(xlsx_cell(&json!(1.5)), XlsxCell::Number(1.5));
    assert_eq!(xlsx_cell(&json!(-0.1)), XlsxCell::Number(-0.1));
}

#[test]
fn strings_stay_text_even_when_they_look_numeric() {
    // DECIMAL values and zero-padded codes both arrive as strings; neither is
    // converted, so no digit or leading zero is lost.
    assert_eq!(xlsx_cell(&json!("007")), XlsxCell::Text("007".into()));
    assert_eq!(
        xlsx_cell(&json!("12345678901234567890.123456789")),
        XlsxCell::Text("12345678901234567890.123456789".into())
    );
}

#[test]
fn arrays_and_objects_become_json_text() {
    assert_eq!(
        xlsx_cell(&json!({"a": 1})),
        XlsxCell::Text(r#"{"a":1}"#.into())
    );
    assert_eq!(xlsx_cell(&json!([1, 2])), XlsxCell::Text("[1,2]".into()));
}

// ---------------------------------------------------------------------------
// XlsxSink
// ---------------------------------------------------------------------------

#[test]
fn header_row_is_bold_and_frozen() {
    let file = export(
        super::XLSX_MAX_ROWS_PER_SHEET,
        &["id", "name"],
        &[json!([1, "Ada"])],
    );
    let xml = sheet(&file, 1).unwrap();

    assert!(xml.contains(r#"ySplit="1""#), "{xml}");
    assert!(xml.contains(r#"state="frozen""#), "{xml}");
    // Header cells carry a cell format (s="…"); the styles hold a bold font.
    assert!(xml.contains(r#"<c r="A1" s="1" t="inlineStr"><is><t>id</t></is></c>"#));
    assert!(xml.contains(r#"<c r="B1" s="1" t="inlineStr"><is><t>name</t></is></c>"#));
    assert!(entry(&file, "xl/styles.xml").unwrap().contains("<b/>"));
}

#[test]
fn values_are_written_as_typed_cells() {
    let file = export(
        super::XLSX_MAX_ROWS_PER_SHEET,
        &["a", "b", "c"],
        &[json!([42, 1.5, "Ada"]), json!([true, false, {"k": "v"}])],
    );
    let xml = sheet(&file, 1).unwrap();

    assert!(xml.contains(r#"<c r="A2"><v>42</v></c>"#), "{xml}");
    assert!(xml.contains(r#"<c r="B2"><v>1.5</v></c>"#), "{xml}");
    assert!(xml.contains(&text_cell("C2", "Ada")), "{xml}");
    assert!(xml.contains(r#"<c r="A3" t="b"><v>1</v></c>"#), "{xml}");
    assert!(xml.contains(r#"<c r="B3" t="b"><v>0</v></c>"#), "{xml}");
    assert!(xml.contains(&text_cell("C3", r#"{"k":"v"}"#)), "{xml}");
}

#[test]
fn large_integers_and_decimals_keep_every_digit() {
    let file = export(
        super::XLSX_MAX_ROWS_PER_SHEET,
        &["big", "decimal"],
        &[json!([
            9_007_199_254_740_993u64,
            "123456789012345678.000000001"
        ])],
    );
    let xml = sheet(&file, 1).unwrap();

    assert!(xml.contains(&text_cell("A2", "9007199254740993")), "{xml}");
    assert!(
        xml.contains(&text_cell("B2", "123456789012345678.000000001")),
        "{xml}"
    );
}

#[test]
fn null_leaves_the_cell_empty() {
    let file = export(
        super::XLSX_MAX_ROWS_PER_SHEET,
        &["a", "b"],
        &[json!([null, "x"])],
    );
    let xml = sheet(&file, 1).unwrap();

    assert!(!xml.contains(r#"r="A2""#), "{xml}");
    assert!(xml.contains(&text_cell("B2", "x")), "{xml}");
}

#[test]
fn export_continues_on_a_new_sheet_with_the_header_at_the_row_limit() {
    // Three rows per sheet: the header and two data rows.
    let rows: Vec<Value> = (1..=5).map(|i| json!([i])).collect();
    let file = export(3, &["id"], &rows);

    let first = sheet(&file, 1).unwrap();
    assert!(first.contains(r#"<c r="A2"><v>1</v></c>"#), "{first}");
    assert!(first.contains(r#"<c r="A3"><v>2</v></c>"#), "{first}");
    assert!(!first.contains(r#"r="A4""#), "{first}");

    let second = sheet(&file, 2).unwrap();
    assert!(second.contains(r#"<t>id</t>"#), "{second}");
    assert!(second.contains(r#"state="frozen""#), "{second}");
    assert!(second.contains(r#"<c r="A2"><v>3</v></c>"#), "{second}");
    assert!(second.contains(r#"<c r="A3"><v>4</v></c>"#), "{second}");

    let third = sheet(&file, 3).unwrap();
    assert!(third.contains(r#"<c r="A2"><v>5</v></c>"#), "{third}");
    assert!(sheet(&file, 4).is_none());
}

#[test]
fn rows_per_sheet_defaults_to_excels_limit() {
    assert_eq!(super::XLSX_MAX_ROWS_PER_SHEET, 1_048_576);
}

#[test]
fn empty_stream_writes_a_workbook_with_one_empty_sheet() {
    let file = export(super::XLSX_MAX_ROWS_PER_SHEET, &["id"], &[]);
    let xml = sheet(&file, 1).unwrap();

    assert!(!xml.contains("<c "), "{xml}");
    assert!(sheet(&file, 2).is_none());
}

#[test]
fn text_longer_than_an_excel_cell_fails_with_a_clear_message() {
    let headers = names(&["notes"]);
    let mut out = Vec::new();
    let mut sink = XlsxSink::new(&mut out);

    let fits = "x".repeat(32_767);
    sink.write_row(&headers, &[json!(fits)]).unwrap();

    let too_long = "x".repeat(32_768);
    let error = sink.write_row(&headers, &[json!(too_long)]).unwrap_err();
    assert_eq!(
        error,
        "Row 2 of column \"notes\" holds 32768 characters, more than the 32767 an Excel cell can hold"
    );
}

#[test]
fn write_rows_to_xlsx_matches_the_streaming_sink() {
    let rows = vec![
        vec![json!(1), json!("Ada"), Value::Null],
        vec![json!(2), json!("Linus"), json!(true)],
    ];
    let mut out = Vec::new();
    write_rows_to_xlsx(&mut out, &names(&["id", "name", "active"]), &rows, None).unwrap();

    let streamed = export(
        super::XLSX_MAX_ROWS_PER_SHEET,
        &["id", "name", "active"],
        &[json!([1, "Ada", null]), json!([2, "Linus", true])],
    );
    assert_eq!(sheet(&out, 1), sheet(&streamed, 1));
}

#[test]
fn write_rows_to_xlsx_keeps_the_header_without_rows() {
    let mut out = Vec::new();
    write_rows_to_xlsx(&mut out, &names(&["id", "name"]), &[], None).unwrap();
    let xml = sheet(&out, 1).unwrap();

    assert!(
        xml.contains(r#"<c r="A1" s="1" t="inlineStr"><is><t>id</t></is></c>"#),
        "{xml}"
    );
    assert!(
        xml.contains(r#"<c r="B1" s="1" t="inlineStr"><is><t>name</t></is></c>"#),
        "{xml}"
    );
    assert!(!xml.contains(r#"<row r="2""#), "{xml}");
    assert!(sheet(&out, 2).is_none());
}

#[test]
fn start_with_headers_does_not_repeat_the_header() {
    let headers = names(&["id"]);
    let mut out = Vec::new();
    {
        let mut sink = XlsxSink::new(&mut out);
        sink.start_with_headers(&headers).unwrap();
        sink.write_row(&headers, &[json!(7)]).unwrap();
        sink.finish().unwrap();
    }
    let xml = sheet(&out, 1).unwrap();

    assert_eq!(xml.matches("<t>id</t>").count(), 1, "{xml}");
    assert!(xml.contains(r#"<c r="A2"><v>7</v></c>"#), "{xml}");
}

#[test]
fn byte_limit_bounds_the_worksheet_xml_actually_written() {
    // Cells whose XML is much larger than their value: long cell references,
    // escaped text, control characters, `_x` sequences and a 300-digit float.
    let headers = names(&["a<b", "c&d", "e"]);
    let rows: Vec<Value> = (0..200)
        .map(|i| json!([i, "<&>\r_x0041_", 1e300]))
        .chain(std::iter::once(json!([true, null, "plain"])))
        .collect();
    let mut out = Vec::new();
    let written;
    {
        let mut sink = XlsxSink::with_rows_per_sheet(&mut out, 50);
        for row in &rows {
            sink.write_row(&headers, row.as_array().unwrap()).unwrap();
        }
        written = sink.xml_bytes_written();
        sink.finish().unwrap();
    }

    let actual: usize = (1..=5)
        .filter_map(|i| sheet(&out, i))
        .map(|xml| xml.len())
        .sum();
    assert!(
        actual as u64 <= written,
        "estimated {written} bytes but the sheets hold {actual}"
    );
}

#[test]
fn byte_limit_fails_the_export_as_soon_as_it_is_exceeded() {
    let headers = names(&["name"]);
    let mut out = Vec::new();
    let mut sink = XlsxSink::new(&mut out).with_byte_limit(Some(4096));
    sink.write_row(&headers, &[json!("abc")]).unwrap();

    let error = sink
        .write_row(&headers, &[json!("x".repeat(4096))])
        .unwrap_err();
    assert_eq!(error, "Export exceeds the 4096 byte browser download limit");
}

#[test]
fn byte_limit_charges_the_xml_of_numbers_not_their_size_in_memory() {
    // 1e300 is 8 bytes as an f64 but 301 digits in the sheet XML.
    let headers = names(&["n"]);
    let mut out = Vec::new();
    let mut sink = XlsxSink::new(&mut out).with_byte_limit(Some(8192));
    let mut rows = 0;
    while sink.write_row(&headers, &[json!(1e300)]).is_ok() {
        rows += 1;
    }
    assert!(rows < 20, "{rows} rows of 1e300 fit in 8 KiB");
}

#[test]
fn write_rows_to_xlsx_applies_the_byte_limit() {
    let rows = vec![vec![json!("x".repeat(4096))]];
    let error = write_rows_to_xlsx(Vec::new(), &names(&["notes"]), &rows, Some(2048)).unwrap_err();
    assert_eq!(error, "Export exceeds the 2048 byte browser download limit");
}
