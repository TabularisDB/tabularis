/**
 * Visual Query Builder - SQL Generation Utilities
 * Pure functions for generating SQL from visual query state
 */

import {formatSqlIdentifier, quoteTableRef} from './identifiers';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';

/** Driver argument accepted throughout this module: a bare driver id
 * string, a resolved manifest, or a bare capabilities object. Capability-
 * driven when available (issue #614): a postgres-compatible driver
 * registered under a different id (e.g. a standalone PostgreSQL plugin) is
 * quoted the same as the builtin "postgres" driver. */
type DriverArg = string | PluginManifest | DriverCapabilities | null | undefined;

export interface TableNodeData {
    label: string;
    schema?: string | null;
    columns: {name: string; type: string}[];
    selectedColumns: Record<string, boolean>;
    columnAggregations?: Record<string, ColumnAggregation>;
    columnAliases?: Record<string, ColumnAlias>;
}

export interface ColumnAggregation {
    function?: 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT_DISTINCT';
    alias?: string;
    order?: number;
}

export interface ColumnAlias {
    alias?: string;
    order?: number;
}

export interface WhereCondition {
    id: string;
    column: string;
    operator: string;
    value: string;
    logicalOperator: 'AND' | 'OR';
    isAggregate: boolean;
}

export interface OrderByClause {
    id: string;
    column: string;
    direction: 'ASC' | 'DESC';
}

export interface JoinEdgeData {
    joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL OUTER' | 'CROSS';
}

export interface QueryNode {
    id: string;
    data: TableNodeData;
}

export interface QueryEdge {
    id: string;
    source: string;
    target: string;
    sourceHandle?: string;
    targetHandle?: string;
    data?: JoinEdgeData;
}

export interface SelectedColumn {
    expr: string;
    order: number;
    colName: string;
}

function formatTableRef(tableName: string, driver: DriverArg): string {
    return tableName
        .split('.')
        .map((part) => formatSqlIdentifier(part, driver))
        .join('.');
}

function formatColumnRef(alias: string, column: string, driver: DriverArg): string {
    return `${alias}.${formatSqlIdentifier(column, driver)}`;
}

function formatGeneratedColumnRef(column: string, driver: DriverArg): string {
    const [alias, ...nameParts] = column.split('.');
    if (nameParts.length === 0) return formatSqlIdentifier(column, driver);
    return `${alias}.${formatSqlIdentifier(nameParts.join('.'), driver)}`;
}

function formatAggregateArgument(argument: string, driver: DriverArg): string {
    const trimmed = argument.trim();
    if (
        trimmed === '*' ||
        trimmed.includes('"') ||
        trimmed.includes('`') ||
        trimmed.includes('/') ||
        /[\s(),+\-*]/.test(trimmed)
    ) {
        return argument;
    }

    return argument.replace(trimmed, formatGeneratedColumnRef(trimmed, driver));
}

function formatHavingColumnRef(column: string, driver: DriverArg): string {
    const aggregateMatch = column.match(/^([A-Z_][A-Z0-9_]*)\((.*)\)$/i);
    if (!aggregateMatch) return formatGeneratedColumnRef(column, driver);

    const [, aggregateFunction, argument] = aggregateMatch;
    const distinctMatch = argument.match(/^(\s*DISTINCT\s+)(.+)$/i);
    if (distinctMatch) {
        const [, distinctPrefix, distinctArgument] = distinctMatch;
        return `${aggregateFunction}(${distinctPrefix}${formatAggregateArgument(distinctArgument, driver)})`;
    }

    return `${aggregateFunction}(${formatAggregateArgument(argument, driver)})`;
}

function formatAlias(alias: string, driver: DriverArg): string {
    return formatSqlIdentifier(alias, driver);
}

/**
 * Collects tables and their aliases from nodes
 */
export function collectTableAliases(nodes: QueryNode[]): Record<string, string> {
    const aliases: Record<string, string> = {};
    nodes.forEach((node, index) => {
        aliases[node.id] = `t${index + 1}`;
    });
    return aliases;
}

/**
 * Generates table list with aliases
 */
function formatNodeTableRef(data: TableNodeData, driver?: DriverArg): string {
    if (!data.schema) return formatTableRef(data.label, driver);
    return quoteTableRef(data.label, driver, data.schema);
}

export function generateTableList(
    nodes: QueryNode[],
    aliases: Record<string, string>,
    driver?: DriverArg,
): string[] {
    return nodes.map((node) => {
        const tableName = formatNodeTableRef(node.data, driver);
        const alias = aliases[node.id];
        return `${tableName} ${alias}`;
    });
}

