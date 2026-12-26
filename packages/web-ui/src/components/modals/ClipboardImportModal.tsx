import {useState, useEffect, useCallback, useMemo, useId, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {
    X,
    Clipboard,
    Loader2,
    AlertTriangle,
    CheckCircle2,
    Upload,
    ExternalLink,
    ChevronDown,
    ChevronRight,
    Rows,
    Table2,
} from 'lucide-react';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {
    readDataImportFile,
    isXlsxImportFile,
    prepareXlsxImportSource,
    callWithXlsxSource,
    xlsxPreviewToParsedData,
    DataImportFileError,
    DATA_IMPORT_EXTENSIONS,
    type PreparedXlsxImportSource,
} from '@/utils/dataImportFile';
import {toErrorMessage} from '@/utils/errors';
import {Modal} from '@/components/ui/Modal';
import {Select} from '@/components/ui/Select';
import {useDatabase} from '@/hooks/useDatabase';
import {useSettings} from '@/hooks/useSettings';
import {SchemaEditor, type SchemaColumn} from './ClipboardImport/SchemaEditor';
import {DataPreview} from './ClipboardImport/DataPreview';
import {TableNameInput} from './ClipboardImport/TableNameInput';
import {ParseSummary} from './ClipboardImport/ParseSummary';
import {ModeToggle} from './ClipboardImport/ModeToggle';
import {useDataTypes} from '@/hooks/useDataTypes';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {resolveCreateTableSchema} from '@/utils/createTable';
import {TABLE_TRANSFER_DEADLINE_MS} from '@/utils/tableTransfer';
import {
    IMPORT_ROW_MODES,
    autoMapColumns,
    importKeys,
    sameKeyColumns,
    unmappedKeyColumns,
    type ImportRowMode,
} from '@/utils/importRowModes';
import type {TableColumn} from '@/types/schema';
import {
    parseClipboardText,
    reParseWithHeaderOption,
    type ParsedClipboardData,
    type ClipboardFormat,
    type InferredColumn,
} from '@/utils/clipboardParser';

const FILE_FORMATS: Record<string, ClipboardFormat> = {
    csv: 'csv',
    tsv: 'tsv',
    json: 'json-array',
    md: 'markdown-table',
};

/** Readable input that yields no importable rows; shown as-is, without a read-error prefix. */
class NoImportDataError extends Error {}

type ImportMode = 'create' | 'append';
type IfExistsStrategy = 'fail' | 'append' | 'replace';

/** The columns and keys of the table at `destination`, once they have loaded. */
interface TargetTable {
    destination: string;
    columns: TableColumn[];
    keys: string[][];
}

const NO_TARGET: TargetTable = {destination: '', columns: [], keys: []};

/** The row mode and key chosen for the table at `destination`. */
interface RowChoice {
    destination: string;
    mode: ImportRowMode;
    // The columns of the chosen key, or null for the table's first key. Kept
    // by columns, not by position: a reload of the keys can reorder them.
    key: string[] | null;
}

const NO_ROW_CHOICE: RowChoice = {destination: '', mode: 'insert', key: null};

const NO_DATABASES: string[] = [];

/** Table names loaded for one connection and schema (`target`). */
interface LoadedTables {
    target: string;
    names: string[];
}

const NO_TABLES: LoadedTables = {target: '', names: []};

interface ClipboardImportModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** Called after the import with the schema (or database) it wrote to. */
    onSuccess: (schema: string | null) => void;
    /** Schema to import into; the active schema when omitted. */
    schema?: string | null;
    /** Databases to choose from when none is open; the import waits for a choice. */
    databases?: string[];
}

interface ImportResult {
    rows_inserted: number;
    rows_updated: number;
    rows_skipped: number;
    table_created: boolean;
}

