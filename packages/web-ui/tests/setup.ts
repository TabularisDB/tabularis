/// <reference types="vitest/jsdom" />
import '@testing-library/jest-dom/vitest';
import {cleanup} from '@testing-library/react';
import {afterEach} from 'vitest';
import {vi} from 'vitest';
import {UI_STATE_CACHE_KEY, uiStateStore} from '@/utils/uiStateStore';

class MockResizeObserver implements ResizeObserver {
    constructor(_callback: ResizeObserverCallback) {}

    observe(_target: Element): void {}

    unobserve(_target: Element): void {}

    disconnect(): void {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: MockResizeObserver,
});

// Node's native storage globals can prevent Vitest from installing jsdom's.
// Bind both APIs before test modules load, using this worker's real DOM storage.
for (const name of ['localStorage', 'sessionStorage'] as const) {
    Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: jsdom.window[name],
    });
}

// Cleanup after each test
afterEach(() => {
    cleanup();
    // Shared UI state (e.g. expanded explorer nodes) must not leak into the next test.
    localStorage.removeItem(UI_STATE_CACHE_KEY);
    uiStateStore.reset();
});

// Mock browser APIs missing in JSDOM for Monaco Editor
Object.defineProperty(document, 'queryCommandSupported', {
    value: vi.fn().mockImplementation(() => true),
});
Object.defineProperty(document, 'execCommand', {
    value: vi.fn(),
});

// Mock Tauri APIs
vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
    convertFileSrc: vi.fn(
        (path: string, protocol?: string) => `${protocol ?? 'asset'}://localhost/${path}`,
    ),
    isTauri: vi.fn().mockReturnValue(true),
}));

vi.mock('@tauri-apps/api/window', () => ({
    UserAttentionType: {
        Critical: 1,
        Informational: 2,
    },
    getCurrentWindow: () => ({
        isAlwaysOnTop: vi.fn().mockResolvedValue(false),
        isVisible: vi.fn().mockResolvedValue(true),
        isMinimized: vi.fn().mockResolvedValue(false),
        setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
        show: vi.fn().mockResolvedValue(undefined),
        hide: vi.fn().mockResolvedValue(undefined),
        minimize: vi.fn().mockResolvedValue(undefined),
        unminimize: vi.fn().mockResolvedValue(undefined),
        setFocus: vi.fn().mockResolvedValue(undefined),
        requestUserAttention: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
    }),
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
    isPermissionGranted: vi.fn().mockResolvedValue(true),
    requestPermission: vi.fn().mockResolvedValue('granted'),
    sendNotification: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
    ask: vi.fn(),
    message: vi.fn(),
    open: vi.fn(),
    save: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
    readFile: vi.fn(),
    writeFile: vi.fn(),
    writeTextFile: vi.fn(),
    BaseDirectory: {
        Document: 1,
    },
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
    openUrl: vi.fn(),
}));

// Mock react-i18next
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) => {
            if (options) {
                // Simple interpolation for testing
                let result = key;
                Object.entries(options).forEach(([k, v]) => {
                    result = result.replace(`{{${k}}}`, String(v));
                });
                return result;
            }
            return key;
        },
        i18n: {
            language: 'en',
            changeLanguage: vi.fn(),
            getResourceBundle: vi.fn(() => ({})),
        },
    }),
    initReactI18next: {
        type: '3rdParty',
        init: vi.fn(),
    },
}));

// Mock Monaco Editor
vi.mock('@monaco-editor/react', () => ({
    __esModule: true,
    default: vi.fn(() => null),
    loader: {
        init: vi.fn().mockResolvedValue({
            languages: {
                registerCompletionItemProvider: vi.fn(),
            },
        }),
    },
}));

