import {describe, it, expect, vi} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import {FieldEditor} from '@/components/ui/FieldEditor';
import {blobTextToWireFormat} from '@/utils/blob';

// Mock GeometryInput component
interface MockGeometryInputProps {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
}

vi.mock('@/components/ui/GeometryInput', () => ({
    GeometryInput: ({value, onChange, placeholder}: MockGeometryInputProps) => (
        <input
            data-testid="geometry-input"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
        />
    ),
}));

vi.mock('@/components/ui/BlobInput', () => ({
    BlobInput: ({schema, database}: {schema?: string | null; database?: string | null}) => (
        <div
            data-testid="blob-download-input"
            data-schema={schema ?? ''}
            data-database={database ?? ''}
        />
    ),
}));

// Mock geometry utilities
vi.mock('@/utils/geometry', () => ({
    isGeometricType: (type: string) => type === 'geometry' || type === 'point',
    formatGeometricValue: (value: unknown) => {
        // Simple mock: if it looks like WKB hex, convert to fake WKT
        const str = String(value);
        if (str.startsWith('0x') || str.startsWith('\\x')) {
            return 'POINT(0 0)'; // Mock WKT output
        }
        return str;
    },
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/components/ui/CellCodeEditor', () => ({
    CellCodeEditor: ({readOnly, value}: {readOnly: boolean; value: string}) => (
        <textarea aria-label="Code editor" readOnly={readOnly} value={value} />
    ),
}));
vi.mock('@/components/ui/CellDiffEditor', () => ({
    CellDiffEditor: ({readOnly, modified}: {readOnly: boolean; modified: string}) => (
        <textarea aria-label="Diff editor" readOnly={readOnly} value={modified} />
    ),
}));