/**
 * Collects selected columns with their expressions and ordering
 */
export function collectSelectedColumns(
    nodes: QueryNode[],
    aliases: Record<string, string>,
    driver?: DriverArg,
): {columns: SelectedColumn[]; hasAggregation: boolean; nonAggregatedCols: string[]} {
    const selectedColsWithOrder: SelectedColumn[] = [];
    const nonAggregatedCols: string[] = [];
    let hasAggregation = false;

    nodes.forEach((node) => {
        const data = node.data;
        const alias = aliases[node.id];

        if (data.selectedColumns) {
            Object.entries(data.selectedColumns).forEach(([col, isChecked]) => {
                if (isChecked) {
                    const agg = data.columnAggregations?.[col];
                    const colAlias = data.columnAliases?.[col];
                    const columnRef = formatColumnRef(alias, col, driver);
                    let colExpr = columnRef;
                    let order = 999;

                    if (agg?.function) {
                        hasAggregation = true;
                        if (agg.function === 'COUNT_DISTINCT') {
                            colExpr = `COUNT(DISTINCT ${columnRef})`;
                        } else {
                            colExpr = `${agg.function}(${columnRef})`;
                        }

                        if (agg?.alias) {
                            colExpr += ` AS ${formatAlias(agg.alias, driver)}`;
                        }

                        if (agg?.order !== undefined) {
                            order = agg.order;
                        }
                    } else {
                        nonAggregatedCols.push(columnRef);

                        if (colAlias?.alias) {
                            colExpr += ` AS ${formatAlias(colAlias.alias, driver)}`;
                        }

                        if (colAlias?.order !== undefined) {
                            order = colAlias.order;
                        }
                    }

                    selectedColsWithOrder.push({expr: colExpr, order, colName: col});
                }
            });
        }
    });

    return {columns: selectedColsWithOrder, hasAggregation, nonAggregatedCols};
}

/**
 * Sorts columns by their order property
 */
export function sortColumnsByOrder(columns: SelectedColumn[]): SelectedColumn[] {
    return [...columns].sort((a, b) => a.order - b.order);
}

/**
 * Generates the SELECT clause
 */
export function generateSelectClause(columns: SelectedColumn[]): string {
    const sorted = sortColumnsByOrder(columns);
    const colExprs = sorted.map((c) => c.expr);
    return colExprs.length > 0 ? `  ${colExprs.join(',\n  ')}` : '  *';
}

/**
 * The join type to write when `newId` is joined to the tables before it. A connection reads
 * `source JOIN target`, so LEFT and RIGHT swap when its source is the table being joined.
 */
function joinTypeFor(edge: QueryEdge, newId: string): JoinEdgeData['joinType'] {
    const joinType = edge.data?.joinType || 'INNER';
    if (edge.source !== newId) return joinType;
    if (joinType === 'LEFT') return 'RIGHT';
    if (joinType === 'RIGHT') return 'LEFT';
    return joinType;
}

/**
 * Generates the FROM clause with JOINs
 */
export function generateFromClause(
    nodes: QueryNode[],
    edges: QueryEdge[],
    aliases: Record<string, string>,
    driver?: DriverArg,
): string {
    if (nodes.length === 0) return '';

    const tableList = generateTableList(nodes, aliases, driver);

    if (edges.length === 0) {
        return '\nFROM\n  ' + tableList.join(',\n  ');
    }

    const processedNodes = new Set<string>();
    const fromItems: string[] = [];
    let remainingEdges = [...edges];
    const joinsNewTable = (edge: QueryEdge) =>
        processedNodes.has(edge.source) !== processedNodes.has(edge.target);

    // Each group of connected tables is one FROM item, starting at its first table.
    nodes.forEach((firstNode, index) => {
        if (processedNodes.has(firstNode.id)) return;
        processedNodes.add(firstNode.id);
        let item = tableList[index];
        let joinEdge: QueryEdge | undefined;

        while ((joinEdge = remainingEdges.find(joinsNewTable))) {
            const newId = processedNodes.has(joinEdge.source) ? joinEdge.target : joinEdge.source;
            const newIndex = nodes.findIndex((node) => node.id === newId);
            if (newIndex === -1) {
                remainingEdges = remainingEdges.filter((edge) => edge !== joinEdge);
                continue;
            }

            // Two tables can be connected more than once (a composite key), and tables can be
            // connected in a circle: every connection to a table already joined is a condition.
            const newEdges = remainingEdges.filter(
                (edge) => joinsNewTable(edge) && (edge.source === newId || edge.target === newId),
            );
            // A CROSS join takes no ON clause, so its connection is not a condition.
            const conditionEdges = newEdges.filter((edge) => edge.data?.joinType !== 'CROSS');
            const conditions = conditionEdges.map(
                (edge) =>
                    `${formatColumnRef(aliases[edge.source], edge.sourceHandle ?? '', driver)} = ${formatColumnRef(aliases[edge.target], edge.targetHandle ?? '', driver)}`,
            );
            item +=
                conditions.length === 0
                    ? `\nCROSS JOIN ${tableList[newIndex]}`
                    : `\n${joinTypeFor(conditionEdges[0], newId)} JOIN ${tableList[newIndex]} ON ${conditions.join(' AND ')}`;
            processedNodes.add(newId);
            remainingEdges = remainingEdges.filter((edge) => !newEdges.includes(edge));
        }

        fromItems.push(item);
    });

    return '\nFROM\n  ' + fromItems.join(',\n  ');
}