// Mock lucide-react icons
vi.mock('lucide-react', () => ({
    LayoutDashboard: () => null,
    GitBranch: () => null,
    GitCommitHorizontal: () => null,
    GitCompareArrows: () => null,
    Equal: () => null,
    Brain: () => null,
    Users: () => null,
    ShieldCheck: () => null,
    Download: () => null,
    AlertTriangle: () => null,
    Info: () => null,
    Trash2: () => null,
    Edit: () => null,
    Edit2: () => null,
    ArrowRight: () => null,
    ArrowRightLeft: () => null,
    TriangleAlert: () => null,
    ArrowUp: () => null,
    ArrowUpCircle: () => null,
    ArrowDown: () => null,
    ArrowUpToLine: () => null,
    ArrowDownToLine: () => null,
    ArrowDownAZ: () => null,
    ArrowUpDown: () => null,
    Filter: () => null,
    SlidersHorizontal: () => null,
    List: () => null,
    ListFilter: () => null,
    X: () => null,
    Database: () => null,
    MonitorOff: () => null,
    ChevronDown: () => null,
    Plus: () => null,
    Save: () => null,
    Play: () => null,
    MoreHorizontal: () => null,
    LayoutGrid: () => null,
    Settings: () => null,
    Copy: () => null,
    Link: () => null,
    Eye: () => null,
    EyeOff: () => null,
    RefreshCw: () => null,
    SquareStack: () => null,
    Check: () => null,
    CheckCircle: () => null,
    Undo: () => null,
    Minus: () => null,
    Network: () => null,
    Code: () => null,
    FileText: () => null,
    NotebookPen: () => null,
    FileSpreadsheet: () => null,
    FileIcon: () => null,
    FileDown: () => null,
    FileUp: () => null,
    ImageIcon: () => null,
    Command: () => null,
    Braces: () => null,
    Sparkles: () => null,
    Ban: () => null,
    PowerOff: () => null,
    Eraser: () => null,
    FileDigit: () => null,
    HelpCircle: () => null,
    Circle: () => null,
    Square: () => null,
    AlertCircle: () => null,
    ArrowLeftRight: () => null,
    Maximize: () => null,
    Maximize2: () => null,
    Minimize: () => null,
    ZoomIn: () => null,
    ZoomOut: () => null,
    RotateCcw: () => null,
    RotateCw: () => null,
    Hash: () => null,
    Columns: () => null,
    Key: () => null,
    KeyRound: () => null,
    Table2: () => null,
    MapPin: () => null,
    Expand: () => null,
    Trash: () => null,
    ChevronRight: () => null,
    ChevronLeft: () => null,
    ChevronUp: () => null,
    FirstPage: () => null,
    LastPage: () => null,
    Menu: () => null,
    Search: () => null,
    Loader2: () => null,
    PanelLeft: () => null,
    GripVertical: () => null,
    PanelLeftOpen: () => null,
    PanelLeftClose: () => null,
    MoreVertical: () => null,
    Pencil: () => null,
    ExternalLink: () => null,
    Star: () => null,
    Cpu: () => null,
    Globe: () => null,
    Lock: () => null,
    Unlock: () => null,
    FileWarning: () => null,
    Shield: () => null,
    User: () => null,
    Folder: () => null,
    FolderOpen: () => null,
    File: () => null,
    FileCode: () => null,
    Terminal: () => null,
    History: () => null,
    Clock: () => null,
    Calendar: () => null,
    XCircle: () => null,
    ChevronsLeft: () => null,
    ChevronsRight: () => null,
    ListChecks: () => null,
    ChartColumn: () => null,
    ChartLine: () => null,
    ChartArea: () => null,
    ChartScatter: () => null,
    ChartPie: () => null,
    ChartColumnBig: () => null,
    ArrowRightToLine: () => null,
    ArrowLeftToLine: () => null,
    Code2: () => null,
    Rows3: () => null,
    WrapText: () => null,
    GitCompare: () => null,
    Columns2: () => null,
    PanelTop: () => null,
    ChevronsDownUp: () => null,
    ChevronsUpDown: () => null,
    ArrowLeft: () => null,
    Boxes: () => null,
    BookOpen: () => null,
    CheckCircle2: () => null,
    Undo2: () => null,
    FolderPlus: () => null,
    FlaskConical: () => null,
    Home: () => null,
    Github: () => null,
    Share2: () => null,
    // CONNECTION_ICON_PACK icons
    Server: () => null,
    HardDrive: () => null,
    Cloud: () => null,
    CloudCog: () => null,
    Flame: () => null,
    Bug: () => null,
    Beaker: () => null,
    Wrench: () => null,
    Hammer: () => null,
    Heart: () => null,
    Flag: () => null,
    Bookmark: () => null,
    BookmarkPlus: () => null,
    Box: () => null,
    Archive: () => null,
    Activity: () => null,
    Zap: () => null,
    Layers: () => null,
    Truck: () => null,
    Rocket: () => null,
    TestTube: () => null,
    Briefcase: () => null,
    Plug: () => null,
    // AppearanceSection tab icons
    Grid3x3: () => null,
    Smile: () => null,
    Image: () => null,
    Pipette: () => null,
    Upload: () => null,
}));

// Mock lucide-react/dynamicIconImports with a small deterministic set
vi.mock('lucide-react/dynamicIconImports', () => ({
    default: new Proxy(
        {},
        {
            get(_t: object, _key: string) {
                // Each entry must be a function returning a Promise resolving to a default-exported component
                return () => Promise.resolve({default: () => null});
            },
            has(_t: object, key: string) {
                // Whitelist a few known names for filtering tests
                return ['shield-check', 'shield', 'server', 'database', 'circle'].includes(key);
            },
            ownKeys() {
                return ['shield-check', 'shield', 'server', 'database', 'circle'];
            },
            getOwnPropertyDescriptor() {
                return {
                    enumerable: true,
                    configurable: true,
                    value: () => Promise.resolve({default: () => null}),
                };
            },
        },
    ),
}));

// Mock scrollIntoView (not available in JSDOM)
Element.prototype.scrollIntoView = vi.fn();