describe('FieldEditor', () => {
    it('lets a read-only JSON field switch to Tree and Raw without changing its value', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="payload"
                type="json"
                value={{count: 7}}
                disabled
                isNullable
                onChange={onChange}
            />,
        );

        expect(screen.getByRole('textbox', {name: 'Code editor'})).toHaveAttribute('readonly');
        await user.click(screen.getByRole('tab', {name: 'jsonInput.mode.tree'}));
        expect(screen.getByTestId('json-input-tree')).toBeVisible();
        await user.click(screen.getByRole('tab', {name: 'jsonInput.mode.raw'}));
        const raw = screen.getByTestId('json-input-raw') as HTMLTextAreaElement;
        expect(raw).toHaveAttribute('readonly');
        expect(raw).toBeEnabled();
        await user.type(raw, 'ignored');
        expect(JSON.parse(raw.value)).toEqual({count: 7});
        expect(screen.queryByRole('button', {name: 'jsonInput.format'})).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'dataGrid.setNull'})).toBeDisabled();
        expect(onChange).not.toHaveBeenCalled();
    });

    it('opens the long-text diff while keeping editing and quick actions locked', async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        const value = 'first line\nnew line';
        render(
            <FieldEditor
                name="notes"
                type="text"
                value={value}
                originalValue="first line"
                disabled
                hasDefault
                onChange={onChange}
            />,
        );

        const toggle = screen.getByRole('button', {name: 'textInput.diff'});
        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        const diff = screen.getByRole('textbox', {name: 'Diff editor'});
        expect(diff).toHaveAttribute('readonly');
        await user.type(diff, 'ignored');
        expect(diff).toHaveValue(value);
        expect(screen.getByRole('button', {name: 'dataGrid.setDefault'})).toBeDisabled();
        expect(onChange).not.toHaveBeenCalled();
    });
    it('edits native Boolean values with a checkbox', () => {
        const onChange = vi.fn();
        render(<FieldEditor name="enabled" type="boolean" value={false} onChange={onChange} />);
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        expect(onChange).toHaveBeenCalledWith(true);
    });

    it('shows the configured NULL label on a nullable Boolean', () => {
        render(
            <FieldEditor
                name="enabled"
                type="boolean"
                value={null}
                isNullable
                nullLabel="∅"
                onChange={vi.fn()}
            />,
        );
        expect(screen.getByText('∅')).toBeInTheDocument();
    });

    it('retains a numeric Boolean representation and allows NULL', () => {
        const onChange = vi.fn();
        const {rerender} = render(
            <FieldEditor
                name="enabled"
                type="boolean"
                value={1}
                originalValue={1}
                isNullable
                onChange={onChange}
            />,
        );
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        expect(onChange).toHaveBeenLastCalledWith(0);
        rerender(
            <FieldEditor
                name="enabled"
                type="boolean"
                value={0}
                originalValue={1}
                isNullable
                onChange={onChange}
            />,
        );
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        expect(onChange).toHaveBeenLastCalledWith(null);
    });

    it('should render textarea for non-geometric types', () => {
        const onChange = vi.fn();
        render(<FieldEditor name="name" type="varchar" value="John Doe" onChange={onChange} />);

        const textarea = screen.getByRole('textbox');
        expect(textarea.tagName).toBe('TEXTAREA');
        expect(textarea).toHaveValue('John Doe');
    });

    it('should render GeometryInput for geometric types', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor name="location" type="geometry" value="POINT(0 0)" onChange={onChange} />,
        );

        const geometryInput = screen.getByTestId('geometry-input');
        expect(geometryInput).toBeInTheDocument();
        expect(geometryInput).toHaveValue('POINT(0 0)');
    });

    it('should call onChange when textarea value changes', () => {
        const onChange = vi.fn();
        render(<FieldEditor name="name" type="varchar" value="John" onChange={onChange} />);

        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, {target: {value: 'Jane'}});

        expect(onChange).toHaveBeenCalledWith('Jane');
    });

    it('should handle null values gracefully', () => {
        const onChange = vi.fn();
        render(<FieldEditor name="name" type="varchar" value={null} onChange={onChange} />);

        const textarea = screen.getByRole('textbox');
        expect(textarea).toHaveValue('');
    });

    it('should edit a small generic BINARY value as hex', () => {
        const onChange = vi.fn();
        const wire = `BLOB:4:application/octet-stream:${btoa('test')}`;
        render(
            <FieldEditor
                name="payload"
                type="BINARY"
                characterMaximumLength={16}
                value={wire}
                onChange={onChange}
            />,
        );

        // "test" is printable text, so the editor opens as text; hex is one click away.
        fireEvent.click(screen.getByRole('tab', {name: 'blobInput.hex'}));
        const input = screen.getByPlaceholderText('00 FF');
        expect(input).toHaveValue('74 65 73 74');

        fireEvent.change(input, {target: {value: '0A FF'}});
        fireEvent.blur(input);

        expect(onChange).toHaveBeenCalledWith('BLOB:2:application/octet-stream:Cv8=');
    });

    it('edits a BLOB that holds text as text and saves it as UTF-8', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="path"
                type="BLOB"
                value={blobTextToWireFormat('C:\\old\\report.txt')}
                onChange={onChange}
            />,
        );

        expect(screen.getByRole('tab', {name: 'blobInput.text'})).toHaveAttribute(
            'aria-selected',
            'true',
        );
        const input = screen.getByRole('textbox');
        expect(input).toHaveValue('C:\\old\\report.txt');

        fireEvent.change(input, {target: {value: 'C:\\new\\Café ✓.txt'}});
        fireEvent.blur(input);

        expect(onChange).toHaveBeenCalledWith(blobTextToWireFormat('C:\\new\\Café ✓.txt'));
    });

    it('does not save a BLOB whose text was left unchanged', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="path"
                type="BLOB"
                value={blobTextToWireFormat('unchanged')}
                onChange={onChange}
            />,
        );

        fireEvent.blur(screen.getByRole('textbox'));
        expect(onChange).not.toHaveBeenCalled();
    });

    it('switches a text BLOB between the text and hex editors', () => {
        render(
            <FieldEditor
                name="path"
                type="BLOB"
                value={blobTextToWireFormat('ab')}
                onChange={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByRole('tab', {name: 'blobInput.hex'}));
        expect(screen.getByRole('tab', {name: 'blobInput.hex'})).toHaveAttribute(
            'aria-selected',
            'true',
        );
        expect(screen.getByRole('textbox')).toHaveValue('61 62');

        fireEvent.click(screen.getByRole('tab', {name: 'blobInput.text'}));
        expect(screen.getByRole('textbox')).toHaveValue('ab');
    });

    it('offers only the hex editor for a BLOB that is not text', () => {
        render(
            <FieldEditor
                name="payload"
                type="BLOB"
                value={`BLOB:2:application/octet-stream:${btoa('\x00\xff')}`}
                onChange={vi.fn()}
            />,
        );

        expect(screen.queryByRole('tab')).not.toBeInTheDocument();
        expect(screen.getByPlaceholderText('00 FF')).toHaveValue('00 FF');
    });

    it('should keep a generic BLOB over 10 KiB in the download editor', () => {
        const onChange = vi.fn();
        const wire = `BLOB:10241:application/octet-stream:${btoa('preview')}`;
        render(<FieldEditor name="payload" type="BLOB" value={wire} onChange={onChange} />);

        expect(screen.queryByPlaceholderText('00 FF')).not.toBeInTheDocument();
        expect(screen.getByTestId('blob-download-input')).toBeInTheDocument();
    });

    it('forwards schema and database to BlobInput for a nested multi-db table', () => {
        const onChange = vi.fn();
        const wire = `BLOB:10241:application/octet-stream:${btoa('preview')}`;
        render(
            <FieldEditor
                name="payload"
                type="BLOB"
                value={wire}
                onChange={onChange}
                schema="sales"
                database="analytics"
            />,
        );

        const blobInput = screen.getByTestId('blob-download-input');
        expect(blobInput).toHaveAttribute('data-schema', 'sales');
        expect(blobInput).toHaveAttribute('data-database', 'analytics');
    });

    it('should edit a recognized file type as hex and preserve its MIME type', () => {
        const onChange = vi.fn();
        const wire = `BLOB:4:application/pdf:${btoa('test')}`;
        render(<FieldEditor name="payload" type="BLOB" value={wire} onChange={onChange} />);

        const input = screen.getByPlaceholderText('00 FF');
        expect(input).toHaveValue('74 65 73 74');
        fireEvent.change(input, {target: {value: '00'}});
        fireEvent.blur(input);

        expect(onChange).toHaveBeenCalledWith('BLOB:1:application/pdf:AA==');
    });

    it('should display custom placeholder', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="name"
                type="varchar"
                value=""
                onChange={onChange}
                placeholder="Custom placeholder"
            />,
        );

        const textarea = screen.getByPlaceholderText('Custom placeholder');
        expect(textarea).toBeInTheDocument();
    });

    it('should apply custom className', () => {
        const onChange = vi.fn();
        const {container} = render(
            <FieldEditor
                name="name"
                type="varchar"
                value=""
                onChange={onChange}
                className="custom-class"
            />,
        );

        const textarea = container.querySelector('textarea');
        expect(textarea?.className).toContain('custom-class');
    });

    it('should show quick action buttons when field supports special values', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="id"
                type="integer"
                value=""
                onChange={onChange}
                isInsertion={true}
                isAutoIncrement={true}
                hasDefault={false}
                isNullable={true}
            />,
        );

        expect(screen.getByTitle('dataGrid.setGenerate')).toBeInTheDocument();
        expect(screen.getByTitle('dataGrid.setNull')).toBeInTheDocument();
        // "Set Empty" is not offered for non-textual columns (an empty string is
        // not a valid value for an integer column).
        expect(screen.queryByTitle('dataGrid.setEmpty')).not.toBeInTheDocument();
    });

    it('should call onChange with null when SET GENERATED is clicked', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="id"
                type="integer"
                value=""
                onChange={onChange}
                isInsertion={true}
                isAutoIncrement={true}
            />,
        );

        const generateBtn = screen.getByTitle('dataGrid.setGenerate');
        fireEvent.click(generateBtn);

        expect(onChange).toHaveBeenCalledWith(null);
    });

    it('should call onChange with null when SET NULL is clicked', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="description"
                type="varchar"
                value=""
                onChange={onChange}
                isNullable={true}
            />,
        );

        const nullBtn = screen.getByTitle('dataGrid.setNull');
        fireEvent.click(nullBtn);

        expect(onChange).toHaveBeenCalledWith(null);
    });

    it('should call onChange with sentinel when SET DEFAULT is clicked on existing row', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="status"
                type="varchar"
                value=""
                onChange={onChange}
                isInsertion={false}
                hasDefault={true}
            />,
        );

        const defaultBtn = screen.getByTitle('dataGrid.setDefault');
        fireEvent.click(defaultBtn);

        expect(onChange).toHaveBeenCalledWith('__USE_DEFAULT__');
    });

    it('should call onChange with null when SET DEFAULT is clicked on insertion row', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="status"
                type="varchar"
                value=""
                onChange={onChange}
                isInsertion={true}
                hasDefault={true}
            />,
        );

        const defaultBtn = screen.getByTitle('dataGrid.setDefault');
        fireEvent.click(defaultBtn);

        expect(onChange).toHaveBeenCalledWith(null);
    });

    it('should call onChange with an empty string when SET EMPTY is clicked', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="name"
                type="varchar"
                value=""
                onChange={onChange}
                hasDefault={true}
            />,
        );

        const emptyBtn = screen.getByTitle('dataGrid.setEmpty');
        fireEvent.click(emptyBtn);

        expect(onChange).toHaveBeenCalledWith('');
    });

    it('should not show SET EMPTY for a non-textual (uuid) column', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="categoryId"
                type="uuid"
                value=""
                onChange={onChange}
                isNullable={true}
            />,
        );

        // The uuid column is nullable, so the SET NULL action is still offered…
        expect(screen.getByTitle('dataGrid.setNull')).toBeInTheDocument();
        // …but SET EMPTY must not be, since Postgres rejects '' for a uuid column.
        expect(screen.queryByTitle('dataGrid.setEmpty')).not.toBeInTheDocument();
    });

    it('should not show SET GENERATED button for non-insertion rows', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="id"
                type="integer"
                value=""
                onChange={onChange}
                isInsertion={false}
                isAutoIncrement={true}
            />,
        );

        expect(screen.queryByTitle('dataGrid.setGenerate')).not.toBeInTheDocument();
    });

    it('should not show quick actions when field has no special properties', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="name"
                type="varchar"
                value=""
                onChange={onChange}
                isInsertion={false}
                isAutoIncrement={false}
                hasDefault={false}
                isNullable={false}
            />,
        );

        expect(screen.queryByTitle('dataGrid.setGenerate')).not.toBeInTheDocument();
        expect(screen.queryByTitle('dataGrid.setNull')).not.toBeInTheDocument();
        expect(screen.queryByTitle('dataGrid.setDefault')).not.toBeInTheDocument();
    });

    it('should format geometric values for display (WKB to WKT)', () => {
        const onChange = vi.fn();
        render(
            <FieldEditor
                name="location"
                type="geometry"
                value="0x0101000000000000000000F03F0000000000000040"
                onChange={onChange}
            />,
        );

        // The GeometryInput should receive the formatted WKT value
        const geometryInput = screen.getByTestId('geometry-input');
        expect(geometryInput).toHaveValue('POINT(0 0)');
    });

    it('should handle empty/null geometric values without formatting', () => {
        const onChange = vi.fn();
        render(<FieldEditor name="location" type="geometry" value={null} onChange={onChange} />);

        const geometryInput = screen.getByTestId('geometry-input');
        expect(geometryInput).toHaveValue('');
    });
});