/**
 * Generates WHERE clause for non-aggregate conditions
 */
export function generateWhereClause(conditions: WhereCondition[], driver?: DriverArg): string {
    const normalConditions = conditions.filter((c) => !c.isAggregate && c.column && c.value);

    if (normalConditions.length === 0) return '';

    const clauses = normalConditions.map((c, idx) => {
        const condition = `${formatGeneratedColumnRef(c.column, driver)} ${c.operator} ${c.value}`;
        return idx === 0 ? condition : `${c.logicalOperator} ${condition}`;
    });

    return '\nWHERE\n  ' + clauses.join('\n  ');
}

/**
 * Generates GROUP BY clause
 */
export function generateGroupByClause(
    hasAggregation: boolean,
    nonAggregatedCols: string[],
    manualGroupBy: string[],
    driver?: DriverArg,
): string {
    const formattedManualGroupBy = manualGroupBy.map((column) =>
        formatGeneratedColumnRef(column, driver),
    );
    const finalGroupBy =
        hasAggregation && nonAggregatedCols.length > 0
            ? [...new Set([...nonAggregatedCols, ...formattedManualGroupBy])]
            : formattedManualGroupBy.length > 0
              ? formattedManualGroupBy
              : [];

    if (finalGroupBy.length === 0) return '';

    return '\nGROUP BY\n  ' + finalGroupBy.join(',\n  ');
}

/**
 * Generates HAVING clause for aggregate conditions
 */
export function generateHavingClause(conditions: WhereCondition[], driver?: DriverArg): string {
    const aggregateConditions = conditions.filter((c) => c.isAggregate && c.column && c.value);

    if (aggregateConditions.length === 0) return '';

    const clauses = aggregateConditions.map((c, idx) => {
        const condition = `${formatHavingColumnRef(c.column, driver)} ${c.operator} ${c.value}`;
        return idx === 0 ? condition : `${c.logicalOperator} ${condition}`;
    });

    return '\nHAVING\n  ' + clauses.join('\n  ');
}

/**
 * Generates ORDER BY clause
 */
export function generateOrderByClause(orderBy: OrderByClause[], driver?: DriverArg): string {
    if (orderBy.length === 0) return '';

    const clauses = orderBy.map(
        (o) => `${formatGeneratedColumnRef(o.column, driver)} ${o.direction}`,
    );
    return '\nORDER BY\n  ' + clauses.join(',\n  ');
}

/**
 * Generates LIMIT clause
 */
export function generateLimitClause(limit: string): string {
    if (!limit || !limit.trim()) return '';
    return `\nLIMIT ${limit.trim()}`;
}

/**
 * Generates complete SQL query from visual query state
 */
export function generateVisualQuerySQL(
    nodes: QueryNode[],
    edges: QueryEdge[],
    whereConditions: WhereCondition[],
    orderBy: OrderByClause[],
    groupBy: string[],
    limit: string,
    driver?: DriverArg,
): string {
    if (nodes.length === 0) return '';

    const aliases = collectTableAliases(nodes);
    const {columns, hasAggregation, nonAggregatedCols} = collectSelectedColumns(
        nodes,
        aliases,
        driver,
    );

    let sql = 'SELECT\n';
    sql += generateSelectClause(columns);
    sql += generateFromClause(nodes, edges, aliases, driver);
    sql += generateWhereClause(whereConditions, driver);
    sql += generateGroupByClause(hasAggregation, nonAggregatedCols, groupBy, driver);
    sql += generateHavingClause(whereConditions, driver);
    sql += generateOrderByClause(orderBy, driver);
    sql += generateLimitClause(limit);

    return sql;
}