export function ClipboardImportModal({
    isOpen,
    onClose,
    onSuccess,
    schema,
    databases = NO_DATABASES,
}: ClipboardImportModalProps) {
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const {t} = useTranslation();
    const titleId = useId();
    const descriptionId = useId();
    const errorId = useId();
    const databaseId = useId();
    const warningsId = useId();
    const {activeConnectionId, activeDriver, activeSchema} = useDatabase();
    const openSchema = resolveCreateTableSchema(schema, activeSchema);
    const [chosenDatabase, setChosenDatabase] = useState<string | null>(null);
    // Reset during render, not in an effect: each opening starts without a choice.
    const [wasOpen, setWasOpen] = useState(isOpen);
    if (wasOpen !== isOpen) {
        setWasOpen(isOpen);
        setChosenDatabase(null);
    }
    const needsDatabase = openSchema === null && databases.length > 0;
    const targetSchema = needsDatabase ? chosenDatabase : openSchema;
    const targetKnown = !needsDatabase || chosenDatabase !== null;
    const tablesTarget = JSON.stringify([activeConnectionId, targetSchema]);
    const {settings} = useSettings();
    const {dataTypes} = useDataTypes(activeDriver ?? undefined);

    const [rawText, setRawText] = useState<string>('');
    const [xlsxSource, setXlsxSource] = useState<PreparedXlsxImportSource | null>(null);
    const [xlsxSheets, setXlsxSheets] = useState<string[]>([]);
    const [selectedSheet, setSelectedSheet] = useState<string | null>(null);
    const [isSwitchingSheet, setIsSwitchingSheet] = useState(false);
    const [parsed, setParsed] = useState<ParsedClipboardData | null>(null);
    const [columns, setColumns] = useState<SchemaColumn[]>([]);
    const [tableName, setTableName] = useState('');
    const [importMode, setImportMode] = useState<ImportMode>('create');
    const [ifExists, setIfExists] = useState<IfExistsStrategy>('fail');
    const [loadedTables, setLoadedTables] = useState<LoadedTables>(NO_TABLES);
    // Another database's tables are not shown while this one's load.
    const existingTables =
        loadedTables.target === tablesTarget ? loadedTables.names : NO_TABLES.names;
    const [maximizedPane, setMaximizedPane] = useState<'schema' | 'preview' | null>(null);
    const [target, setTarget] = useState<TargetTable>(NO_TARGET);
    const [rowChoice, setRowChoice] = useState<RowChoice>(NO_ROW_CHOICE);

    const sourceRequest = useRef(0);
    const invalidateSource = useCallback(() => {
        sourceRequest.current++;
    }, []);
    const [fileName, setFileName] = useState<string | null>(null);
    const [lastSource, setLastSource] = useState<'clipboard' | 'file'>('clipboard');
    const [isLoadingFile, setIsLoadingFile] = useState(false);
    const [isLoadingClipboard, setIsLoadingClipboard] = useState(false);
    const [isImporting, setIsImporting] = useState(false);
    const [isAiLoading, setIsAiLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<ImportResult | null>(null);
    const [warningsExpanded, setWarningsExpanded] = useState(false);

    const toSchemaColumns = useCallback(
        async (inferred: InferredColumn[]): Promise<SchemaColumn[]> => {
            const base = inferred.map((c, i) => ({
                name: c.name,
                sourceName: c.sourceName,
                sqlType: c.sqlType,
                nullable: c.nullable,
                confidence: c.confidence,
                sampleValues: c.sampleValues,
                originalIndex: i,
                targetColumn: null as string | null,
            }));
            if (!activeDriver || inferred.length === 0) return base;
            try {
                const mapped = await client.call('map_inferred_column_types', {
                    driver: activeDriver,
                    connectionId: activeConnectionId ?? undefined,
                    kinds: inferred.map((c) => c.sqlType),
                });
                return base.map((c, i) => ({...c, sqlType: mapped[i] ?? c.sqlType}));
            } catch {
                return base;
            }
        },
        [client, activeDriver, activeConnectionId],
    );

    const tableExists = existingTables.some(
        (t) => t.toLowerCase() === tableName.toLowerCase() && tableName !== '',
    );

    const applyText = useCallback(
        async (text: string, id: number, name: string | null) => {
            if (id !== sourceRequest.current) return;
            if (!text.trim()) throw new NoImportDataError(t('clipboardImport.noData'));
            const result = parseClipboardText(
                text,
                name ? FILE_FORMATS[name.split('.').pop()?.toLowerCase() ?? ''] : undefined,
            );
            if (result.rowCount === 0) throw new NoImportDataError(t('clipboardImport.noData'));
            const mapped = await toSchemaColumns(result.inferredColumns);
            if (id !== sourceRequest.current) return;
            setRawText(text);
            setXlsxSource(null);
            setXlsxSheets([]);
            setSelectedSheet(null);
            setParsed(result);
            setColumns(mapped);
            setFileName(name);
            setError(null);
            setSuccess(null);
        },
        [t, toSchemaColumns],
    );

    const readClipboard = useCallback(async () => {
        const id = ++sourceRequest.current;
        setLastSource('clipboard');
        setIsLoadingClipboard(true);
        setIsLoadingFile(false);
        setIsSwitchingSheet(false);
        setError(null);
        try {
            await applyText((await platform.readClipboard()) ?? '', id, null);
        } catch {
            if (id === sourceRequest.current) setError(t('clipboardImport.noData'));
        } finally {
            if (id === sourceRequest.current) setIsLoadingClipboard(false);
        }
    }, [platform, t, applyText]);

    const readFile = useCallback(async () => {
        const id = ++sourceRequest.current;
        setIsLoadingFile(true);
        setIsLoadingClipboard(false);
        setIsSwitchingSheet(false);
        try {
            const file = await platform.chooseInputFile({
                filters: [
                    {name: t('clipboardImport.fileSource'), extensions: DATA_IMPORT_EXTENSIONS},
                ],
            });
            if (id !== sourceRequest.current || !file) return;
            setLastSource('file');
            if (isXlsxImportFile(file.name)) {
                const source = await prepareXlsxImportSource(client, platform, file);
                if (id !== sourceRequest.current) return;
                const preview = await client.call('preview_xlsx_import', {...source.request});
                if (id !== sourceRequest.current) return;
                if (preview.rowCount === 0 && preview.sheets.length <= 1) {
                    throw new NoImportDataError(t('clipboardImport.noData'));
                }
                const nextParsed = xlsxPreviewToParsedData(preview);
                const mapped = await toSchemaColumns(nextParsed.inferredColumns);
                if (id !== sourceRequest.current) return;
                setRawText('');
                setXlsxSource(source);
                setXlsxSheets(preview.sheets);
                setSelectedSheet(preview.selectedSheet);
                setParsed(nextParsed);
                setColumns(mapped);
                setFileName(file.name);
                setError(null);
                setSuccess(null);
            } else {
                const text = await readDataImportFile(file, platform);
                await applyText(text, id, file.name);
            }
        } catch (err) {
            if (id !== sourceRequest.current) return;
            setError(
                err instanceof DataImportFileError
                    ? t(
                          {
                              tooLarge: 'clipboardImport.fileTooLarge',
                              unsupported: 'clipboardImport.fileUnsupported',
                              notFile: 'clipboardImport.fileNotFile',
                          }[err.code],
                      )
                    : err instanceof NoImportDataError
                      ? err.message
                      : `${t('clipboardImport.fileReadError')}: ${toErrorMessage(err)}`,
            );
        } finally {
            if (id === sourceRequest.current) setIsLoadingFile(false);
        }
    }, [client, platform, t, applyText, toSchemaColumns]);

    const close = useCallback(() => {
        invalidateSource();
        onClose();
    }, [onClose, invalidateSource]);

    useEffect(() => {
        if (isOpen) {
            setTableName('');
            setError(null);
            setSuccess(null);
            setImportMode('create');
            setIfExists('fail');
            setWarningsExpanded(false);
            setMaximizedPane(null);
            setTarget(NO_TARGET);
            setRowChoice(NO_ROW_CHOICE);
            setRawText('');
            setParsed(null);
            setColumns([]);
            setFileName(null);
            setXlsxSource(null);
            setXlsxSheets([]);
            setSelectedSheet(null);
            setIsSwitchingSheet(false);
            readClipboard();
        }
        return invalidateSource;
    }, [isOpen, readClipboard, invalidateSource]);

    // Load the target's tables for conflict detection; apart from the reset so a
    // database choice keeps the form, and a stale reply is dropped.
    useEffect(() => {
        if (!isOpen || !activeConnectionId || !targetKnown) return;
        let current = true;
        client
            .call('get_tables', {
                connectionId: activeConnectionId,
                ...(targetSchema ? {schema: targetSchema} : {}),
            })
            .then((tables) => {
                if (current)
                    setLoadedTables({target: tablesTarget, names: tables.map((t) => t.name)});
            })
            .catch(() => {
                // Non-critical
            });
        return () => {
            current = false;
        };
    }, [isOpen, client, activeConnectionId, targetSchema, targetKnown, tablesTarget]);

    // The existing table an append writes to. The columns, keys and row mode
    // below belong to one destination, so a change of table never shows or
    // sends the previous table's keys while the new ones load.
    const destination =
        importMode === 'append' && tableExists && activeConnectionId
            ? JSON.stringify([activeConnectionId, targetSchema ?? null, tableName.trim()])
            : '';
    const loadedTarget =
        destination !== '' && target.destination === destination ? target : NO_TARGET;
    const targetColumns = loadedTarget.columns;
    const tableKeys = loadedTarget.keys;
    const rowMode = rowChoice.destination === destination ? rowChoice.mode : 'insert';
    const chosenKey = rowChoice.destination === destination ? rowChoice.key : null;
    // -1 when the chosen key is no longer among the table's keys (they were
    // reloaded without it): the user picks again before importing.
    const keyIndex =
        chosenKey === null ? 0 : tableKeys.findIndex((k) => sameKeyColumns(k, chosenKey));
    // A keyed mode keeps the key it starts with (the first one when none was
    // picked), so a reload that puts another key first doesn't switch it.
    const setRowMode = (mode: ImportRowMode) =>
        setRowChoice((c) => {
            const key = c.destination === destination ? c.key : null;
            return {
                destination,
                mode,
                key: key ?? (mode === 'insert' ? null : (tableKeys[0] ?? null)),
            };
        });
    const setKeyIndex = (index: number) =>
        setRowChoice((c) => ({
            destination,
            mode: c.destination === destination ? c.mode : 'insert',
            key: tableKeys[index] ?? null,
        }));

    // Fetch the columns and keys of the existing target table when append mode is active.
    useEffect(() => {
        if (!destination || !activeConnectionId) return;
        let cancelled = false;
        (async () => {
            const request = {
                connectionId: activeConnectionId,
                tableName: tableName.trim(),
                schema: targetSchema ?? undefined,
            };
            try {
                const [cols, indexes] = await Promise.all([
                    client.call('get_columns', request),
                    client.call('get_indexes', request).catch(() => []),
                ]);
                if (cancelled) return;
                setTarget({destination, columns: cols, keys: importKeys(cols, indexes)});
            } catch {
                if (cancelled) return;
                setTarget({destination, columns: [], keys: []});
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [client, destination, tableName, activeConnectionId, targetSchema]);

    // Auto-map parsed columns to target columns by name (the source header
    // first, then the sanitized name; exact before case-insensitive) when
    // entering append mode, when the target column list changes, or when
    // parsed columns are rebuilt (sheet switch, header toggle, or new source).
    useEffect(() => {
        if (importMode !== 'append' || targetColumns.length === 0 || !parsed) return;
        const targetNames = targetColumns.map((c) => c.name);
        setColumns((prev) => {
            // Only columns still to be mapped get a guess; the targets the
            // others already use stay theirs.
            const guesses = autoMapColumns(
                prev.map((c) =>
                    c.isNewColumn || c.targetColumn ? [] : [c.sourceName ?? c.name, c.name],
                ),
                targetNames,
                prev.flatMap((c) => (c.isNewColumn || !c.targetColumn ? [] : [c.targetColumn])),
            );
            return prev.map((c, i) => ({
                ...c,
                targetColumn: c.isNewColumn ? null : (c.targetColumn ?? guesses[i]),
            }));
        });
    }, [importMode, targetColumns, parsed]);

    // Auto-switch mode when table already exists
    useEffect(() => {
        if (tableExists && importMode === 'create') {
            setIfExists('append');
        }
    }, [tableExists, importMode]);

    // Column mappings and the loaded table belong to the old database; the pasted data stays.
    const chooseDatabase = useCallback(
        (database: string) => {
            if (database === chosenDatabase) return;
            setChosenDatabase(database);
            setTarget(NO_TARGET);
            setColumns((prev) =>
                prev.map((col) => ({...col, targetColumn: null, isNewColumn: false})),
            );
        },
        [chosenDatabase],
    );

    const handleColumnChange = useCallback((index: number, patch: Partial<SchemaColumn>) => {
        setColumns((prev) =>
            prev.map((col, i) => {
                if (i !== index) return col;
                const next = {...col, ...patch};
                // A renamed column is matched by the name the user gave it,
                // not by the header it came with.
                if (patch.name !== undefined && patch.name !== col.name)
                    next.sourceName = undefined;
                return next;
            }),
        );
    }, []);

    const handleDeleteColumns = useCallback((indices: number[]) => {
        const toRemove = new Set(indices);
        setColumns((prev) => prev.filter((_, i) => !toRemove.has(i)));
    }, []);

    const visibleHeaders = useMemo(() => columns.map((c) => c.name), [columns]);
    const visibleRows = useMemo(() => {
        if (!parsed) return [] as string[][];
        return parsed.rows.map((row) => columns.map((c) => row[c.originalIndex] ?? ''));
    }, [parsed, columns]);

    const handleSheetChange = useCallback(
        async (sheetName: string) => {
            if (!xlsxSource || sheetName === selectedSheet) return;
            const id = ++sourceRequest.current;
            setIsSwitchingSheet(true);
            setError(null);
            try {
                const {result: preview, source} = await callWithXlsxSource(
                    client,
                    xlsxSource,
                    (request) => client.call('preview_xlsx_import', {...request, sheetName}),
                );
                if (id !== sourceRequest.current) return;
                const nextParsed = xlsxPreviewToParsedData(preview);
                const mapped = await toSchemaColumns(nextParsed.inferredColumns);
                if (id !== sourceRequest.current) return;
                setXlsxSource(source);
                setXlsxSheets(preview.sheets);
                setSelectedSheet(preview.selectedSheet);
                setParsed(nextParsed);
                setColumns(mapped);
            } catch (err) {
                if (id === sourceRequest.current) {
                    setError(`${t('clipboardImport.fileReadError')}: ${toErrorMessage(err)}`);
                }
            } finally {
                if (id === sourceRequest.current) setIsSwitchingSheet(false);
            }
        },
        [xlsxSource, selectedSheet, client, toSchemaColumns, t],
    );

    const handleHeaderToggle = useCallback(
        async (hasHeader: boolean) => {
            if (!parsed) return;
            if (xlsxSource && selectedSheet) {
                const id = ++sourceRequest.current;
                setIsSwitchingSheet(true);
                setError(null);
                try {
                    const {result: preview, source} = await callWithXlsxSource(
                        client,
                        xlsxSource,
                        (request) =>
                            client.call('preview_xlsx_import', {
                                ...request,
                                sheetName: selectedSheet,
                                hasHeaderRow: hasHeader,
                            }),
                    );
                    if (id !== sourceRequest.current) return;
                    const nextParsed = xlsxPreviewToParsedData(preview);
                    const mapped = await toSchemaColumns(nextParsed.inferredColumns);
                    if (id !== sourceRequest.current) return;
                    setXlsxSource(source);
                    setParsed(nextParsed);
                    setColumns(mapped);
                } catch (err) {
                    if (id === sourceRequest.current) {
                        setError(`${t('clipboardImport.fileReadError')}: ${toErrorMessage(err)}`);
                    }
                } finally {
                    if (id === sourceRequest.current) setIsSwitchingSheet(false);
                }
                return;
            }
            if (!rawText) return;
            const id = ++sourceRequest.current;
            const reparsed = reParseWithHeaderOption(rawText, hasHeader, parsed);
            const mapped = await toSchemaColumns(reparsed.inferredColumns);
            if (id === sourceRequest.current) {
                setParsed(reparsed);
                setColumns(mapped);
            }
        },
        [parsed, rawText, xlsxSource, selectedSheet, client, toSchemaColumns, t],
    );

    const handleAiSuggest = useCallback(async () => {
        if (!settings.aiProvider || !parsed) return;
        setIsAiLoading(true);
        try {
            const name = await client.call('suggest_table_name', {
                req: {
                    provider: settings.aiProvider,
                    model: settings.aiModel || '',
                    headers: parsed.headers,
                    sample_rows: parsed.rows
                        .slice(0, 3)
                        .map((r) => r.map((cell) => (cell === '' ? 'NULL' : cell))),
                },
            });
            if (name) setTableName(name);
        } catch {
            // Silently fail AI suggestion
        } finally {
            setIsAiLoading(false);
        }
    }, [client, settings, parsed]);

    const rowModeAvailable = importMode === 'append' && tableExists && tableKeys.length > 0;
    // A keyed mode chosen for this destination, while its keys are not loaded
    // (still loading, or the reload failed) or the table has none. Sending the
    // import then would quietly turn it into an insert.
    const keyedChoiceUnavailable =
        destination !== '' &&
        rowChoice.destination === destination &&
        rowChoice.mode !== 'insert' &&
        !rowModeAvailable;
    const matchesByKey = rowModeAvailable && rowMode !== 'insert';
    const selectedKey = useMemo(() => tableKeys[keyIndex] ?? [], [tableKeys, keyIndex]);
    const chosenKeyGone = matchesByKey && keyIndex < 0;
    const missingKeyColumns = useMemo(
        () =>
            matchesByKey
                ? unmappedKeyColumns(
                      selectedKey,
                      columns
                          .filter((c) => !c.isNewColumn && c.targetColumn)
                          .map((c) => c.targetColumn as string),
                  )
                : [],
        [matchesByKey, selectedKey, columns],
    );

    const handleImport = useCallback(async () => {
        if (!activeConnectionId || !parsed || !tableName.trim() || columns.length === 0) return;

        setIsImporting(true);
        setError(null);
        setSuccess(null);

        try {
            // In append mode, keep columns mapped to an existing target OR flagged
            // as new (to be created via ALTER TABLE). In create mode, keep all.
            const activeColumns =
                importMode === 'append'
                    ? columns.filter((c) => c.isNewColumn || c.targetColumn)
                    : columns;

            const resolvedName = (col: SchemaColumn) =>
                importMode === 'append'
                    ? col.isNewColumn
                        ? col.name
                        : (col.targetColumn as string)
                    : col.name;

            const colDefs = activeColumns.map((col) => ({
                name: resolvedName(col),
                data_type: col.sqlType,
                is_nullable: col.nullable,
                is_pk: false,
                is_auto_increment: false,
                default_value: null,
            }));

            const addColumns =
                importMode === 'append'
                    ? columns
                          .filter((c) => c.isNewColumn)
                          .map((col) => ({
                              name: col.name,
                              data_type: col.sqlType,
                              is_nullable: col.nullable,
                              is_pk: false,
                              is_auto_increment: false,
                              default_value: null,
                          }))
                    : [];

            const byKey = matchesByKey && !chosenKeyGone && missingKeyColumns.length === 0;
            const row_mode: ImportRowMode = byKey ? rowMode : 'insert';
            const key_columns = byKey ? selectedKey : [];
            let result: ImportResult;
            if (xlsxSource && selectedSheet) {
                const req = {
                    connection_id: activeConnectionId,
                    table_name: tableName.trim(),
                    schema: targetSchema ?? null,
                    sheet_name: selectedSheet,
                    has_header_row: parsed.hasHeaderRow,
                    column_indices: activeColumns.map((col) => col.originalIndex),
                    columns: colDefs,
                    create_table: importMode === 'create',
                    if_exists: tableExists ? ifExists : 'fail',
                    add_columns: addColumns,
                    row_mode,
                    key_columns,
                };
                const imported = await callWithXlsxSource(client, xlsxSource, (request) =>
                    client.call(
                        'execute_xlsx_import',
                        {...request, req},
                        {deadlineMs: TABLE_TRANSFER_DEADLINE_MS},
                    ),
                );
                setXlsxSource(imported.source);
                result = imported.result;
            } else {
                result = await client.call('execute_clipboard_import', {
                    req: {
                        connection_id: activeConnectionId,
                        table_name: tableName.trim(),
                        schema: targetSchema ?? null,
                        columns: colDefs,
                        rows: parsed.rows.map((row) =>
                            activeColumns.map((col) => {
                                const cell = row[col.originalIndex];
                                return cell === '' || cell === undefined ? null : cell;
                            }),
                        ),
                        create_table: importMode === 'create',
                        if_exists: tableExists ? ifExists : 'fail',
                        add_columns: addColumns,
                        row_mode,
                        key_columns,
                    },
                });
            }

            setSuccess(result);
            onSuccess(targetSchema);
        } catch (e) {
            setError(String(e));
        } finally {
            setIsImporting(false);
        }
    }, [
        client,
        activeConnectionId,
        parsed,
        tableName,
        columns,
        importMode,
        ifExists,
        tableExists,
        targetSchema,
        xlsxSource,
        selectedSheet,
        onSuccess,
        matchesByKey,
        missingKeyColumns,
        chosenKeyGone,
        rowMode,
        selectedKey,
    ]);

    const mappedColumnsCount =
        importMode === 'append'
            ? columns.filter((c) => c.isNewColumn || c.targetColumn).length
            : columns.length;
    const appendModeBlocked = importMode === 'append' && !tableExists;
    const selectedModeHint =
        importMode === 'append'
            ? t('clipboardImport.modeAppendHint')
            : t('clipboardImport.modeCreateHint');
    const describedBy = [
        descriptionId,
        error ? errorId : null,
        parsed?.warnings.length ? warningsId : null,
    ]
        .filter(Boolean)
        .join(' ');
    const canImport =
        targetKnown &&
        !!parsed &&
        parsed.rowCount > 0 &&
        tableName.trim() !== '' &&
        mappedColumnsCount > 0 &&
        !appendModeBlocked &&
        missingKeyColumns.length === 0 &&
        !chosenKeyGone &&
        !keyedChoiceUnavailable &&
        !isImporting &&
        !isLoadingClipboard &&
        !isLoadingFile &&
        !isSwitchingSheet;

    return (
        <Modal
            fullScreenOnCompact
            isOpen={isOpen}
            onClose={close}
            overlayClassName="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] px-4 py-6"
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={describedBy || undefined}
                aria-busy={isLoadingClipboard || isLoadingFile || isImporting}
                className="bg-elevated rounded-xl shadow-2xl w-full max-w-[1040px] border border-strong flex flex-col max-h-[90vh] overflow-hidden"
            >
                <div className="relative flex items-start justify-between gap-4 px-5 py-4 border-b border-default bg-gradient-to-br from-accent-primary/10 via-base to-base">
                    <div className="flex min-w-0 flex-1 gap-3">
                        <div className="self-start bg-accent-primary/15 p-2.5 rounded-lg ring-1 ring-accent-primary/20 shadow-inner shrink-0">
                            <Clipboard className="text-accent" size={20} />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col gap-2">
                            <div className="min-w-0">
                                <h2
                                    id={titleId}
                                    className="text-base font-semibold text-primary leading-tight"
                                >
                                    {t('clipboardImport.title')}
                                </h2>
                                <p
                                    id={descriptionId}
                                    className="text-[11px] text-muted leading-relaxed"
                                >
                                    {t('clipboardImport.subtitle')}
                                </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                <div className="inline-flex items-center gap-1.5 rounded-full border border-accent-primary/25 bg-accent-primary/10 px-2.5 py-1 text-[11px] text-accent">
                                    <Clipboard size={12} className="shrink-0" />
                                    <span>{selectedModeHint}</span>
                                </div>
                                {parsed && (
                                    <>
                                        <div className="inline-flex items-center gap-1.5 rounded-full border border-default bg-base/70 px-2.5 py-1 text-[11px] text-secondary">
                                            <Table2 size={12} className="text-accent shrink-0" />
                                            <span className="text-primary font-medium">
                                                {columns.length}
                                            </span>
                                            <span>{t('clipboardImport.columnsLabel')}</span>
                                        </div>
                                        <div className="inline-flex items-center gap-1.5 rounded-full border border-default bg-base/70 px-2.5 py-1 text-[11px] text-secondary">
                                            <Rows
                                                size={12}
                                                className="text-accent-success shrink-0"
                                            />
                                            <span className="text-primary font-medium">
                                                {parsed.rowCount}
                                            </span>
                                            <span>{t('clipboardImport.rowsLabel')}</span>
                                        </div>
                                        {parsed.warnings.length > 0 && (
                                            <div className="inline-flex items-center gap-1.5 rounded-full border border-accent-warning/30 bg-accent-warning/10 px-2.5 py-1 text-[11px] text-accent-warning">
                                                <AlertTriangle size={12} className="shrink-0" />
                                                <span>
                                                    {t('clipboardImport.warningsCount', {
                                                        count: parsed.warnings.length,
                                                    })}
                                                </span>
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={close}
                        aria-label={t('common.close', {defaultValue: 'Close'})}
                        className="text-muted hover:text-primary transition-colors p-1.5 rounded-md hover:bg-surface-secondary/50 shrink-0"
                    >
                        <X size={18} />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto flex flex-col p-4 md:p-5 gap-4 min-h-0">
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={readClipboard}
                            disabled={isImporting || isAiLoading}
                            aria-pressed={!fileName}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-default text-sm text-secondary hover:bg-surface-secondary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            <Clipboard size={14} />
                            {t('clipboardImport.clipboardSource')}
                        </button>
                        <button
                            type="button"
                            onClick={readFile}
                            disabled={isImporting || isAiLoading || isLoadingFile}
                            aria-pressed={!!fileName}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-default text-sm text-secondary hover:bg-surface-secondary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            <Upload size={14} />
                            {t('clipboardImport.fileSource')}
                        </button>
                        {fileName && (
                            <span
                                className="text-xs text-secondary truncate max-w-64"
                                title={fileName}
                            >
                                {fileName}
                            </span>
                        )}
                        <p className="w-full text-xs text-muted">{t('clipboardImport.fileHint')}</p>
                    </div>
                    {isLoadingClipboard || isLoadingFile ? (
                        <div
                            role="status"
                            className="flex items-center justify-center h-40 gap-3 text-secondary"
                        >
                            <Loader2 size={20} className="animate-spin" />
                            <span className="text-sm">{t('common.loading')}</span>
                        </div>
                    ) : error && !parsed ? (
                        <div className="flex flex-col items-center justify-center h-40 gap-3 text-center">
                            <AlertTriangle size={32} className="text-accent-warning" />
                            <p className="text-sm text-secondary">{error}</p>
                            <button
                                type="button"
                                onClick={lastSource === 'file' ? readFile : readClipboard}
                                className="text-xs text-accent hover:underline"
                            >
                                {t('clipboardImport.retry')}
                            </button>
                        </div>
                    ) : success ? (
                        <SuccessState result={success} tableName={tableName} onClose={close} />
                    ) : parsed ? (
                        <>
                            <ParseSummary
                                format={parsed.format}
                                rowCount={parsed.rowCount}
                                columnCount={columns.length}
                                activeDriver={activeDriver}
                                hasHeaderRow={parsed.hasHeaderRow}
                                onToggleHeader={handleHeaderToggle}
                                sheets={xlsxSource ? xlsxSheets : undefined}
                                selectedSheet={selectedSheet}
                                onSelectSheet={handleSheetChange}
                                isLoadingSheet={isSwitchingSheet}
                            />

                            <section className="flex flex-col gap-3 shrink-0 rounded-xl border border-default bg-base/40 p-3 md:p-4">
                                <StepHeader number={1} label={t('clipboardImport.stepConfigure')} />
                                <div className="grid gap-3 lg:grid-cols-12">
                                    <div className="lg:col-span-5 rounded-lg border border-default bg-base/60 p-3">
                                        <label className="block text-xs uppercase font-bold text-muted mb-2">
                                            {t('clipboardImport.mode')}
                                        </label>
                                        <ModeToggle value={importMode} onChange={setImportMode} />
                                    </div>

                                    <div className="lg:col-span-7 rounded-lg border border-default bg-base/60 p-3 flex flex-col gap-3">
                                        {needsDatabase && (
                                            <div>
                                                <label
                                                    htmlFor={databaseId}
                                                    className="block text-xs uppercase font-bold text-muted mb-2"
                                                >
                                                    {t('clipboardImport.database')}
                                                </label>
                                                <Select
                                                    id={databaseId}
                                                    value={chosenDatabase}
                                                    options={databases}
                                                    onChange={chooseDatabase}
                                                    placeholder={t(
                                                        'clipboardImport.selectDatabasePlaceholder',
                                                    )}
                                                    searchPlaceholder={t('common.search')}
                                                    noResultsLabel={t('common.noResults')}
                                                    hasError={!chosenDatabase}
                                                />
                                            </div>
                                        )}
                                        <div>
                                            {importMode === 'create' ? (
                                                <TableNameInput
                                                    value={tableName}
                                                    onChange={setTableName}
                                                    tableExists={tableExists}
                                                    aiEnabled={!!settings.aiProvider}
                                                    aiLoading={isAiLoading}
                                                    onAiSuggest={handleAiSuggest}
                                                />
                                            ) : (
                                                <>
                                                    <label className="block text-xs uppercase font-bold text-muted mb-2">
                                                        {t('clipboardImport.tableName')}
                                                    </label>
                                                    <Select
                                                        value={tableName || null}
                                                        options={existingTables}
                                                        onChange={setTableName}
                                                        placeholder={t(
                                                            'clipboardImport.selectTablePlaceholder',
                                                        )}
                                                        searchPlaceholder={t('common.search')}
                                                        noResultsLabel={t('common.noResults')}
                                                        hasError={!tableName || !tableExists}
                                                    />
                                                </>
                                            )}
                                        </div>

                                        <div className="rounded-lg border border-accent-primary/20 bg-accent-primary/5 px-3 py-2 text-xs text-secondary">
                                            <span className="text-primary font-medium">
                                                {selectedModeHint}
                                            </span>
                                        </div>

                                        {rowModeAvailable && (
                                            <div className="flex flex-col gap-2">
                                                <label className="block text-xs uppercase font-bold text-muted">
                                                    {t('clipboardImport.rowMode')}
                                                </label>
                                                <Select
                                                    value={rowMode}
                                                    options={IMPORT_ROW_MODES}
                                                    onChange={(v) => setRowMode(v as ImportRowMode)}
                                                    searchable={false}
                                                    ariaLabel={t('clipboardImport.rowMode')}
                                                    labels={{
                                                        insert: t('clipboardImport.rowModeInsert'),
                                                        update: t('clipboardImport.rowModeUpdate'),
                                                        upsert: t('clipboardImport.rowModeUpsert'),
                                                        skip: t('clipboardImport.rowModeSkip'),
                                                    }}
                                                />
                                                {matchesByKey &&
                                                    (tableKeys.length > 1 || chosenKeyGone ? (
                                                        <Select
                                                            value={
                                                                keyIndex < 0 ? '' : String(keyIndex)
                                                            }
                                                            options={tableKeys.map((_, i) =>
                                                                String(i),
                                                            )}
                                                            onChange={(v) => setKeyIndex(Number(v))}
                                                            placeholder={t(
                                                                'clipboardImport.matchKeyPlaceholder',
                                                            )}
                                                            searchable={false}
                                                            ariaLabel={t(
                                                                'clipboardImport.matchKey',
                                                            )}
                                                            labels={Object.fromEntries(
                                                                tableKeys.map((k, i) => [
                                                                    String(i),
                                                                    t(
                                                                        'clipboardImport.matchKeyOption',
                                                                        {
                                                                            columns: k.join(', '),
                                                                        },
                                                                    ),
                                                                ]),
                                                            )}
                                                        />
                                                    ) : (
                                                        <span className="text-xs text-secondary">
                                                            {t('clipboardImport.matchKeyOption', {
                                                                columns: selectedKey.join(', '),
                                                            })}
                                                        </span>
                                                    ))}
                                                {chosenKeyGone && (
                                                    <div className="flex items-center gap-2 text-xs text-accent-warning">
                                                        <AlertTriangle
                                                            size={12}
                                                            className="shrink-0"
                                                        />
                                                        <span>
                                                            {t('clipboardImport.matchKeyGone')}
                                                        </span>
                                                    </div>
                                                )}
                                                {missingKeyColumns.length > 0 && (
                                                    <div className="flex items-center gap-2 text-xs text-accent-warning">
                                                        <AlertTriangle
                                                            size={12}
                                                            className="shrink-0"
                                                        />
                                                        <span>
                                                            {t('clipboardImport.keyNotMapped', {
                                                                columns:
                                                                    missingKeyColumns.join(', '),
                                                            })}
                                                        </span>
                                                    </div>
                                                )}
                                            </div>
                                        )}

                                        {tableExists && importMode === 'create' && (
                                            <div className="flex flex-col gap-2 rounded-lg border border-accent-warning/30 bg-accent-warning/10 px-3 py-3">
                                                <div className="flex items-center gap-2 text-accent-warning">
                                                    <AlertTriangle size={14} className="shrink-0" />
                                                    <span className="text-xs font-medium">
                                                        {t('clipboardImport.tableExists')}
                                                    </span>
                                                </div>
                                                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                                                    <span className="text-[11px] text-accent-warning/90 shrink-0">
                                                        {t('clipboardImport.onConflict')}:
                                                    </span>
                                                    <div className="min-w-0 flex-1">
                                                        <Select
                                                            value={ifExists}
                                                            options={['fail', 'append', 'replace']}
                                                            onChange={(v) =>
                                                                setIfExists(v as IfExistsStrategy)
                                                            }
                                                            searchable={false}
                                                            hasError
                                                            labels={{
                                                                fail: t(
                                                                    'clipboardImport.conflictFail',
                                                                ),
                                                                append: t(
                                                                    'clipboardImport.conflictAppend',
                                                                ),
                                                                replace: t(
                                                                    'clipboardImport.conflictReplace',
                                                                ),
                                                            }}
                                                        />
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </section>

                            <section
                                className={`flex flex-col gap-3 flex-1 shrink-0 overflow-hidden rounded-xl border border-default bg-base/40 p-3 md:p-4 ${maximizedPane ? 'min-h-[320px]' : 'min-h-[600px] xl:min-h-[320px]'}`}
                            >
                                <StepHeader number={2} label={t('clipboardImport.stepReview')} />
                                <div className="flex flex-col xl:flex-row gap-3 flex-1 min-h-0 overflow-hidden">
                                    {maximizedPane !== 'preview' && (
                                        <div className="flex-1 min-h-[260px] xl:min-h-0 overflow-hidden flex flex-col">
                                            <SchemaEditor
                                                key={columns.length}
                                                columns={columns}
                                                availableTypes={dataTypes?.types ?? []}
                                                onColumnChange={handleColumnChange}
                                                onDeleteColumns={handleDeleteColumns}
                                                isMaximized={maximizedPane === 'schema'}
                                                onToggleMaximize={() =>
                                                    setMaximizedPane((m) =>
                                                        m === 'schema' ? null : 'schema',
                                                    )
                                                }
                                                targetColumnOptions={
                                                    importMode === 'append' && tableExists
                                                        ? targetColumns.map((c) => c.name)
                                                        : undefined
                                                }
                                            />
                                        </div>
                                    )}
                                    {maximizedPane !== 'schema' && (
                                        <div className="flex-1 min-h-[240px] xl:min-h-0 overflow-hidden flex flex-col">
                                            <DataPreview
                                                headers={visibleHeaders}
                                                rows={visibleRows}
                                                rowCount={parsed.rowCount}
                                                isMaximized={maximizedPane === 'preview'}
                                                onToggleMaximize={() =>
                                                    setMaximizedPane((m) =>
                                                        m === 'preview' ? null : 'preview',
                                                    )
                                                }
                                            />
                                        </div>
                                    )}
                                </div>
                            </section>

                            {parsed.warnings.length > 0 && (
                                <div
                                    id={warningsId}
                                    className="border border-accent-warning/30 bg-accent-warning/5 rounded-lg overflow-hidden shrink-0"
                                >
                                    <button
                                        type="button"
                                        onClick={() => setWarningsExpanded((v) => !v)}
                                        aria-expanded={warningsExpanded}
                                        aria-controls={`${warningsId}-panel`}
                                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-accent-warning hover:bg-accent-warning/10 transition-colors"
                                    >
                                        {warningsExpanded ? (
                                            <ChevronDown size={14} className="shrink-0" />
                                        ) : (
                                            <ChevronRight size={14} className="shrink-0" />
                                        )}
                                        <AlertTriangle size={12} className="shrink-0" />
                                        <span className="font-medium">
                                            {t('clipboardImport.warningsCount', {
                                                count: parsed.warnings.length,
                                            })}
                                        </span>
                                    </button>
                                    {warningsExpanded && (
                                        <div
                                            id={`${warningsId}-panel`}
                                            className="max-h-32 overflow-y-auto px-3 pb-2 pt-1 flex flex-col gap-1 border-t border-accent-warning/20"
                                        >
                                            {parsed.warnings.map((w, i) => (
                                                <div
                                                    key={i}
                                                    className="flex items-start gap-2 text-xs text-accent-warning/90"
                                                >
                                                    <span className="text-accent-warning/60 mt-0.5">
                                                        •
                                                    </span>
                                                    <span>{w}</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {error && (
                                <div
                                    id={errorId}
                                    role="alert"
                                    className="flex items-center gap-2 text-xs text-error-text bg-error-bg border border-error-border p-3 rounded-lg shrink-0"
                                >
                                    <AlertTriangle size={14} className="shrink-0" />
                                    {error}
                                </div>
                            )}
                        </>
                    ) : null}
                </div>

                {parsed && !success && (
                    <div className="px-4 md:px-5 py-3 border-t border-default bg-gradient-to-t from-base to-base/70 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex flex-col gap-1">
                            <span className="text-xs text-muted">
                                {parsed.rowCount > 0
                                    ? t('clipboardImport.rowsTotal', {count: parsed.rowCount})
                                    : t('clipboardImport.noData')}
                            </span>
                            {appendModeBlocked && (
                                <span className="text-[11px] text-accent-warning">
                                    {t('clipboardImport.selectTablePlaceholder')}
                                </span>
                            )}
                        </div>
                        <div className="flex gap-2 self-end sm:self-auto">
                            <button
                                type="button"
                                onClick={close}
                                className="px-4 py-2 text-secondary hover:text-primary hover:bg-surface-secondary/50 rounded-lg transition-colors text-sm"
                            >
                                {t('common.cancel')}
                            </button>
                            <button
                                type="button"
                                onClick={handleImport}
                                disabled={!canImport}
                                className="bg-gradient-to-br from-accent-primary to-accent-primary hover:from-accent-primary hover:to-accent-primary disabled:from-accent-primary/25 disabled:to-accent-primary/25 disabled:opacity-60 disabled:cursor-not-allowed text-inverse px-5 py-2 rounded-lg font-medium text-sm flex items-center gap-2 shadow-lg shadow-accent-primary/15 transition-all"
                            >
                                {isImporting ? (
                                    <Loader2 size={16} className="animate-spin" />
                                ) : (
                                    <Upload size={16} />
                                )}
                                {isImporting
                                    ? t('clipboardImport.importing')
                                    : t('clipboardImport.import', {count: parsed.rowCount})}
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </Modal>
    );
}

interface StepHeaderProps {
    number: number;
    label: string;
}

function StepHeader({number, label}: StepHeaderProps) {
    return (
        <div className="flex items-center gap-2 min-w-0">
            <span className="flex items-center justify-center w-6 h-6 rounded-full bg-gradient-to-br from-accent-primary/30 to-accent-primary/20 border border-accent-primary/40 text-[11px] font-bold text-accent shadow-inner shrink-0">
                {number}
            </span>
            <span className="text-xs font-semibold text-primary uppercase tracking-wider truncate">
                {label}
            </span>
            <div className="flex-1 h-px bg-gradient-to-r from-default to-transparent" />
        </div>
    );
}

interface SuccessStateProps {
    result: ImportResult;
    tableName: string;
    onClose: () => void;
}

function SuccessState({result, tableName, onClose}: SuccessStateProps) {
    const {t} = useTranslation();
    return (
        <div
            className="flex flex-col items-center justify-center h-48 gap-4 text-center"
            role="status"
            aria-live="polite"
        >
            <CheckCircle2 size={40} className="text-accent-success" />
            <div>
                <p className="text-sm font-medium text-primary">
                    {result.rows_updated || result.rows_skipped
                        ? t('clipboardImport.successByKey', {
                              table: tableName,
                              inserted: result.rows_inserted,
                              updated: result.rows_updated,
                              skipped: result.rows_skipped,
                          })
                        : t('clipboardImport.success', {
                              count: result.rows_inserted,
                              table: tableName,
                          })}
                </p>
                {result.table_created && (
                    <p className="text-xs text-muted mt-1">{t('clipboardImport.tableCreated')}</p>
                )}
            </div>
            <button
                type="button"
                onClick={onClose}
                className="flex items-center gap-2 px-4 py-2 bg-accent-success/15 hover:bg-accent-success/25 border border-accent-success/20 text-accent-success rounded-lg text-sm transition-colors"
            >
                <ExternalLink size={14} />
                {t('clipboardImport.openTable')}
            </button>
        </div>
    );
}
